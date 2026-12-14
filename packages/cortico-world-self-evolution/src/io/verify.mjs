import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import { basename, extname } from 'node:path';

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 3000;
const MAX_ERR_CHARS = 180;
const MAX_CONCURRENCY = 4;
const PY_CHECK = 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read(), sys.argv[1])';
const PY_XML_CHECK = 'import sys, xml.etree.ElementTree as ET; ET.parse(sys.argv[1])';
const PY_TOML_CHECK = 'import sys, tomllib; tomllib.load(open(sys.argv[1], "rb"))';
const PY_YAML_CHECK = 'import sys\ntry:\n import yaml\nexcept ImportError:\n sys.exit(0)\nwith open(sys.argv[1], encoding="utf-8") as f:\n list(yaml.safe_load_all(f))';
const NODE_ESM_ERR = /Cannot use import statement outside a module|Unexpected token 'export'|await is only valid in async functions|Failed to load the ES module:/;
const TS_EXTS = new Set(['.ts', '.mts', '.cts']);
const SUPPORTED_EXTS = new Set(['.json', '.mjs', '.cjs', '.js', '.ts', '.mts', '.cts', '.py', '.sh', '.xml', '.toml', '.yaml', '.yml']);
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

function checkTypeScript(src, targetPath) {
  if (typeof nodeModule.stripTypeScriptTypes !== 'function') return null;
  try {
    nodeModule.stripTypeScriptTypes(src, { mode: 'transform', sourceUrl: basename(targetPath) });
    return null;
  } catch (err) {
    const stack = String(err?.stack ?? '');
    return formatNodeError(stack) ?? compact(err?.message ?? 'Invalid TypeScript syntax');
  }
}

function execCheck(cmd, args, { stdin, signal, timeoutMs = TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    let child;
    try {
      child = execFile(cmd, args, { timeout: timeoutMs, killSignal: 'SIGKILL', signal, maxBuffer: 256 * 1024, windowsHide: true },
        (err, _out, stderr) => {
          if (!err) return resolve({ ok: true, stderr: '' });
          if (err.code === 'ENOENT' || err.killed || err.signal || err.name === 'AbortError' || err.code === 'ABORT_ERR' || signal?.aborted) {
            return resolve({ skipped: true, stderr: '' });
          }
          resolve({ ok: false, stderr: String(stderr || err.message || '') });
        });
    } catch { return resolve({ skipped: true, stderr: '' }); }
    if (stdin !== undefined && child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(stdin); }
  });
}

/** Check syntax of a written file; returns a compact single-line diagnostic or null. */
export async function checkSyntax(targetPath, text, signal, { bins = {}, timeoutMs = TIMEOUT_MS } = {}) {
  if (typeof targetPath !== 'string' || !targetPath || signal?.aborted) return null;
  const ext = extname(targetPath).toLowerCase();
  if (!SUPPORTED_EXTS.has(ext)) return null;
  let src = text;
  if (typeof src !== 'string') {
    const st = await stat(targetPath).catch(() => null);
    if (!st?.isFile() || st.size > MAX_BYTES) return null;
    src = await readFile(targetPath, 'utf8').catch(() => null);
    if (typeof src !== 'string') return null;
  }
  if (Buffer.byteLength(src, 'utf8') > MAX_BYTES || signal?.aborted) return null;
  if (ext === '.json') {
    try { JSON.parse(src); return null; } catch (err) { return formatJsonError(err, src); }
  }
  if (TS_EXTS.has(ext)) {
    return checkTypeScript(src, targetPath);
  }
  if (!(await acquireSlot(signal))) return null;
  try {
    if (ext === '.py') {
      const res = await execCheck(bins.python3 ?? 'python3', ['-c', PY_CHECK, targetPath], { signal, timeoutMs });
      return res.skipped || res.ok ? null : formatPyError(res.stderr, src);
    }
    if (ext === '.xml' || ext === '.toml' || ext === '.yaml' || ext === '.yml') {
      const code = ext === '.xml' ? PY_XML_CHECK : (ext === '.toml' ? PY_TOML_CHECK : PY_YAML_CHECK);
      const res = await execCheck(bins.python3 ?? 'python3', ['-c', code, targetPath], { signal, timeoutMs });
      return res.skipped || res.ok ? null : formatStructuredPyError(res.stderr);
    }
    if (ext === '.sh') {
      const res = await execCheck(bins.bash ?? 'bash', ['-n', targetPath], { signal, timeoutMs });
      if (res.skipped || res.ok) return null;
      const m = res.stderr.match(/: line (\d+):\s*(.+)/);
      const fallback = res.stderr.replaceAll(`${targetPath}:`, '').replaceAll(targetPath, basename(targetPath));
      return compact(m ? `L${m[1]}:1 ${m[2]}` : fallback);
    }
    const nodeBin = bins.node ?? 'node';
    let res = await execCheck(nodeBin, ['--check', targetPath], { signal, timeoutMs });
    if (res.skipped) return null;
    if (ext === '.js' && !res.ok && NODE_ESM_ERR.test(res.stderr)) {
      res = await execCheck(nodeBin, ['--input-type=module', '--check'], { stdin: src, signal, timeoutMs });
    }
    return res.skipped || res.ok ? null : formatNodeError(res.stderr);
  } finally { releaseSlot(); }
}
