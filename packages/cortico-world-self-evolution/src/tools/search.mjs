import { execFile, spawn } from 'node:child_process';
import { readFile, readdir, stat } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { compileGlob } from '../algos/glob.mjs';
import { decodeTextSlice, indexLines, lineHash, utf8ByteLength } from '../algos/lines.mjs';
import { resolvePath, statFile } from '../io/fsx.mjs';

const execFileAsync = promisify(execFile);
const MAX_LINE_CHARS = 300;
const MAX_SCAN_FILE_BYTES = 8 * 1024 * 1024;
const MAX_COLLECT_FILES = 10_000;
const SKIP_SCAN_CAP = 1500;
let cachedRg;

const capAnchor = (line, max = 160) => (line.length <= max ? line : `${line.slice(0, max - 3)}...`);
const clipDisplay = text => (text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS - 3)}...` : text);
const quotePat = pat => JSON.stringify(pat.length > 36 ? `${pat.slice(0, 33)}...` : pat);
const toRel = (root, full, isDir) => (isDir ? (relative(root, full).replaceAll('\\', '/') || basename(full)) : basename(full));
const fmtSec = s => (s === 0 || s >= 1 ? `${Math.round(s * 10) / 10}s` : `${Math.round(s * 1000)}ms`);

function resolveWaitSec(wait, waitMs, fallbackSec = 10) {
  if (wait !== undefined && waitMs !== undefined) throw new TypeError('pass either wait or waitMs, not both');
  if (wait !== undefined) {
    if (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0 || wait > 600) throw new RangeError('wait must be 0..600 seconds');
    return wait;
  }
  if (waitMs !== undefined) {
    if (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs < 0) throw new RangeError('waitMs must be >= 0');
    return Math.min(600, waitMs / 1000);
  }
  if (!Number.isFinite(fallbackSec) || fallbackSec < 0 || fallbackSec > 600) throw new RangeError('default search wait must be 0..600 seconds');
  return fallbackSec;
}

async function resolveRg(override) {
  if (override !== undefined) return override;
  if (cachedRg !== undefined) return cachedRg;
  try {
    const { stdout } = await execFileAsync(process.platform === 'win32' ? 'where' : 'which', ['rg'], { timeout: 2000, windowsHide: true });
    cachedRg = stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean) || null;
  } catch { cachedRg = null; }
  return cachedRg;
}

function buildRegex(pattern, { literal = false, ignoreCase = false } = {}) {
  const src = literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern;
  try { return new RegExp(src, ignoreCase ? 'i' : ''); }
  catch (err) { throw new Error(`WORKSPACE_SEARCH_INVALID_PATTERN: invalid regex "${pattern}": ${err.message}`, { cause: err }); }
}

async function loadIgnoreMatchers(rootDir) {
  let raw;
  try { raw = await readFile(join(rootDir, '.gitignore'), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const clean = line.trim().replace(/^\//, '').replace(/\/+$/, '');
    if (!clean || clean.startsWith('#') || clean.startsWith('!')) continue;
    try {
      out.push(compileGlob(clean), compileGlob(`${clean}/**`));
      if (!clean.includes('/')) out.push(compileGlob(`**/${clean}`), compileGlob(`**/${clean}/**`));
    } catch { /* ignore unsupported gitignore glob */ }
  }
  return out;
}

async function scanSkipped(rootDir, showHidden, signal) {
  const s = { git: 0, nodeModules: 0, hidden: 0, gitignore: false };
  let seen = 0;
  async function walk(dir, depth) {
    signal?.throwIfAborted();
    if (seen >= SKIP_SCAN_CAP) return;
    let list;
    try { list = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      if (++seen > SKIP_SCAN_CAP) break;
      if (d.name === '.git') { s.git++; continue; }
      if (d.name === 'node_modules') { s.nodeModules++; continue; }
      if (d.name === '.gitignore') s.gitignore = true;
      if (d.name.startsWith('.') && !showHidden) { s.hidden++; continue; }
      if (d.isDirectory() && depth < 2 && !d.isSymbolicLink()) await walk(join(dir, d.name), depth + 1);
    }
  }
  await walk(rootDir, 1);
  return [s.git && `git=${s.git}`, s.nodeModules && `node_modules=${s.nodeModules}`, s.hidden && `hidden=${s.hidden}`, s.gitignore && 'gitignore=yes'].filter(Boolean).join(', ');
}

async function collectFiles(rootPath, isDir, { globFn, maxDepth, all, showHidden, sort }, signal) {
  if (!isDir) {
    const st = await stat(rootPath), name = basename(rootPath);
    return globFn && !globFn(name) ? [] : [{ fullPath: rootPath, relPath: name, mtimeMs: Number(st.mtimeMs), size: Number(st.size) }];
  }
  const ignores = all ? [] : await loadIgnoreMatchers(rootPath);
  const rootBase = basename(rootPath), skipGit = !all && rootBase !== '.git', skipNm = !all && rootBase !== 'node_modules', out = [];
  async function walk(dir, relPrefix, depth) {
    signal?.throwIfAborted();
    if (out.length >= MAX_COLLECT_FILES) return;
    let list;
    try { list = await readdir(dir, { withFileTypes: true }); } catch { return; }
    list.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of list) {
      signal?.throwIfAborted();
      if (out.length >= MAX_COLLECT_FILES) break;
      if (d.isSymbolicLink() || (skipGit && d.name === '.git') || (skipNm && d.name === 'node_modules') || (!all && !showHidden && d.name.startsWith('.'))) continue;
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (ignores.some(fn => fn(rel))) continue;
      const full = join(dir, d.name);
      if (d.isDirectory()) { if (maxDepth === undefined || depth < maxDepth) await walk(full, rel, depth + 1); }
      else if (d.isFile() && (!globFn || globFn(rel))) {
        const st = await stat(full).catch(() => null);
        if (st?.isFile()) out.push({ fullPath: full, relPath: rel, mtimeMs: Number(st.mtimeMs), size: Number(st.size) });
      }
    }
  }
  await walk(rootPath, '', 1);
  if (sort === 'mtime') out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath));
  else out.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return out;
}

function spawnRg(rgBin, args, signal) {
  return new Promise((res, rej) => {
    signal?.throwIfAborted();
    const [bin, ...prefix] = Array.isArray(rgBin) ? rgBin : [rgBin];
    const out = [], err = [], child = spawn(bin, [...prefix, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const onAbort = () => child.kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', c => out.push(c));
    child.stderr.on('data', c => err.push(c));
    child.on('error', e => { signal?.removeEventListener('abort', onAbort); rej(e); });
    child.on('close', code => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return rej(signal.reason);
      res({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

function renderAnchor(lineNo, rawText, withHash) {
  const clean = rawText.replace(/\r?\n$/, '').replace(/\r$/, '');
  return `${lineNo}${withHash ? `:${lineHash(clean)}` : ''}|${clipDisplay(clean)}`;
}

function formatSearchOutput({ pattern, totalHits, totalFiles, groups, maxBytes, withHash, skipStr, filesOnly }) {
  const qPat = quotePat(pattern), skipParen = skipStr ? ` (skipped: ${skipStr})` : '';
  if (totalHits === 0) {
    const head = capAnchor(`SEARCH ${qPat} 0 hits in 0 files${skipParen}`);
    return skipStr ? `${head}\n(skipped: ${skipStr}; pass all:true to include)` : head;
  }
  const footer = skipStr ? `(skipped: ${skipStr}; pass all:true to include)` : '';
  const bodyCap = Math.max(128, maxBytes - 180 - (footer ? utf8ByteLength(footer) + 2 : 0));

  if (filesOnly) {
    const rows = [];
    for (let bytes = 0, i = 0; i < groups.length; i++) {
      const row = `${groups[i].relPath} (${groups[i].count})`;
      const add = utf8ByteLength(row) + (rows.length ? 1 : 0);
      if (rows.length > 0 && bytes + add > bodyCap) break;
      rows.push(row); bytes += add;
    }
    const trunc = rows.length < totalFiles ? `, ${rows.length} shown` : '';
    return [capAnchor(`SEARCH ${qPat} ${totalHits} hits in ${totalFiles} files (filesOnly${trunc})${skipParen}`), rows.join('\n'),
      ...(rows.length < totalFiles ? [`... (${totalFiles - rows.length} more files omitted)`] : []), ...(footer ? [footer] : [])].join('\n');
  }

  const blocks = [];
  let bytes = 0, shownHits = 0, fullBreak = false;
  for (const g of groups) {
    const hdr = `${g.relPath} (${g.fileTotalHits})`, hdrBytes = utf8ByteLength(hdr) + (blocks.length ? 2 : 0);
    if (blocks.length > 0 && bytes + hdrBytes + 16 > bodyCap) { fullBreak = true; break; }
    const lines = [];
    let fileBytes = hdrBytes, prevLn = null;
    for (const r of g.rows) {
      const rowStr = `${prevLn !== null && r.lineNo > prevLn + 1 ? '--\n' : ''}${renderAnchor(r.lineNo, r.rawText, withHash)}`;
      const add = utf8ByteLength(rowStr) + 1;
      if ((lines.length > 0 || blocks.length > 0) && bytes + fileBytes + add > bodyCap) { fullBreak = true; break; }
      lines.push(rowStr); fileBytes += add; prevLn = r.lineNo;
      if (r.isMatch) shownHits++;
    }
    if (!lines.length) break;
    blocks.push(`${hdr}\n${lines.join('\n')}`);
    bytes += fileBytes;
    if (fullBreak) break;
  }
  const head = capAnchor(`SEARCH ${qPat} ${totalHits} hits in ${totalFiles} files${shownHits < totalHits ? ` (${shownHits} shown)` : ''}${skipParen}`);
  return [head, ...blocks, ...(shownHits < totalHits ? [`... (${totalHits - shownHits} more hits omitted; narrow path/glob or raise max/budget)`] : []),
    ...(footer ? [footer] : [])].join('\n');
}

async function searchRg(rgBin, rootPath, isDir, opts, signal) {
  const { pattern, literal, ignoreCase, glob, maxDepth, all, showHidden, context, limit, maxBytes, filesOnly, sort, withHash, skipStr } = opts;
  const rootBase = basename(rootPath);
  const shared = ['--no-config', '--color', 'never', ...(literal ? ['--fixed-strings'] : []), ...(ignoreCase ? ['--ignore-case'] : [])];
  const baseArgs = [...shared, '--max-filesize', '8M', ...(maxDepth !== undefined ? ['--max-depth', String(maxDepth)] : []),
    ...(all || !isDir ? ['--hidden', '--no-ignore'] : [
      ...((showHidden || rootBase.startsWith('.')) ? ['--hidden'] : []),
      ...(rootBase !== '.git' ? ['--glob', '!.git', '--glob', '!.git/**'] : []),
      ...(rootBase !== 'node_modules' ? ['--glob', '!node_modules', '--glob', '!node_modules/**'] : []),
    ]), ...(glob !== undefined ? ['--glob', glob] : [])];

  const cRes = await spawnRg(rgBin, [...baseArgs, '--count', '--with-filename', '--no-heading', '--', pattern, rootPath], signal);
  if (cRes.code === 1) return formatSearchOutput({ pattern, totalHits: 0, totalFiles: 0, groups: [], maxBytes, withHash, skipStr, filesOnly });
  if (cRes.code !== 0) throw Object.assign(new Error(`RG_ERROR_${cRes.code}: ${cRes.stderr.trim()}`), { rgExitCode: cRes.code });

  const fileCounts = [];
  for (const line of cRes.stdout.split(/\r?\n/)) {
    const idx = line.lastIndexOf(':');
    if (idx <= 0) continue;
    const fullPath = line.slice(0, idx), count = Number(line.slice(idx + 1));
    if (!Number.isSafeInteger(count) || count < 1) continue;
    const mtimeMs = sort === 'mtime' ? Number((await stat(fullPath).catch(() => null))?.mtimeMs ?? 0) : 0;
    fileCounts.push({ fullPath, relPath: toRel(rootPath, fullPath, isDir), count, mtimeMs });
  }
  fileCounts.sort(sort === 'mtime' ? (a, b) => b.mtimeMs - a.mtimeMs || a.relPath.localeCompare(b.relPath) : (a, b) => a.relPath.localeCompare(b.relPath));

  const totalHits = fileCounts.reduce((s, f) => s + f.count, 0), totalFiles = fileCounts.length;
  if (filesOnly) return formatSearchOutput({ pattern, totalHits, totalFiles, groups: fileCounts.slice(0, limit), maxBytes, withHash, skipStr, filesOnly: true });

  const selected = [];
  for (let acc = 0, i = 0; i < fileCounts.length && acc < limit; i++) { selected.push(fileCounts[i]); acc += fileCounts[i].count; }

  const byFile = new Map();
  for (let i = 0; i < selected.length; i += 100) {
    const chunk = selected.slice(i, i + 100).map(f => f.fullPath);
    const jRes = await spawnRg(rgBin, [...shared, '--json', '--line-number', ...(context > 0 ? ['--context', String(context)] : []), '--max-count', String(limit), '--', pattern, ...chunk], signal);
    if (jRes.code !== 0 && jRes.code !== 1) throw Object.assign(new Error(`RG_ERROR_${jRes.code}: ${jRes.stderr.trim()}`), { rgExitCode: jRes.code });
    for (const line of jRes.stdout.split(/\r?\n/)) {
      if (!line) continue;
      let evt; try { evt = JSON.parse(line); } catch { continue; }
      if ((evt.type !== 'match' && evt.type !== 'context') || !evt.data?.path?.text || !Number.isInteger(evt.data?.line_number)) continue;
      const key = resolve(evt.data.path.text);
      let entry = byFile.get(key);
      if (!entry) {
        entry = { matches: [], lines: new Map() };
        byFile.set(key, entry);
      }
      entry.lines.set(evt.data.line_number, evt.data.lines?.text ?? (evt.data.lines?.bytes ? Buffer.from(evt.data.lines.bytes, 'base64').toString('utf8') : ''));
      if (evt.type === 'match') entry.matches.push(evt.data.line_number);
    }
  }

  let rem = limit;
  const groups = [];
  for (const f of selected) {
    if (rem <= 0) break;
    const hitData = byFile.get(resolve(f.fullPath));
    if (!hitData?.matches.length) continue;
    const kept = hitData.matches.slice(0, rem); rem -= kept.length;
    const matchSet = new Set(kept), wanted = new Set();
    for (const m of kept) for (let ln = Math.max(1, m - context); ln <= m + context; ln++) if (hitData.lines.has(ln)) wanted.add(ln);
    groups.push({ relPath: f.relPath, fileTotalHits: f.count, rows: [...wanted].sort((a, b) => a - b).map(ln => ({ lineNo: ln, rawText: hitData.lines.get(ln), isMatch: matchSet.has(ln) })) });
  }
  return formatSearchOutput({ pattern, totalHits, totalFiles, groups, maxBytes, withHash, skipStr, filesOnly: false });
}

async function searchNode(rootPath, isDir, regex, opts, signal) {
  const { pattern, globFn, maxDepth, all, showHidden, context, limit, maxBytes, filesOnly, sort, withHash, skipStr } = opts;
  const files = await collectFiles(rootPath, isDir, { globFn, maxDepth, all, showHidden, sort }, signal);
  signal?.throwIfAborted();
  const groups = [];
  let totalHits = 0, totalFiles = 0, keptHits = 0;
  for (const f of files) {
    signal?.throwIfAborted();
    if (f.size > MAX_SCAN_FILE_BYTES) continue;
    let buf; try { buf = await readFile(f.fullPath, { signal }); } catch { signal?.throwIfAborted(); continue; }
    if (buf.includes(0)) continue;
    const lines = indexLines(decodeTextSlice(buf).text), hitIdx = [];
    for (let i = 0; i < lines.length; i++) if (regex.test(lines[i].text)) hitIdx.push(i);
    if (!hitIdx.length) continue;
    totalFiles++; totalHits += hitIdx.length;
    if (filesOnly) { if (groups.length < limit) groups.push({ relPath: f.relPath, count: hitIdx.length }); continue; }
    if (keptHits >= limit) continue;
    const picked = hitIdx.slice(0, limit - keptHits); keptHits += picked.length;
    const matchLines = new Set(picked.map(i => lines[i].lineNo)), wanted = new Set();
    for (const idx of picked) for (let k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) wanted.add(k);
    groups.push({ relPath: f.relPath, fileTotalHits: hitIdx.length, rows: [...wanted].sort((a, b) => a - b).map(i => ({ lineNo: lines[i].lineNo, rawText: lines[i].text, isMatch: matchLines.has(lines[i].lineNo) })) });
  }
  return formatSearchOutput({ pattern, totalHits, totalFiles, groups, maxBytes, withHash, skipStr, filesOnly });
}

/** Search files with ripgrep (or Node fallback) returning N:hh| anchored matches, or list files by mtime. */
export async function workspaceSearch(args = {}, ctx = {}) {
  const signal = ctx?.signal;
  signal?.throwIfAborted();
  const {
    path, pattern, glob: rawGlob, literal = false, context = 0, max, maxResults,
    budget, maxChars, filesOnly = false, all = false, ignoreCase = false, includeHidden = false, sort, maxDepth,
    wait, waitMs,
  } = args;

  const glob = process.platform === 'win32' && typeof rawGlob === 'string' ? rawGlob.replaceAll('\\', '/') : rawGlob;
  if (path !== undefined && (typeof path !== 'string' || !path.trim())) throw new TypeError('path must be a non-empty string');
  if (pattern !== undefined && (typeof pattern !== 'string' || !pattern)) throw new TypeError('pattern must be a non-empty string');
  if (glob !== undefined && (typeof glob !== 'string' || !glob.trim())) throw new TypeError('glob must be a non-empty string');
  for (const [k, v] of [['literal', literal], ['filesOnly', filesOnly], ['all', all], ['ignoreCase', ignoreCase], ['includeHidden', includeHidden]]) {
    if (typeof v !== 'boolean') throw new TypeError(`${k} must be a boolean`);
  }
  if (!Number.isSafeInteger(context) || context < 0 || context > 20) throw new TypeError('context must be 0..20');
  const limit = max ?? maxResults ?? 60;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new TypeError('max must be 1..500');
  const maxBytes = Math.min(40_000, budget ?? maxChars ?? 8000);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('budget must be a positive integer');
  const resolvedSort = sort ?? (pattern === undefined ? 'mtime' : 'path');
  if (resolvedSort !== 'path' && resolvedSort !== 'mtime') throw new TypeError('sort must be "path" or "mtime"');
  if (maxDepth !== undefined && (!Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 20)) throw new TypeError('maxDepth must be 1..20');
  const defaultWaitSec = ctx?.defaultSearchWaitSec ?? ctx?.defaultWaitSec ?? 10;
  const requestedWaitSec = resolveWaitSec(wait, waitMs, defaultWaitSec);
  // Explicit wait may shorten the foreground window but never extend it: long searches always background.
  const waitSec = Math.min(requestedWaitSec, defaultWaitSec);
  const waitNote = requestedWaitSec > waitSec ? `, wait ${fmtSec(requestedWaitSec)} capped` : '';

  const rootPath = resolvePath(ctx?.rootDir ?? process.cwd(), path ?? '.');
  const st = await statFile(rootPath);
  if (!st) throw new Error(`WORKSPACE_NOT_FOUND: ${path ?? '.'}`);
  const isDir = st.isDirectory();
  if (!isDir && !st.isFile()) throw new Error(`WORKSPACE_NOT_FILE: ${path ?? '.'}`);

  const globFn = glob !== undefined ? compileGlob(glob) : null;
  const showHidden = all || includeHidden;
  const runSearch = async ({ signal: runSignal } = {}) => {
    runSignal?.throwIfAborted();
    const skipStr = isDir && !all ? await scanSkipped(rootPath, showHidden, runSignal) : '';
    runSignal?.throwIfAborted();
    if (pattern === undefined) {
      const files = await collectFiles(rootPath, isDir, { globFn, maxDepth, all, showHidden, sort: resolvedSort }, runSignal);
      const rows = [], cap = Math.max(128, maxBytes - 180);
      for (let bytes = 0, i = 0; i < Math.min(limit, files.length); i++) {
        const rel = files[i].relPath, add = utf8ByteLength(rel) + (rows.length ? 1 : 0);
        if (rows.length > 0 && bytes + add > cap) break;
        rows.push(rel); bytes += add;
      }
      const skipParen = skipStr ? ` (skipped: ${skipStr})` : '';
      const head = capAnchor(`SEARCH files: ${rows.length}${files.length > rows.length ? `/${files.length}` : ''} in ${path?.trim() || '.'}${rows.length < files.length ? ', truncated' : ''}${skipParen}`);
      return [head, rows.length ? rows.join('\n') : '(no files)', ...(skipStr ? [`(skipped: ${skipStr}; pass all:true to include)`] : [])].join('\n');
    }

    const opts = { pattern, literal, ignoreCase, glob, globFn, maxDepth, all, showHidden, context, limit, maxBytes, filesOnly, sort: resolvedSort, withHash: ctx?.withHash ?? true, skipStr };
    const rgBin = await resolveRg(ctx?.rgBin);
    runSignal?.throwIfAborted();
    if (rgBin) {
      try { return await searchRg(rgBin, rootPath, isDir, opts, runSignal); }
      catch (err) { if (err?.name === 'AbortError' || runSignal?.aborted) throw err; }
    }
    return searchNode(rootPath, isDir, buildRegex(pattern, { literal, ignoreCase }), opts, runSignal);
  };

  if (!ctx?.jobManager) return runSearch({ signal });
  const res = await ctx.jobManager.adoptAsyncJob({ waitSec, signal, task: runSearch });
  if (res.status === 'done') return res.output;
  const pathLabel = path?.trim() || '.';
  return [
    capAnchor(`SEARCH bg id=${res.id} (running >${fmtSec(waitSec)}${waitNote}, path=${pathLabel}, will auto-wake on exit)`),
    `log: ${res.logPath}`,
    '正在扫描大目录，可用 workspace_job(action="cancel", id=...) 取消，或等待结束自动唤醒。',
  ].join('\n');
}
