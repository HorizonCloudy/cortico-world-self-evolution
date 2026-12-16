import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath, rename, rm, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { unifiedDiff } from './diff.mjs';
import { privateMode, retryDelay } from './platform.mjs';

const execFileAsync = promisify(execFile);
const pathLocks = new Map();
const CRITICAL_RE = /(?:^|\/)(?:(?:deployments\/[^/]+|deployment[^/]*)\/(?:config\.json|\.env(?:\.[^/]+)?)|providers\/[^/]+\/\.env(?:\.[^/]+)?|systemd\/(?:[^/]+\/)*[^/]+\.(?:service|timer|socket))$/i;

const expandHome = raw => (raw === '~' ? homedir() : raw.startsWith('~/') || raw.startsWith('~\\') ? join(homedir(), raw.slice(2)) : raw);
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const journalPath = stateDir => join(resolvePath(process.cwd(), stateDir), 'preimage', 'journal.jsonl');
const blobPath = (stateDir, hash) => join(resolvePath(process.cwd(), stateDir), 'preimage', 'blobs', hash);

/** Resolve rawPath against rootDir with ~ expansion (no policy or symlink fences). */
export function resolvePath(rootDir, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) throw new TypeError('path is required');
  const p = expandHome(rawPath.trim());
  if (isAbsolute(p)) return resolve(p);
  const base = typeof rootDir === 'string' && rootDir.trim() ? expandHome(rootDir.trim()) : process.cwd();
  return resolve(base, p);
}

/** Serialize async operations targeting the same resolved file path. */
export async function withPathLock(targetPath, fn) {
  const key = pathKey(resolve(String(targetPath)));
  const next = (pathLocks.get(key) ?? Promise.resolve()).then(() => fn());
  const settled = next.catch(() => {});
  pathLocks.set(key, settled);
  try { return await next; }
  finally { if (pathLocks.get(key) === settled) pathLocks.delete(key); }
}

export function statVersion(st) {
  if (!st) return null;
  return `${st.size}:${st.mtimeNs ?? Math.trunc(st.mtimeMs * 1e6)}:${st.ino}`;
}

export async function statFile(targetPath) {
  try { return await stat(targetPath, { bigint: true }); }
  catch (err) { if (err?.code === 'ENOENT') return null; throw err; }
}

const pathKey = path => process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path;

export function isCriticalPath(targetPath, { rootDir, deploymentDir, botDir, criticalPaths = [] } = {}) {
  if (!targetPath) return false;
  const normalize = path => pathKey(resolvePath(rootDir, path.replaceAll('\\', '/')));
  const target = normalize(targetPath);
  if (CRITICAL_RE.test(target)) return true;
  const dir = deploymentDir ?? botDir;
  if (dir && normalize(join(dir, 'config.json')) === target) return true;
  for (const path of criticalPaths) if (normalize(path) === target) return true;
  return false;
}

// Keep only digests, including for streamed reads. Tool contexts are recreated per call.
const readSnapshots = new Map();
async function snapshotKey(stateDir, path) {
  const state = stateDir ? pathKey(resolvePath(process.cwd(), stateDir)) : '';
  return state + '\0' + pathKey(await realpath(path));
}

export async function rememberRead(stateDir, path, digest) {
  const key = await snapshotKey(stateDir, path);
  readSnapshots.delete(key);
  readSnapshots.set(key, digest);
  if (readSnapshots.size > 256) readSnapshots.delete(readSnapshots.keys().next().value);
}

export async function checkLastRead(stateDir, path, bytes) {
  const expected = readSnapshots.get(await snapshotKey(stateDir, path));
  if (expected && expected !== sha256(bytes)) {
    throw new Error(`WORKSPACE_CONFLICT: ${path} changed since workspace_read, re-read before replacing a range`);
  }
}

async function writeBlobIfMissing(stateDir, hash, buf) {
  const dest = blobPath(stateDir, hash);
  await mkdir(dirname(dest), { recursive: true });
  try {
    const h = await open(dest, 'wx', privateMode);
    try {
      await h.writeFile(buf);
      await h.sync();
    } finally { await h.close(); }
  } catch (err) { if (err?.code !== 'EEXIST') throw err; }
}

async function snapshotTarget(targetPath, existingStat) {
  const st = existingStat === undefined ? await statFile(targetPath) : existingStat;
  if (!st) return { existed: false, bytes: null, hash: null, size: 0, mode: null };
  const bytes = await readFile(targetPath);
  return { existed: true, bytes, hash: sha256(bytes), size: bytes.byteLength, mode: Number(st.mode & 0o7777n) };
}

function makeEntry(targetPath, op, prev, nextBuf) {
  return {
    id: `${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
    ts: new Date().toISOString(),
    path: resolve(targetPath),
    op,
    prevHash: prev.hash,
    prevSize: prev.size,
    prevMode: prev.mode,
    existed: prev.existed,
    newHash: nextBuf ? sha256(nextBuf) : null,
    newSize: nextBuf ? nextBuf.byteLength : 0,
  };
}

async function appendJournal(stateDir, entry, { sync = true } = {}) {
  const jPath = journalPath(stateDir);
  await mkdir(dirname(jPath), { recursive: true });
  const h = await open(jPath, 'a', privateMode);
  try {
    await h.writeFile(JSON.stringify(entry) + '\n', 'utf8');
    if (sync) await h.sync();
  } finally {
    await h.close();
  }
  return entry;
}

/** Save preimage blob (if file exists) and append a committed entry to <stateDir>/preimage/journal.jsonl. */
export async function recordPreimage(stateDir, targetPath, newBytes, opOrOpts = 'write') {
  const op = typeof opOrOpts === 'string' ? opOrOpts : (opOrOpts?.op ?? 'write');
  const prev = await snapshotTarget(targetPath);
  if (prev.existed) await writeBlobIfMissing(stateDir, prev.hash, prev.bytes);
  const nextBuf = newBytes == null ? null : (Buffer.isBuffer(newBytes) ? newBytes : Buffer.from(newBytes));
  return appendJournal(stateDir, { ...makeEntry(targetPath, op, prev, nextBuf), status: 'committed' });
}

function assertExpectedStat(targetPath, expectedStat, curStat) {
  if (expectedStat === undefined) return;
  const exp = typeof expectedStat === 'string' ? expectedStat : statVersion(expectedStat);
  const act = statVersion(curStat);
  if (exp !== act) throw new Error(`WORKSPACE_CONFLICT: ${targetPath} changed (expected=${exp}, actual=${act})`);
}

/** Atomically replace targetPath via same-dir temp file + WAL preimage + rename, verifying expectedStat before overwrite. */
export async function atomicReplace(targetPath, bytes, { expectedStat, mode, stateDir, op = 'write', signal, _rename } = {}) {
  signal?.throwIfAborted();
  const absPath = resolve(targetPath);
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const pre = await statFile(absPath);
  assertExpectedStat(absPath, expectedStat, pre);

  const dir = dirname(absPath);
  await mkdir(dir, { recursive: true });
  const temp = join(dir, `.wse-${randomUUID().slice(0, 8)}.tmp`);
  const targetMode = mode !== undefined ? mode : (pre ? Number(pre.mode & 0o7777n) : 0o644);
  const renameImpl = _rename ?? rename;
  const handle = await open(temp, 'wx', privateMode);
  try {
    try {
      await handle.writeFile(buf, { signal });
      if (process.platform !== 'win32') await handle.chmod(targetMode);
      await handle.sync();
    } finally { await handle.close(); }

    signal?.throwIfAborted();
    const cur = await statFile(absPath);
    assertExpectedStat(absPath, expectedStat, cur);
    const prev = stateDir ? await snapshotTarget(absPath, cur) : null;
    let entry;
    if (stateDir) {
      if (prev.existed) await writeBlobIfMissing(stateDir, prev.hash, prev.bytes);
      entry = makeEntry(absPath, op, prev, buf);
      // Persist WAL pending entry before rename so crash recovery never loses the preimage record.
      await appendJournal(stateDir, { ...entry, status: 'pending' });
    }
    try {
      if (expectedStat !== undefined) assertExpectedStat(absPath, expectedStat, await statFile(absPath));
      for (let attempt = 0; ; attempt++) {
        try { await renameImpl(temp, absPath); break; }
        catch (error) {
          const delay = retryDelay(error, attempt);
          if (!delay) throw error;
          await sleep(delay, undefined, { signal });
          assertExpectedStat(absPath, expectedStat, await statFile(absPath));
        }
      }
    } catch (renameErr) {
      if (entry) {
        await appendJournal(stateDir, { id: entry.id, ts: new Date().toISOString(), status: 'aborted', path: entry.path }).catch(() => {});
      }
      throw renameErr;
    }
    const afterStat = await statFile(absPath);
    if (entry) {
      await appendJournal(stateDir, { id: entry.id, ts: new Date().toISOString(), status: 'committed' });
      entry = { ...entry, status: 'committed' };
    }
    return { path: absPath, stat: afterStat, version: statVersion(afterStat), preimage: entry };
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
}

/** Read preimage journal entries in chronological order (reconciling 2-phase WAL records). */
export async function readJournal(stateDir, { includePending = false, includeAborted = false } = {}) {
  let raw;
  try { raw = await readFile(journalPath(stateDir), 'utf8'); }
  catch (err) { if (err?.code === 'ENOENT') return []; throw err; }
  const ordered = [];
  const byId = new Map();
  for (const line of raw.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let obj;
    try { obj = JSON.parse(s); } catch { continue; /* ignore truncated tail line */ }
    if (!obj || typeof obj !== 'object') continue;
    if (obj.status === 'pending') {
      const rec = { ...obj, status: 'pending' };
      if (rec.id) {
        if (!byId.has(rec.id)) ordered.push(rec);
        byId.set(rec.id, rec);
      }
    } else if (obj.status === 'committed') {
      if (obj.id && byId.has(obj.id)) {
        byId.get(obj.id).status = 'committed';
      } else {
        const rec = { ...obj, status: 'committed' };
        if (rec.id) byId.set(rec.id, rec);
        ordered.push(rec);
      }
    } else if (obj.status === 'aborted') {
      if (obj.id && byId.has(obj.id)) {
        byId.get(obj.id).status = 'aborted';
      } else if (obj.id) {
        const rec = { ...obj, status: 'aborted' };
        byId.set(rec.id, rec);
        ordered.push(rec);
      }
    } else {
      const rec = { ...obj, status: 'committed' };
      if (rec.id) byId.set(rec.id, rec);
      ordered.push(rec);
    }
  }
  return ordered.filter(e =>
    e.status === 'committed'
    || (includePending && e.status === 'pending')
    || (includeAborted && e.status === 'aborted'),
  );
}

/** List recent preimage journal entries (newest first). */
export async function listChanges(stateDir, { limit = 20, path: filterPath, includePending = true } = {}) {
  const entries = await readJournal(stateDir, { includePending });
  const target = filterPath ? resolvePath(process.cwd(), filterPath) : null;
  return (target ? entries.filter(e => e.path && pathKey(e.path) === pathKey(target)) : entries).reverse().slice(0, Math.max(0, limit));
}

async function resolveJournalEntry(stateDir, targetOrId, { allowPending = false } = {}) {
  if (typeof targetOrId !== 'string' || !targetOrId.trim()) throw new TypeError('targetOrId is required');
  const entries = await readJournal(stateDir, { includePending: true, includeAborted: true });
  const target = pathKey(resolvePath(process.cwd(), targetOrId));
  const entry = entries.findLast(e => e.id === targetOrId)
    ?? entries.findLast(e => e.status !== 'aborted' && e.path && pathKey(e.path) === target);
  if (!entry) throw new Error(`WSE_PREIMAGE_NOT_FOUND: ${targetOrId}`);
  if (entry.status === 'aborted' || (entry.status === 'pending' && !allowPending)) {
    throw new Error(`WSE_PREIMAGE_UNCOMMITTED: ${entry.id} (status=${entry.status})`);
  }
  return entry;
}

/** Restore a file to its recorded preimage while appending a reversible undo journal entry. */
export async function restorePreimage(stateDir, targetOrId, { force = false } = {}) {
  const entry = await resolveJournalEntry(stateDir, targetOrId, { allowPending: true });
  return withPathLock(entry.path, async () => {
    const st = await statFile(entry.path);
    if (st && !st.isFile()) {
      throw new Error(`WORKSPACE_CONFLICT: ${entry.status} ${entry.id} ${entry.path} (expected=${entry.newHash ?? 'missing'}, actual=not a file)`);
    }
    const cur = await snapshotTarget(entry.path, st);
    const evidence = `expected=${entry.newHash ?? 'missing'}, actual=${cur.hash ?? 'missing'}`;
    if (entry.status === 'pending') {
      if (entry.newHash !== cur.hash) {
        throw new Error(`WSE_PREIMAGE_UNCOMMITTED: pending ${entry.id} (${evidence}, previous=${entry.prevHash ?? 'missing'}), verify ${entry.path} manually`);
      }
      await appendJournal(stateDir, { id: entry.id, ts: new Date().toISOString(), status: 'committed' });
    } else if (force !== true && entry.newHash !== undefined && entry.newHash !== cur.hash) {
      throw new Error(`WORKSPACE_CONFLICT: ${entry.path} changed (${evidence}), use --force to undo anyway`);
    }
    if (entry.existed) {
      let prevBytes;
      try { prevBytes = await readFile(blobPath(stateDir, entry.prevHash)); }
      catch (err) { throw new Error(`WSE_PREIMAGE_BLOB_MISSING: ${entry.prevHash}`, { cause: err }); }
      const res = await atomicReplace(entry.path, prevBytes, { expectedStat: st, mode: entry.prevMode ?? undefined, stateDir, op: 'undo' });
      return { action: 'restored', path: entry.path, entry, undoEntry: res.preimage };
    }
    if (cur.existed) await writeBlobIfMissing(stateDir, cur.hash, cur.bytes);
    const baseUndo = makeEntry(entry.path, 'undo', cur, null);
    await appendJournal(stateDir, { ...baseUndo, status: 'pending' });
    try {
      assertExpectedStat(entry.path, st, await statFile(entry.path));
      await rm(entry.path, { force: true });
    } catch (err) {
      await appendJournal(stateDir, { id: baseUndo.id, ts: new Date().toISOString(), status: 'aborted', path: baseUndo.path }).catch(() => {});
      throw err;
    }
    await appendJournal(stateDir, { id: baseUndo.id, ts: new Date().toISOString(), status: 'committed' });
    return { action: 'removed', path: entry.path, entry, undoEntry: { ...baseUndo, status: 'committed' } };
  });
}

/** Diff a recorded preimage against the current on-disk file (unified diff). */
export async function diffPreimage(stateDir, targetOrId, { allowPending = false } = {}) {
  const entry = await resolveJournalEntry(stateDir, targetOrId, { allowPending });
  const preFile = entry.existed ? blobPath(stateDir, entry.prevHash) : null;
  const preBuf = entry.existed ? await readFile(preFile) : Buffer.alloc(0);
  const curStat = await statFile(entry.path);
  const curBuf = curStat ? await readFile(entry.path) : Buffer.alloc(0);
  if (preBuf.equals(curBuf) && entry.existed === Boolean(curStat)) return '';
  if (preBuf.includes(0) || curBuf.includes(0)) {
    return `[binary differs: preimage=${preBuf.length}B vs current=${curStat ? curBuf.length + 'B' : 'missing'}]\n`;
  }
  const preLabel = `preimage/${entry.id}${entry.existed ? '' : ' (absent)'}`;
  const curLabel = `current/${basename(entry.path)}${curStat ? '' : ' (deleted)'}`;
  if (preFile && curStat) {
    try {
      await execFileAsync('diff', ['-u', '-L', preLabel, '-L', curLabel, preFile, entry.path],
        { maxBuffer: 4 * 1024 * 1024, windowsHide: true });
      return '';
    } catch (err) {
      if (err.code === 1) return String(err.stdout ?? '');
      if (err.code !== 'ENOENT') throw err;
    }
  }
  return unifiedDiff(preBuf.toString(), curBuf.toString(), preLabel, curLabel);
}
