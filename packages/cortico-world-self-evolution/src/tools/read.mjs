import { createHash } from 'node:crypto';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { readByteBudget, waterFill } from '../algos/budget.mjs';
import { compileGlob, parsePathRange } from '../algos/glob.mjs';
import { decodeTextSlice, formatAnchoredLines, indexLines, sliceUtf8Head, utf8ByteLength } from '../algos/lines.mjs';
import { extractOutline, findSymbolRange, formatOutline } from '../algos/outline.mjs';
import { rememberRead, resolvePath, statFile, statVersion } from '../io/fsx.mjs';

const INLINE_READ_CAP = 4 * 1024 * 1024;
const MAX_DIR_SCAN = 2000;
const CHUNK_BYTES = 64 * 1024;

const formatSize = b => (b < 1024 ? `${b}B` : b < 1048576
  ? `${(b / 1024).toFixed(1).replace(/\.0$/, '')}KB`
  : `${(b / 1048576).toFixed(1).replace(/\.0$/, '')}MB`);
const capAnchor = (line, max = 160) => (line.length <= max ? line : `${line.slice(0, max - 3)}...`);
const posInt = (v, k) => { if (!Number.isSafeInteger(v) || v < 1) throw new TypeError(`${k} must be a positive integer`); };

function normalizeSpecs(args = {}) {
  const { path, paths, budget, maxTotalChars, limit, version, startLine, endLine, maxLines, depth, glob, sort } = args;
  if (paths !== undefined && path !== undefined) throw new TypeError('pass either path or paths, not both');
  const reqBudget = budget ?? maxTotalChars ?? limit;
  if (reqBudget !== undefined) posInt(reqBudget, budget !== undefined ? 'budget' : 'maxTotalChars');
  if (version !== undefined && (typeof version !== 'string' || !version.trim())) throw new TypeError('version must be a non-empty string');

  let rawList;
  if (paths === undefined) {
    if (typeof path !== 'string' || !path.trim()) throw new TypeError('paths (or path) is required');
    rawList = [path];
  } else {
    if (!Array.isArray(paths) || !paths.length) throw new TypeError('paths must be a non-empty array');
    rawList = paths;
  }

  const items = rawList.map(entry => {
    const obj = typeof entry === 'string' ? { path: entry } : entry;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || typeof obj.path !== 'string' || !obj.path.trim()) {
      if (rawList.length === 1) throw new TypeError('path must be a non-empty string');
      return { displayPath: typeof entry === 'string' ? entry : '', error: 'Each paths entry must be a string or { path, ... }' };
    }
    const rawTrimmed = obj.path.trim();
    const parsed = parsePathRange(rawTrimmed);
    const rawBase = parsed.symbol !== undefined
      ? ((parsed.startLine !== undefined || parsed.endLine !== undefined)
          ? rawTrimmed.replace(/:(-\d+|\d+(?:-\d*)?)$/, '')
          : rawTrimmed)
      : undefined;
    const sLine = obj.startLine ?? parsed.startLine ?? startLine;
    const eLine = obj.endLine ?? parsed.endLine ?? endLine;
    const mLines = obj.maxLines ?? maxLines;
    const dDepth = obj.depth ?? depth ?? 1;
    const dGlob = obj.glob ?? glob;
    const dSort = obj.sort ?? sort ?? 'path';
    if (sLine !== undefined && (!Number.isSafeInteger(sLine) || sLine === 0)) throw new TypeError('startLine must be a non-zero integer');
    if (eLine !== undefined) posInt(eLine, 'endLine');
    if (sLine !== undefined && sLine > 0 && eLine !== undefined && eLine < sLine) throw new TypeError('endLine < startLine');
    if (mLines !== undefined) posInt(mLines, 'maxLines');
    if (!Number.isSafeInteger(dDepth) || dDepth < 1 || dDepth > 20) throw new TypeError('depth must be 1..20');
    if (dGlob !== undefined && (typeof dGlob !== 'string' || !dGlob.trim())) throw new TypeError('glob must be a non-empty string');
    if (dSort !== 'path' && dSort !== 'mtime') throw new TypeError('sort must be "path" or "mtime"');
    return {
      displayPath: parsed.path, path: parsed.path, symbol: parsed.symbol, ...(rawBase ? { rawBase } : {}),
      startLine: sLine, endLine: eLine, maxLines: mLines, depth: dDepth,
      globFn: dGlob !== undefined ? compileGlob(process.platform === 'win32' ? dGlob.replaceAll('\\', '/') : dGlob) : null, sort: dSort,
    };
  });

  const first = items[0];
  const explicitRange = items.length === 1 && !first.error && (
    first.startLine !== undefined || first.endLine !== undefined || first.maxLines !== undefined || first.symbol !== undefined
  );
  return { items, version, reqBudget, totalBudget: readByteBudget({ pathCount: items.length, explicitRange, requestedMaxBytes: reqBudget }) };
}

async function listDirEntries(absDir, spec, signal) {
  const entries = [];
  let capped = false;
  async function walk(dir, relPrefix, curDepth) {
    signal?.throwIfAborted();
    if (entries.length >= MAX_DIR_SCAN) { capped = true; return; }
    let list;
    try { list = await readdir(dir, { withFileTypes: true }); }
    catch (err) { if (curDepth > 1) return; throw err; }
    list.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of list) {
      if (entries.length >= MAX_DIR_SCAN) { capped = true; break; }
      const full = join(dir, d.name);
      const isSym = d.isSymbolicLink();
      const st = (isSym || spec.sort === 'mtime') ? await stat(full).catch(() => null) : null;
      const isDir = d.isDirectory() || Boolean(isSym && st?.isDirectory());
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      const name = isDir ? `${rel}/` : rel;
      if (!spec.globFn || spec.globFn(name)) entries.push({ name, mtimeMs: st ? Number(st.mtimeMs) : 0 });
      if (isDir && !isSym && curDepth < spec.depth) await walk(full, rel, curDepth + 1);
    }
  }
  await walk(absDir, '', 1);
  if (spec.sort === 'mtime') entries.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  else entries.sort((a, b) => a.name.localeCompare(b.name));
  return { kind: 'dir', displayPath: spec.displayPath, depth: spec.depth, entries: entries.map(e => e.name), capped };
}

function binaryErr(displayPath, size, cause) {
  return new Error(`WORKSPACE_BINARY_FILE: ${displayPath} (${formatSize(size)}) contains NUL bytes; use workspace_run to inspect`, cause ? { cause } : undefined);
}

async function readLargeStreamed(absPath, displayPath, size, spec, signal) {
  const digest = createHash('sha256');
  const handle = await open(absPath, 'r');
  try {
    const probe = Buffer.allocUnsafe(Math.min(size, CHUNK_BYTES));
    const { bytesRead: pLen } = await handle.read(probe, 0, probe.length, 0);
    try { decodeTextSlice(probe.subarray(0, pLen), { partial: pLen < size }); }
    catch (err) { if (err?.message === 'WORKSPACE_BINARY_FILE') throw binaryErr(displayPath, size, err); throw err; }

    const tailCount = spec.startLine !== undefined && spec.startLine < 0 ? Math.max(1, -spec.startLine) : 0;
    const sLine = spec.startLine !== undefined && spec.startLine > 0 ? spec.startLine : 1;
    const eLine = spec.endLine ?? (spec.maxLines ? sLine + spec.maxLines - 1 : (tailCount ? Infinity : sLine + 800));
    const ring = [], picked = [], buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let pos = 0, lineNo = 1, acc = [], pickedBytes = 0, invalidUtf8 = false;

    const flush = () => {
      const raw = acc.length === 1 ? acc[0] : Buffer.concat(acc);
      acc = [];
      if (raw.includes(0)) throw binaryErr(displayPath, size);
      const clean = raw.length && raw[raw.length - 1] === 0x0D ? raw.subarray(0, -1) : raw;
      const toEntry = () => { const d = decodeTextSlice(clean); if (d.invalidUtf8) invalidUtf8 = true; return { lineNo, text: d.text }; };
      if (tailCount > 0) { ring.push(toEntry()); if (ring.length > tailCount) ring.shift(); }
      else if (lineNo >= sLine && lineNo <= eLine && pickedBytes < 512 * 1024) {
        const entry = toEntry(); picked.push(entry); pickedBytes += utf8ByteLength(entry.text) + 12;
      }
      lineNo++;
    };
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      const sub = buf.subarray(0, bytesRead);
      digest.update(sub);
      let start = 0;
      for (let i = 0; i < bytesRead; i++) if (sub[i] === 0x0A) { if (i > start) acc.push(Buffer.from(sub.subarray(start, i))); flush(); start = i + 1; }
      if (start < bytesRead) acc.push(Buffer.from(sub.subarray(start, bytesRead)));
      pos += bytesRead;
    }
    if (acc.length) flush();

    const totalLines = Math.max(0, lineNo - 1);
    const chosen = tailCount > 0 ? ring : picked;
    const reqStart = chosen.length ? chosen[0].lineNo : (tailCount ? Math.max(1, totalLines - tailCount + 1) : sLine);
    const reqEnd = chosen.length ? Math.min(eLine, chosen[chosen.length - 1].lineNo) : reqStart - 1;
    return {
      kind: 'file', digest: digest.digest('hex'), displayPath, ext: extname(absPath), text: null, streamedLines: chosen, totalLines, reqStart, reqEnd,
      hasExplicitRange: spec.startLine !== undefined || spec.endLine !== undefined || spec.maxLines !== undefined, invalidUtf8, symInfo: null,
    };
  } finally { await handle.close(); }
}

async function resolveSpecTarget(spec, rootDir) {
  if (spec.symbol === undefined || !spec.rawBase) {
    const absPath = resolvePath(rootDir, spec.path);
    return { spec, absPath, st: await statFile(absPath) };
  }
  // Probe literal `#` filenames before splitting `#symbol` right-to-left (handles `file#1.md#sym` and `doc.md#Issue #42`).
  const raw = spec.rawBase;
  const fullAbs = resolvePath(rootDir, raw);
  const fullSt = await statFile(fullAbs);
  if (fullSt) {
    return { spec: { ...spec, displayPath: raw, path: raw, symbol: undefined }, absPath: fullAbs, st: fullSt };
  }
  const lastSep = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
  for (let pos = raw.lastIndexOf('#'); pos > lastSep + 1; pos = raw.lastIndexOf('#', pos - 1)) {
    const candPath = raw.slice(0, pos);
    const candSym = raw.slice(pos + 1).trim();
    if (!candSym) continue;
    const absPath = resolvePath(rootDir, candPath);
    const st = await statFile(absPath);
    if (st) {
      return { spec: { ...spec, displayPath: candPath, path: candPath, symbol: candSym }, absPath, st };
    }
  }
  const absPath = resolvePath(rootDir, spec.path);
  return { spec, absPath, st: await statFile(absPath) };
}

async function loadItem(rawSpec, rootDir, version, signal, stateDir, preResolved = null) {
  if (rawSpec.error) return { kind: 'error', displayPath: rawSpec.displayPath, error: rawSpec.error };
  const { spec, absPath, st } = preResolved ?? await resolveSpecTarget(rawSpec, rootDir);
  if (!st) throw new Error(`WORKSPACE_NOT_FOUND: ${spec.displayPath}`);
  if (st.isDirectory()) {
    if (spec.symbol !== undefined) throw new Error(`WORKSPACE_NOT_FILE: ${spec.displayPath}`);
    if (version !== undefined) throw new TypeError('version is not supported when reading a directory');
    return listDirEntries(absPath, spec, signal);
  }
  if (!st.isFile()) throw new Error(`WORKSPACE_NOT_FILE: ${spec.displayPath}`);
  if (version !== undefined && statVersion(st) !== version) {
    throw new Error(`WORKSPACE_CONFLICT: ${spec.displayPath} changed (expected=${version}, actual=${statVersion(st)})`);
  }

  const size = Number(st.size);
  if (size > INLINE_READ_CAP && !spec.symbol) {
    const data = await readLargeStreamed(absPath, spec.displayPath, size, spec, signal);
    await rememberRead(stateDir, absPath, data.digest);
    return { ...data, version: statVersion(st) };
  }
  const buf = await readFile(absPath, { signal });
  let decoded;
  try { decoded = decodeTextSlice(buf); }
  catch (err) { if (err?.message === 'WORKSPACE_BINARY_FILE') throw binaryErr(spec.displayPath, size, err); throw err; }

  const lines = indexLines(decoded.text);
  const totalLines = lines.length;
  const ext = extname(absPath);
  let symInfo = null;
  if (spec.symbol) {
    const outline = extractOutline(decoded.text, ext, { maxBytes: Infinity, maxEntries: 500 });
    symInfo = findSymbolRange(outline, spec.symbol);
    if (!symInfo) {
      const qLower = spec.symbol.toLowerCase();
      const cands = outline.filter(e => e.name.toLowerCase().includes(qLower));
      const hint = formatOutline(cands.length ? cands : outline, { maxBytes: 1024 });
      throw new Error(`WORKSPACE_SYMBOL_NOT_FOUND: symbol "${spec.symbol}" not found in ${spec.displayPath}${hint ? `\n${hint}` : ''}`);
    }
  }

  const hasExplicitRange = Boolean(symInfo || spec.startLine !== undefined || spec.endLine !== undefined || spec.maxLines !== undefined);
  let reqStart = symInfo ? symInfo.startLine : 1;
  let reqEnd = symInfo ? symInfo.endLine : totalLines;
  if (spec.startLine !== undefined) reqStart = spec.startLine < 0 ? Math.max(1, totalLines + spec.startLine + 1) : spec.startLine;
  if (spec.endLine !== undefined) reqEnd = Math.min(totalLines, spec.endLine);
  else if (symInfo && spec.startLine !== undefined) reqEnd = reqStart;
  if (spec.maxLines !== undefined) reqEnd = Math.min(reqEnd, reqStart + spec.maxLines - 1);

  await rememberRead(stateDir, absPath, createHash('sha256').update(buf).digest('hex'));
  return {
    kind: 'file', version: statVersion(st), displayPath: spec.displayPath, ext, text: decoded.text, lines, totalLines,
    reqStart, reqEnd, hasExplicitRange, invalidUtf8: decoded.invalidUtf8, symInfo,
  };
}

function renderDirItem(data, maxBytes) {
  const dirLabel = data.displayPath === '.' ? '.' : `${data.displayPath.replace(/[\\/]+$/, '')}/`;
  const total = data.entries.length;
  if (!total) return { kind: 'dir', dirLabel, shown: 0, total: 0, depth: data.depth, truncated: data.capped, body: '(empty directory)', bytes: 17 };
  const rows = [];
  let bytes = 0, truncated = data.capped;
  for (const name of data.entries) {
    const add = utf8ByteLength(name) + (rows.length ? 1 : 0);
    if (rows.length > 0 && bytes + add > maxBytes) { truncated = true; break; }
    if (rows.length === 0 && add > maxBytes) { rows.push(sliceUtf8Head(name, maxBytes)); truncated = true; break; }
    rows.push(name);
    bytes += add;
  }
  const body = truncated && total > rows.length ? `${rows.join('\n')}\n... (+${total - rows.length} more)` : rows.join('\n');
  return { kind: 'dir', dirLabel, shown: rows.length, total, depth: data.depth, truncated, body, bytes: utf8ByteLength(body) };
}

function formatSlice(data, start, end, maxBytes, withHash) {
  const clipLongLines = !data.hasExplicitRange || (data.reqEnd - data.reqStart + 1) > 3;
  if (!data.streamedLines) return formatAnchoredLines(data.lines, start, end, { maxBytes, withHash, clipLongLines });
  const sub = data.streamedLines.filter(l => l.lineNo >= start && l.lineNo <= end);
  const res = formatAnchoredLines(sub, 1, sub.length, { maxBytes, withHash, clipLongLines });
  if (!sub.length) return { ...res, startLine: start, endLine: start - 1, nextStartLine: null };
  const s = sub[0].lineNo, e = res.endLine > 0 ? sub[res.endLine - 1].lineNo : s - 1;
  return { ...res, startLine: s, endLine: e, truncated: res.truncated || e < end, nextStartLine: e < data.totalLines ? e + 1 : null };
}

function renderFileItem(data, maxBytes, withHash) {
  const symTag = data.symInfo ? `#${data.symInfo.name}` : '';
  if (!data.totalLines) return { kind: 'file', symTag, detail: 'L0/0 (0B, empty)', body: '(empty file)', truncated: false, bytes: 0 };
  if (data.reqStart > data.totalLines || data.reqEnd < data.reqStart) {
    return { kind: 'file', symTag, detail: `L${data.reqStart}-${data.reqStart - 1}/${data.totalLines} (0B, out of range)`, body: `(out of range: file has ${data.totalLines} lines)`, truncated: false, bytes: 0 };
  }

  let res = formatSlice(data, data.reqStart, data.reqEnd, maxBytes, withHash);
  if (data.hasExplicitRange && res.truncated && maxBytes > 0) {
    const slackLimit = Math.floor(maxBytes * 1.15);
    const probe = formatSlice(data, data.reqStart, data.reqEnd, slackLimit, withHash);
    if (!probe.truncated) res = probe;
  }
  let suffix = '';
  if (!data.hasExplicitRange && res.truncated && data.text !== null && maxBytes >= 240) {
    const probe = extractOutline(data.text, data.ext, { startLine: res.endLine + 1, maxBytes: 4096 });
    if (probe.length > 0) {
      const outCap = Math.min(2048, Math.max(120, Math.floor(maxBytes * 0.25)));
      res = formatSlice(data, data.reqStart, data.reqEnd, Math.max(80, maxBytes - outCap - 80), withHash);
      const outlineText = formatOutline(extractOutline(data.text, data.ext, { startLine: res.endLine + 1, maxBytes: outCap }), { maxBytes: outCap });
      if (outlineText) suffix = `\n--- outline (L${res.endLine + 1}-${data.totalLines}; continue with ${data.displayPath}:${res.nextStartLine}- or #symbol) ---\n${outlineText}`;
    }
  }
  if (!suffix && res.truncated && res.nextStartLine) {
    suffix = `\n--- truncated at ${formatSize(maxBytes)}; continue with ${data.displayPath}:${res.nextStartLine}-${data.hasExplicitRange && data.reqEnd < data.totalLines ? data.reqEnd : ''} ---`;
  }

  const body = suffix ? `${res.text}${suffix}` : res.text;
  const truncTag = res.truncated && res.nextStartLine ? `, truncated, next:${res.nextStartLine}` : (res.truncated ? ', truncated' : '');
  const detail = `L${res.startLine}-${res.endLine}/${data.totalLines} (${formatSize(res.bytes)}${truncTag}${data.invalidUtf8 ? ', lossy-utf8' : ''})`;
  return { kind: 'file', symTag, detail, body, truncated: res.truncated, bytes: utf8ByteLength(body) };
}

/** Read UTF-8 files (with N:hh| anchors, #symbol, flat ranges, and head+outline) or list directories. */
export async function workspaceRead(args = {}, ctx = {}) {
  const signal = ctx?.signal;
  signal?.throwIfAborted();
  const rootDir = ctx?.rootDir ?? process.cwd();
  const withHash = ctx?.withHash ?? true;
  const { items, reqBudget, totalBudget, version } = normalizeSpecs(args);

  if (items.length === 1) {
    const resolved = !items[0].error && items[0].symbol !== undefined ? await resolveSpecTarget(items[0], rootDir) : null;
    const effSpec = resolved ? resolved.spec : items[0];
    const effExplicitRange = !effSpec.error && (
      effSpec.startLine !== undefined || effSpec.endLine !== undefined || effSpec.maxLines !== undefined || effSpec.symbol !== undefined
    );
    const effBudget = readByteBudget({ pathCount: 1, explicitRange: effExplicitRange, requestedMaxBytes: reqBudget });
    const data = await loadItem(effSpec, rootDir, version, signal, ctx.stateDir, resolved);
    if (data.kind === 'dir') {
      const r = renderDirItem(data, effBudget);
      return `${capAnchor(`READ ${r.dirLabel} (${r.shown}${r.truncated ? `/${r.total}` : ''} entries${r.depth > 1 ? `, depth=${r.depth}` : ''}${r.truncated ? ', truncated' : ''})`)}\n${r.body}`;
    }
    const r = renderFileItem(data, effBudget, withHash);
    const suffix = ` version=${data.version}`;
    return `${capAnchor(`READ ${data.displayPath}${r.symTag} ${r.detail}`, 160 - suffix.length)}${suffix}\n${r.body}`;
  }

  const loaded = await Promise.all(items.map(async spec => {
    try { return await loadItem(spec, rootDir, version, signal, ctx.stateDir); }
    catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      return { kind: 'error', displayPath: spec.displayPath, error: err?.message ?? String(err) };
    }
  }));
  const natural = loaded.map(d => (d.kind === 'error' ? utf8ByteLength(d.error) : d.kind === 'dir' ? renderDirItem(d, totalBudget).bytes : renderFileItem(d, totalBudget, withHash).bytes));
  const overhead = Math.min(Math.floor(totalBudget * 0.4), 64 + loaded.length * 48);
  const alloc = waterFill(natural, Math.max(0, totalBudget - overhead), 64);

  let usedBytes = 0, truncated = false, errCount = 0;
  const sections = loaded.map((d, i) => {
    if (d.kind === 'error') { errCount++; usedBytes += utf8ByteLength(d.error); return `=== ${d.displayPath} (error) ===\n${d.error}`; }
    if (d.kind === 'dir') {
      const r = renderDirItem(d, alloc[i]); usedBytes += r.bytes; if (r.truncated) truncated = true;
      return `=== ${r.dirLabel} (${r.shown}${r.truncated ? `/${r.total}` : ''} entries${r.truncated ? ', truncated' : ''}) ===\n${r.body}`;
    }
    const r = renderFileItem(d, alloc[i], withHash); usedBytes += r.bytes; if (r.truncated) truncated = true;
    return `=== ${d.displayPath}${r.symTag} ${r.detail} version=${d.version} ===\n${r.body}`;
  });
  return `${capAnchor(`READ ${loaded.length} paths (${formatSize(usedBytes)} / ${formatSize(totalBudget)}${truncated ? ', truncated' : ''}${errCount ? `, ${errCount} err` : ''})`)}\n${sections.join('\n')}`;
}
