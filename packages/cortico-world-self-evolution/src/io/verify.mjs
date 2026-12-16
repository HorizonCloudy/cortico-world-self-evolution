import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import { basename, dirname, extname, join } from 'node:path';
import { findPython, privateMode, windows } from './platform.mjs';

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 3000;
const MAX_ERR_CHARS = 180;
const MAX_CONCURRENCY = 4;
const PY_CHECK = 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read(), sys.argv[1])';
const PY_XML_CHECK = 'import sys, xml.etree.ElementTree as ET; ET.parse(sys.argv[1])';
const PY_TOML_CHECK = 'import sys, tomllib; tomllib.load(open(sys.argv[1], "rb"))';
const PY_YAML_CHECK = 'import sys, yaml\nwith open(sys.argv[1], encoding="utf-8") as f:\n list(yaml.safe_load_all(f))';
const NODE_ESM_ERR = /Cannot use import statement outside a module|Unexpected token 'export'|await is only valid in async functions|Failed to load the ES module:/;
const PY_CHECKS = { '.py': PY_CHECK, '.xml': PY_XML_CHECK, '.toml': PY_TOML_CHECK, '.yaml': PY_YAML_CHECK, '.yml': PY_YAML_CHECK };
const CHECKERS = {
  '.json': 'json', '.ts': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.js': 'node', '.mjs': 'node', '.cjs': 'node', '.sh': 'bash',
  ...Object.fromEntries(Object.keys(PY_CHECKS).map(ext => [ext, 'python3'])),
};
const skipped = (checker, reason) => ({ status: 'skipped', checker, reason });
const ok = checker => ({ status: 'ok', checker });
const failed = (checker, diagnostic) => diagnostic
  ? { status: 'error', checker, diagnostic }
  : skipped(checker, 'checker-failed');

let activeSlots = 0;
const waitQueue = [];

function acquireSlot(signal) {
  if (signal?.aborted) return Promise.resolve(false);
  if (activeSlots < MAX_CONCURRENCY) { activeSlots++; return Promise.resolve(true); }
  return new Promise(resolve => {
    const wake = () => { signal?.removeEventListener('abort', abort); activeSlots++; resolve(true); };
    const abort = () => { const i = waitQueue.indexOf(wake); if (i >= 0) waitQueue.splice(i, 1); resolve(false); };
    signal?.addEventListener('abort', abort, { once: true });
    waitQueue.push(wake);
  });
}

function releaseSlot() {
  activeSlots = Math.max(0, activeSlots - 1);
  if (waitQueue.length > 0 && activeSlots < MAX_CONCURRENCY) waitQueue.shift()();
}

const compact = msg => {
  const s = String(msg ?? '').replace(/\s+/g, ' ').trim();
  return !s ? null : (s.length <= MAX_ERR_CHARS ? s : `${s.slice(0, MAX_ERR_CHARS - 3)}...`);
};

function offsetToLineCol(text, offset) {
  const end = Math.max(0, Math.min(text.length, offset));
  let line = 1, col = 1;
  for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) { line++; col = 1; } else col++;
  return { line, col };
}

function formatJsonError(err, text) {
  const raw = String(err?.message ?? 'Invalid JSON');
  const lc = raw.match(/\s*(?:in JSON )?at position \d+ \(line (\d+) column (\d+)\)/i);
  if (lc) return compact(`L${lc[1]}:${lc[2]} ${raw.slice(0, lc.index) || raw}`);
  const posM = raw.match(/\s*(?:in JSON )?at position (\d+)/i);
  if (posM) {
    const { line, col } = offsetToLineCol(text, Number(posM[1]));
    return compact(`L${line}:${col} ${raw.slice(0, posM.index) || raw}`);
  }
  if (/Unexpected end of JSON input/i.test(raw)) {
    const { line, col } = offsetToLineCol(text, text.length);
    return compact(`L${line}:${col} Unexpected end of JSON input`);
  }
  const snipM = raw.match(/^(Unexpected token '([^']+)'|[^,]+),\s*(?:\.\.\.)?"([\s\S]*)"(?:\.\.\.)?\s+is not valid JSON$/);
  const sIdx = snipM?.[3] ? text.indexOf(snipM[3]) : -1;
  if (sIdx >= 0) {
    const guess = raw.includes(', ..."') ? Math.max(0, Math.floor(snipM[3].length / 2) - 2) : 0;
    const rawIdx = snipM[2] ? snipM[3].indexOf(snipM[2], guess) : 0;
    const { line, col } = offsetToLineCol(text, sIdx + (rawIdx >= 0 ? rawIdx : Math.max(0, snipM[3].indexOf(snipM[2]))));
    return compact(`L${line}:${col} ${snipM[1]}`);
  }
  return compact(raw);
}

function formatNodeError(stderr) {
  const errM = stderr.match(/^(?:SyntaxError|ReferenceError|TypeError|EvalError|RangeError)(?:\s*\[[^\]]+\])?:\s*(.+)$/m);
  if (!errM) return null;
  const msg = errM[1].trim();
  const caretM = stderr.match(/^(.+?):(\d+)\r?\n[^\n]*\r?\n([ \t]*\^)/m);
  if (caretM) return compact(`L${caretM[2]}:${caretM[3].indexOf('^') + 1} ${msg}`);
  const lineM = stderr.match(/^(?!Node\.js\s)(.+?):(\d+)\r?$/m);
  return compact(lineM ? `L${lineM[2]}:1 ${msg}` : msg);
}

function formatPyError(stderr, text) {
  const last = [...stderr.matchAll(/^\s*File "[^"]+", line (\d+)/gm)].at(-1);
  if (!last) return null;
  const tail = stderr.slice(last.index + last[0].length);
  const errM = tail.match(/^((?:Syntax|Indentation|Tab)Error):\s*(.+)$/m);
  if (!errM) return null;
  const line = Number(last[1]);
  const caretM = tail.match(/^([ \t]*)\^+/m);
  const lead = (typeof text === 'string' ? (text.split(/\r?\n/)[line - 1] ?? '') : '').match(/^[ \t]*/)[0].length;
  const col = caretM ? lead + Math.max(0, caretM[1].length - 4) + 1 : 1;
  return compact(`L${line}:${col} ${errM[1] === 'SyntaxError' ? errM[2] : `${errM[1]}:${errM[2]}`}`);
}

function formatStructuredPyError(stderr) {
  const lines = String(stderr ?? '').trim().split(/\r?\n/).filter(Boolean);
  const last = lines.at(-1) ?? '';
  const xmlLc = last.match(/ParseError:\s*(.+?):\s*line\s+(\d+),\s*column\s+(\d+)/i);
  if (xmlLc) return compact(`L${xmlLc[2]}:${Number(xmlLc[3]) + 1} ${xmlLc[1]}`);
  const tomlLc = last.match(/TOMLDecodeError:\s*(.+?)\s*\(at line (\d+),\s*column (\d+)\)/i);
  if (tomlLc) return compact(`L${tomlLc[2]}:${tomlLc[3]} ${tomlLc[1]}`);
  const yamlLine = stderr.match(/line (\d+), column (\d+)/i);
  const yamlMsg = last.replace(/^[A-Za-z0-9_.]+Error:\s*/, '');
  if (yamlLine) return compact(`L${yamlLine[1]}:${yamlLine[2]} ${yamlMsg || last}`);
  return compact(yamlMsg || last);
}

function execCheck(cmd, args, { stdin, signal, timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = execFile(cmd, args, { timeout: timeoutMs, killSignal: 'SIGKILL', signal, maxBuffer: 256 * 1024, windowsHide: true },
        (err, _out, stderr) => {
          if (!err) return resolve({ ok: true });
          if (signal?.aborted || err.code === 'ABORT_ERR') return resolve({ reason: 'aborted' });
          if (err.killed || err.signal) return resolve({ reason: err.killed ? 'timeout' : 'interrupted' });
          if (typeof err.code === 'string') return resolve({ reason: err.syscall?.startsWith('spawn') ? 'checker-unavailable' : 'checker-failed' });
          resolve({ stderr: String(stderr || err.message || '') });
        });
    } catch { return resolve({ reason: 'checker-unavailable' }); }
    if (stdin !== undefined && child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(stdin); }
  });
}

export function formatShellError(stderr, targetPath) {
  const m = stderr.match(/: line (\d+):\s*(.+)/);
  const fallback = stderr.replaceAll(`${targetPath}:`, '').replaceAll(targetPath, basename(targetPath));
  return compact(m ? `L${m[1]}:1 ${m[2]}` : fallback);
}

/** Only an executed check can return ok. Skips carry a reason, errors a compact diagnostic. */
export async function checkSyntaxDetailed(targetPath, text, signal, { bins = {}, timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof targetPath !== 'string' || !targetPath) return skipped(null, 'invalid-path');
  const ext = extname(targetPath).toLowerCase();
  const checker = CHECKERS[ext];
  if (!checker) return skipped(null, 'unsupported-extension');
  if (signal?.aborted) return skipped(checker, 'aborted');
  let src = text;
  if (typeof src !== 'string') {
    const st = await stat(targetPath).catch(() => null);
    if (!st?.isFile()) return skipped(checker, 'unreadable');
    if (st.size > MAX_BYTES) return skipped(checker, 'too-large');
    src = await readFile(targetPath, 'utf8').catch(() => null);
    if (src === null) return skipped(checker, 'unreadable');
    if (signal?.aborted) return skipped(checker, 'aborted');
  }
  if (Buffer.byteLength(src, 'utf8') > MAX_BYTES) return skipped(checker, 'too-large');
  if (checker === 'json') {
    try { JSON.parse(src); return ok(checker); } catch (err) { return failed(checker, formatJsonError(err, src)); }
  }
  if (checker === 'typescript') {
    if (typeof nodeModule.stripTypeScriptTypes !== 'function') return skipped(checker, 'checker-unavailable');
    try {
      nodeModule.stripTypeScriptTypes(src, { mode: 'transform', sourceUrl: basename(targetPath) });
      return ok(checker);
    } catch (err) {
      return failed(checker, formatNodeError(String(err?.stack ?? '')) ?? compact(err?.message ?? 'Invalid TypeScript syntax'));
    }
  }
  if (!(await acquireSlot(signal))) return skipped(checker, 'aborted');
  try {
    const python = checker === 'python3' && !bins.python3 ? await findPython() : null;
    if (checker === 'python3' && !bins.python3 && !python) return skipped(checker, 'checker-unavailable');
    const bin = bins[checker] ?? python?.bin ?? (checker === 'node' ? process.execPath : checker);
    if (checker === 'bash' && windows && !bins.bash) {
      const probe = await execCheck(bin, ['--version'], { signal, timeoutMs });
      if (!probe.ok) return skipped(checker, probe.reason ?? 'checker-unavailable');
    }
    const args = checker === 'python3' ? [...(python?.args ?? []), '-c', PY_CHECKS[ext], targetPath]
      : [checker === 'bash' ? '-n' : '--check', targetPath];
    let res = await execCheck(bin, args, { signal, timeoutMs });
    if (ext === '.js' && res.stderr && NODE_ESM_ERR.test(res.stderr)) {
      res = await execCheck(bin, ['--input-type=module', '--check'], { stdin: src, signal, timeoutMs });
    }
    if (res.reason) return skipped(checker, res.reason);
    if (res.ok) return ok(checker);
    if (checker === 'python3') {
      if (/^(?:ModuleNotFoundError|ImportError):/m.test(res.stderr)) return skipped(checker, 'checker-unavailable');
      return failed(checker, ext === '.py' ? formatPyError(res.stderr, src) : formatStructuredPyError(res.stderr));
    }
    return failed(checker, checker === 'bash' ? formatShellError(res.stderr, targetPath) : formatNodeError(res.stderr));
  } finally { releaseSlot(); }
}

export async function checkSyntax(targetPath, text, signal, opts = {}) {
  return (await checkSyntaxDetailed(targetPath, text, signal, opts)).diagnostic ?? null;
}

async function cleanupEmptyDirs(dir, stopAt) {
  if (!stopAt) return;
  let cur = dir;
  while (cur) {
    try { await rmdir(cur); } catch { break; }
    if (cur === stopAt) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

/** Check candidate text in a same-directory temp file before replacement. */
export async function precheckSyntaxDetailed(targetPath, text, signal, opts) {
  if (typeof targetPath !== 'string' || !targetPath) return skipped(null, 'invalid-path');
  const ext = extname(targetPath).toLowerCase();
  const checker = CHECKERS[ext];
  if (!checker) return skipped(null, 'unsupported-extension');
  if (typeof text !== 'string') return skipped(checker, 'invalid-text');
  if (signal?.aborted) return skipped(checker, 'aborted');
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) return skipped(checker, 'too-large');
  const dir = dirname(targetPath);
  const firstCreated = await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.wse-check-${randomUUID().slice(0, 8)}${ext}`);
  let cleanDirs = true;
  try {
    const h = await open(tempPath, 'wx', privateMode);
    try { await h.writeFile(text, 'utf8'); } finally { await h.close(); }
    const result = await checkSyntaxDetailed(tempPath, text, signal, opts);
    if (result.status === 'error') {
      const diagnostic = result.diagnostic.replaceAll(tempPath, targetPath).replaceAll(basename(tempPath), basename(targetPath));
      return { ...result, diagnostic };
    }
    cleanDirs = result.status !== 'ok';
    return result;
  } finally {
    await unlink(tempPath).catch(() => {});
    if (cleanDirs && firstCreated) await cleanupEmptyDirs(dir, firstCreated);
  }
}

export async function precheckSyntax(targetPath, text, signal, opts = {}) {
  return (await precheckSyntaxDetailed(targetPath, text, signal, opts)).diagnostic ?? null;
}
