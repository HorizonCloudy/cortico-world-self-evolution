import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants as fsConstants, existsSync, mkdirSync, openSync, statSync, writeSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readLogTail, scanLogForRegex, validateUntilRegex, waitForLogMatch } from './jobs.mjs';
import { buildChildEnv, buildDiagnostic, DEFAULT_MAX_LOG_BYTES, killProcessTree } from './proc.mjs';
const LANG_ALIASES = Object.freeze({
  bash: 'bash', sh: 'bash', python: 'python', py: 'python', python3: 'python', node: 'node', js: 'node', nodejs: 'node',
});

const BASH_DRIVER = [
  'exec 2>&1',
  'while IFS=" " read -r -u 3 __wse_bytes __wse_sent; do',
  '  LC_ALL=C IFS= read -r -u 3 -N "$__wse_bytes" __wse_cmd',
  '  eval "$__wse_cmd"; __wse_rc=$?',
  '  printf "\\n%s:%d\\n" "$__wse_sent" "$__wse_rc"',
  '  unset __wse_bytes __wse_sent __wse_cmd __wse_rc',
  'done',
].join('\n');

const PY_DRIVER = `import json, os, sys, traceback
os.dup2(1, 2); os.set_inheritable(3, False)
_ctrl = os.fdopen(3, "r", encoding="utf-8", buffering=1)
_ns = {"__name__": "__main__", "__package__": None}
for _line in _ctrl:
    if not _line.strip(): continue
    _req = json.loads(_line); _sent = _req["sentinel"]; _rc = 0
    try: exec(compile(_req["code"], "<session>", "exec"), _ns)
    except SystemExit as _e:
        _c = _e.code
        if _c is None: _rc = 0
        elif isinstance(_c, int): _rc = _c
        else: sys.stderr.write(f"{_c}\\n"); _rc = 1
    except BaseException: traceback.print_exc(); _rc = 1
    for _s in (sys.stdout, sys.stderr):
        try: _s.flush()
        except Exception: pass
    os.write(1, f"\\n{_sent}:{_rc}\\n".encode("utf-8"))`;

const NODE_DRIVER = `const fs = require("node:fs"), net = require("node:net"), path = require("node:path"), rl = require("node:readline");
const { createRequire } = require("node:module"), vm = require("node:vm");
const mkReq = () => createRequire(path.join(process.cwd(), "__wse__.js"));
const req = Object.assign(id => mkReq()(id), { resolve: (id, o) => mkReq().resolve(id, o), cache: mkReq().cache });
const ctx = { console, process, Buffer, require: req, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, queueMicrotask, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal, fetch, Headers, Request, Response, structuredClone, performance, crypto, atob, btoa, Event, EventTarget };
ctx.global = ctx; vm.createContext(ctx);
let curRc = null;
const onErr = err => { console.error(err?.stack ?? String(err)); if (curRc !== null) curRc = 1; };
process.on("uncaughtException", onErr); process.on("unhandledRejection", onErr);
const flush = s => new Promise(r => (s.writable ? s.write("", r) : r()));
const ctrl = new net.Socket({ fd: 3, readable: true, writable: false }); ctrl.setEncoding("utf8");
(async () => {
  for await (const line of rl.createInterface({ input: ctrl, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    const { code, sentinel } = JSON.parse(line); curRc = 0;
    try { const r = vm.runInContext(code, ctx, { filename: "<session>" }); if (r && (typeof r === "object" || typeof r === "function") && typeof r.then === "function") await r; }
    catch (err) { console.error(err?.stack ?? String(err)); curRc = 1; }
    const rc = curRc || (Number.isInteger(process.exitCode) ? process.exitCode : 0);
    process.exitCode = undefined; curRc = null;
    await flush(process.stderr); await flush(process.stdout);
    fs.writeSync(1, \`\\n\${sentinel}:\${rc}\\n\`);
  }
})();`;

/** Parse `session` into `{ lang, name, key }` (`bash`, `python`, `node`, or `<lang>:<name>`). */
export function parseSessionSpec(raw) {
  if (typeof raw !== 'string') throw new TypeError('session must be a string');
  const trimmed = raw.trim();
  if (!trimmed || /[\0\s/\\]/.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new TypeError('session must be a valid non-empty name without spaces or slashes');
  }
  const colon = trimmed.indexOf(':');
  if (colon < 0) {
    const alias = LANG_ALIASES[trimmed.toLowerCase()];
    return alias ? { lang: alias, name: alias, key: alias } : { lang: 'bash', name: trimmed, key: `bash:${trimmed}` };
  }
  const rawLang = trimmed.slice(0, colon).toLowerCase(), lang = LANG_ALIASES[rawLang], name = trimmed.slice(colon + 1);
  if (!lang) throw new TypeError(`Unsupported session language "${rawLang}": expected bash, python, or node`);
  if (!name || name.includes(':') || name === '.' || name === '..') throw new TypeError(`Invalid session name: ${trimmed}`);
  return { lang, name, key: `${lang}:${name}` };
}

function resolveBinFromPath(name, pathEnv, fallback) {
  if (typeof pathEnv === 'string' && pathEnv) {
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue;
      const candidate = join(dir, name);
      try {
        if (statSync(candidate).isFile()) {
          accessSync(candidate, fsConstants.X_OK);
          return candidate;
        }
      } catch { /* keep searching */ }
    }
  }
  return existsSync(fallback) ? fallback : name;
}

function buildSpawnSpec(lang, loginShell, pathEnv) {
  if (lang === 'bash') {
    const bin = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
    return { bin, args: [...(loginShell && bin.endsWith('bash') ? ['-l'] : []), '-c', BASH_DRIVER] };
  }
  if (lang === 'python') return { bin: resolveBinFromPath('python3', pathEnv, '/usr/bin/python3'), args: ['-u', '-c', PY_DRIVER] };
  return { bin: '/bin/sh', args: ['-c', 'exec 2>&1; exec "$0" "$@"', process.execPath, '-e', NODE_DRIVER] };
}
/** Persistent stateful REPL/Shell session manager (`bash`, `python`, `node`) using a single-nonce sentinel protocol. */
export class SessionManager {
  sessions = new Map();
  jobs = new Map();
  scanStates = new Map();
  seq = 0;
  closed = false;

  constructor({ stateDir, onEvent } = {}) {
    if (typeof stateDir !== 'string' || !stateDir.trim()) throw new TypeError('stateDir is required');
    this.stateDir = stateDir;
    this.logsDir = join(stateDir, 'logs');
    this.onEvent = onEvent;
  }

  #getOrCreateSession(spec) {
    const cur = this.sessions.get(spec.key);
    if (cur && !cur.cancelled && (cur.alive || cur.busyCount > 0)) return cur;
    const sess = {
      key: spec.key, lang: spec.lang, child: null, pid: 0, alive: false, cancelled: false, busyCount: 0,
      commands: 0, activeCmd: null, lastCmd: null, tail: Promise.resolve(), pendingBuf: null,
      exited: Promise.resolve(), logPath: '', initialCwd: '', startedAt: Date.now(),
    };
    this.sessions.set(spec.key, sess);
    return sess;
  }

  #resolveTarget(id) {
    if (typeof id !== 'string' || !id.trim()) return null;
    const key = id.trim(), job = this.jobs.get(key);
    if (job) {
      const s = this.sessions.get(job.sessionKey);
      return { kind: 'job', cmd: job, sess: s?.key === job.sessionKey ? s : null };
    }
    let sess = this.sessions.get(key);
    if (!sess) { try { sess = this.sessions.get(parseSessionSpec(key).key); } catch { /* ignore */ } }
    return sess ? { kind: 'session', cmd: sess.activeCmd ?? sess.lastCmd, sess } : null;
  }

  #viewJob(cmd) {
    const base = { id: cmd.id, session: cmd.sessionKey, newSession: Boolean(cmd.newSession), logPath: cmd.logPath, startedAt: cmd.startedAt };
    if (cmd.status === 'done' || cmd.status === 'cancelled') {
      return { ...base, status: cmd.status, code: cmd.code, signal: cmd.signal, durationMs: cmd.durationMs ?? 0, logLimitExceeded: cmd.logLimitExceeded, ...(cmd.reason ? { reason: cmd.reason } : {}), ...(cmd.diagnostic ? { diagnostic: cmd.diagnostic } : {}) };
    }
    return { ...base, status: 'running', pid: cmd.pid || (this.sessions.get(cmd.sessionKey)?.pid ?? 0), elapsedMs: Math.max(0, Date.now() - cmd.startedAt) };
  }

  async #ensureStarted(sess, { cwd, env, loginShell }) {
    if (sess.alive) return;
    if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw new Error(`WORKSPACE_CWD_NOT_FOUND: ${cwd}`);
    const spawnEnv = buildChildEnv(process.env, env, this.stateDir);
    const { bin, args } = buildSpawnSpec(sess.lang, loginShell, spawnEnv.PATH);
    const child = spawn(bin, args, { cwd, env: spawnEnv, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: true, windowsHide: true });
    if (!child.pid) await new Promise((_, reject) => child.once('error', reject));
    child.stdin.on('error', () => {});
    child.stdio[3].on('error', () => {});
    Object.assign(sess, { child, pid: child.pid, alive: true, pendingBuf: null, initialCwd: cwd });
    const closedP = new Promise(r => child.once('close', r));
    child.stdout.on('data', chunk => this.#onData(sess, chunk));
    child.stderr.on('data', chunk => this.#onData(sess, chunk));
    let exitedOnce = false;
    sess.exited = new Promise(resolve => {
      const finishExit = async (code, sig) => {
        if (exitedOnce) return; exitedOnce = true;
        await Promise.race([closedP, sleep(50, undefined, { ref: false }).catch(() => {})]);
        sess.alive = false;
        if (sess.busyCount === 0 && this.sessions.get(sess.key) === sess) this.sessions.delete(sess.key);
        for (const s of [child.stdin, child.stdout, child.stderr, child.stdio[3]]) s?.destroy();
        const active = sess.activeCmd;
        if (active?.status === 'running') {
          if (sess.pendingBuf?.length) { this.#appendLog(sess, active, sess.pendingBuf); sess.pendingBuf = null; }
          const stop = active.stopReason, status = active.status === 'cancelled' || stop === 'aborted' ? 'cancelled' : 'done';
          this.#finalizeCmd(sess, active, { status, code: stop ? null : (code ?? null), signal: stop ? 'SIGKILL' : (sig ?? null), reason: stop ?? (status === 'cancelled' ? 'aborted' : null) });
        }
        resolve();
      };
      child.once('exit', (c, s) => finishExit(c, s));
      child.once('error', () => finishExit(127, null));
    });
  }

  #appendLog(sess, cmd, buf) {
    if (!buf.length || cmd.logFd < 0 || cmd.stopReason) return;
    const remain = cmd.maxLogBytes - cmd.logBytes;
    if (remain <= 0) { this.#abortRunning(sess, cmd, 'log_limit_exceeded'); return; }
    const slice = buf.length > remain ? buf.subarray(0, remain) : buf;
    writeSync(cmd.logFd, slice);
    cmd.logBytes += slice.length;
    if (buf.length > remain) this.#abortRunning(sess, cmd, 'log_limit_exceeded');
  }

  #onData(sess, chunk) {
    const cmd = sess.activeCmd;
    if (!cmd || cmd.status !== 'running' || cmd.stopReason) return;
    const data = sess.pendingBuf ? Buffer.concat([sess.pendingBuf, chunk]) : chunk;
    sess.pendingBuf = null;
    const needle = cmd.sentinelNeedle, idx = data.indexOf(needle);
    if (idx >= 0) {
      const nl = data.indexOf(0x0a, idx + needle.length);
      this.#appendLog(sess, cmd, data.subarray(0, idx));
      if (nl < 0) { sess.pendingBuf = data.subarray(idx); return; }
      const rawCode = data.subarray(idx + needle.length, nl).toString('utf8').replace(/\r$/, '').trim();
      const code = /^-?\d+$/.test(rawCode) ? Number(rawCode) : 1;
      if (!cmd.stopReason && cmd.status === 'running') this.#finalizeCmd(sess, cmd, { status: 'done', code, signal: null });
      return;
    }
    let holdAt = -1;
    for (let p = data.indexOf(0x0a, Math.max(0, data.length - needle.length + 1)); p >= 0; p = data.indexOf(0x0a, p + 1)) {
      if (data.subarray(p).equals(needle.subarray(0, data.length - p))) { holdAt = p; break; }
    }
    if (holdAt >= 0) { this.#appendLog(sess, cmd, data.subarray(0, holdAt)); sess.pendingBuf = data.subarray(holdAt); }
    else this.#appendLog(sess, cmd, data);
  }

  #abortRunning(sess, cmd, reason) {
    if (cmd.stopReason) return;
    cmd.stopReason = reason;
    if (reason === 'log_limit_exceeded') cmd.logLimitExceeded = true;
    if (this.sessions.get(sess.key) === sess) this.sessions.delete(sess.key);
    sess.cancelled = true;
    killProcessTree(sess.pid).catch(() => {});
  }

  #finalizeCmd(sess, cmd, { status, code = null, signal = null, reason = null, diagnostic = null } = {}) {
    if (cmd.status === 'done' || cmd.status === 'cancelled') return;
    clearTimeout(cmd.timeoutTimer);
    if (cmd.logFd >= 0) { try { closeSync(cmd.logFd); } catch { /* ignore */ } cmd.logFd = -1; }
    if (sess?.activeCmd === cmd) { sess.activeCmd = null; sess.pendingBuf = null; }
    Object.assign(cmd, { status, code, signal, reason, endedAt: Date.now(), logLimitExceeded: Boolean(cmd.logLimitExceeded || reason === 'log_limit_exceeded') });
    cmd.durationMs = cmd.perfStart ? Math.max(0, Math.round(performance.now() - cmd.perfStart)) : 0;
    try { cmd.logBytes = statSync(cmd.logPath).size; } catch { /* keep */ }
    const builtDiag = buildDiagnostic(reason, cmd.logBytes, cmd.maxLogBytes, cmd.timeoutMs);
    const notes = [cmd.preNote, diagnostic ?? builtDiag].filter(Boolean);
    cmd.diagnostic = notes.length ? notes.join('; ') : null;
    const hadWaiters = cmd.waiters.size > 0;
    for (const wake of cmd.waiters) wake();
    cmd.resolveDone();
    if (!hadWaiters && cmd.backgrounded && status !== 'cancelled' && this.onEvent) {
      Promise.resolve(this.onEvent({
        id: cmd.id, status, code, signal, reason, durationMs: cmd.durationMs,
        logPath: cmd.logPath, logBytes: cmd.logBytes, endedAt: cmd.endedAt, session: cmd.sessionKey,
      })).catch(() => {});
    }
  }

  async #closeSession(sess, reason = 'aborted') {
    sess.cancelled = true;
    if (this.sessions.get(sess.key) === sess) this.sessions.delete(sess.key);
    if (sess.activeCmd?.status === 'running' && !sess.activeCmd.stopReason) sess.activeCmd.stopReason = reason;
    if (sess.child && sess.alive) {
      try { sess.child.stdio[3]?.end(); } catch { /* ignore */ }
      try { sess.child.stdin?.end(); } catch { /* ignore */ }
      await Promise.race([sess.exited, sleep(25, undefined, { ref: false }).catch(() => {})]);
      if (sess.alive) await killProcessTree(sess.pid).catch(() => {});
      await Promise.race([sess.exited, sleep(150, undefined, { ref: false }).catch(() => {})]);
    }
  }

  /** Run script in a persistent named session, queuing concurrently and backgrounding after waitSec. */
  async run({ session, script, stdin, cwd, explicitCwd, env, waitSec = 60, timeoutMs, maxLogBytes = DEFAULT_MAX_LOG_BYTES, loginShell = true, signal } = {}) {
    if (this.closed) throw new Error('WORKSPACE_SESSIONS_CLOSED');
    if (typeof script !== 'string' || !script || script.includes('\0')) throw new TypeError('script must be a non-empty string');
    if (stdin !== undefined) {
      throw new TypeError('session does not support stdin (persistent sessions never send EOF); embed data in script via a quoted heredoc (e.g. <<\'EOF\') or use workspace_job(action="input")');
    }
    if (!Number.isFinite(waitSec) || waitSec < 0) throw new TypeError('waitSec must be >= 0');
    signal?.throwIfAborted();

    const hasExplicitCwd = explicitCwd ?? (cwd !== undefined);
    const resolvedCwd = cwd ?? process.cwd();
    const spec = parseSessionSpec(session), sess = this.#getOrCreateSession(spec);
    const id = `s${++this.seq}-${randomUUID().slice(0, 6)}`, sentinel = `__WSE_SENTINEL_${randomUUID().replace(/-/g, '')}__`;
    const logPath = join(this.logsDir, `${id}.log`);
    mkdirSync(this.logsDir, { recursive: true });
    closeSync(openSync(logPath, 'w', 0o600));

    let resolveDone, resolveReady, rejectReady;
    const done = new Promise(r => { resolveDone = r; });
    const ready = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
    const cmd = {
      id, sessionKey: spec.key, lang: spec.lang, pid: sess.pid, sentinel, sentinelNeedle: Buffer.from(`\n${sentinel}:`),
      logPath, logFd: -1, logBytes: 0, maxLogBytes, timeoutMs, startedAt: Date.now(), perfStart: 0, endedAt: null,
      durationMs: 0, status: 'queued', code: null, signal: null, reason: null, diagnostic: null, preNote: null,
      newSession: false, logLimitExceeded: false,
      backgrounded: false, waiters: new Set(), done, resolveDone, timeoutTimer: null, stopReason: null,
    };
    this.jobs.set(id, cmd); this.scanStates.set(id, {}); sess.busyCount++;
    const immediateStart = !sess.alive && sess.busyCount === 1;

    sess.tail = sess.tail.then(async () => {
      const startedFresh = !sess.alive;
      try {
        if (cmd.status === 'cancelled' || sess.cancelled || this.closed) {
          this.#finalizeCmd(sess, cmd, { status: 'cancelled', reason: 'aborted' }); resolveReady(); return;
        }
        if (startedFresh) await this.#ensureStarted(sess, { cwd: resolvedCwd, env, loginShell });
      } catch (err) {
        if (!cmd.backgrounded) { this.jobs.delete(id); this.scanStates.delete(id); }
        this.#finalizeCmd(sess, cmd, { status: 'done', code: 127, diagnostic: err?.message ?? String(err) });
        if (immediateStart) rejectReady(err);
        return;
      }
      sess.commands++;
      cmd.newSession = startedFresh;
      if (!cmd.newSession && hasExplicitCwd && sess.initialCwd && resolvedCwd !== sess.initialCwd) {
        cmd.preNote = `Session "${spec.key}" already running in cwd=${sess.initialCwd}; passed cwd=${resolvedCwd} was ignored`;
      }
      Object.assign(cmd, { pid: sess.pid, logFd: openSync(logPath, 'w', 0o600), status: 'running', startedAt: Date.now(), perfStart: performance.now() });
      Object.assign(sess, { activeCmd: cmd, lastCmd: cmd, logPath });
      if (timeoutMs > 0) (cmd.timeoutTimer = setTimeout(() => this.#abortRunning(sess, cmd, 'timeout'), timeoutMs)).unref();
      sess.child.stdio[3].write(sess.lang === 'bash' ? `${Buffer.byteLength(script, 'utf8')} ${sentinel}\n${script}` : `${JSON.stringify({ code: script, sentinel })}\n`);
      resolveReady();
      await cmd.done;
    }).catch(() => {}).finally(() => {
      if (--sess.busyCount === 0 && !sess.alive && this.sessions.get(sess.key) === sess) this.sessions.delete(sess.key);
    });

    if (immediateStart) await ready; else resolveReady();
    let settled = false;
    const tracked = cmd.done.then(() => { settled = true; });
    const waitMs = Math.min(waitSec, 600) * 1000;
    if (waitMs > 0 && !settled) {
      const ac = new AbortController(), onAbort = () => ac.abort(signal.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
      await Promise.race([tracked, sleep(waitMs, undefined, { signal: ac.signal }).catch(() => {})]);
      signal?.removeEventListener('abort', onAbort); ac.abort();
    }
    if (signal?.aborted && !settled) {
      this.#abortRunning(sess, cmd, 'aborted'); await tracked.catch(() => {});
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    if (settled) {
      this.jobs.delete(id); this.scanStates.delete(id);
      return {
        status: 'done', id, session: spec.key, newSession: Boolean(cmd.newSession), lang: spec.lang, code: cmd.code, signal: cmd.signal, durationMs: cmd.durationMs,
        logPath: cmd.logPath, logBytes: cmd.logBytes, logLimitExceeded: cmd.logLimitExceeded,
        ...(cmd.reason ? { reason: cmd.reason } : {}), ...(cmd.diagnostic ? { diagnostic: cmd.diagnostic } : {}),
      };
    }
    cmd.backgrounded = true;
    return this.#viewJob(cmd);
  }

  /** Write stdin text to a running session or session job, then wait up to waitSec / until. */
  async input(id, text, { waitSec = 0.05, until, signal } = {}) {
    if (typeof text !== 'string' || text.includes('\0')) throw new TypeError('input must be a string without NUL');
    const t = this.#resolveTarget(id);
    if (!t) throw new Error(`WORKSPACE_JOB_NOT_FOUND: ${id}`);
    const sess = t.sess, cmd = t.kind === 'session' ? sess?.activeCmd : t.cmd;
    if (!sess?.alive || cmd?.status !== 'running' || !sess.child?.stdin?.writable) {
      throw new Error(`WORKSPACE_SESSION_NOT_RUNNING: ${id} is not actively running`);
    }
    await new Promise((resolve, reject) => sess.child.stdin.write(text.endsWith('\n') ? text : `${text}\n`, err => (err ? reject(err) : resolve())));
    return this.wait(cmd.id, { waitSec, until, signal });
  }

  /** Wait up to 600s for a session command to finish or match `until` regex. */
  async wait(id, { waitSec = 120, until, signal } = {}) {
    if (!Number.isFinite(waitSec) || waitSec < 0 || waitSec > 600) throw new RangeError('waitSec must be between 0 and 600');
    const t = this.#resolveTarget(id);
    if (!t?.cmd) throw new Error(`WORKSPACE_JOB_NOT_FOUND: ${id}`);
    const cmd = t.cmd, untilRe = until !== undefined ? validateUntilRegex(until) : null;
    signal?.throwIfAborted();
    const scanState = this.scanStates.get(cmd.id) ?? (this.scanStates.set(cmd.id, {}), this.scanStates.get(cmd.id));
    if (untilRe) {
      const hit = await scanLogForRegex(cmd.logPath, scanState, untilRe);
      if (hit !== null) return { ...this.#viewJob(cmd), matched: true, matchedLine: hit };
    }
    if (cmd.status === 'done' || cmd.status === 'cancelled' || waitSec === 0) {
      return { ...this.#viewJob(cmd), ...(untilRe ? { matched: false } : {}) };
    }
    const matchedLine = await waitForLogMatch({
      logPath: cmd.logPath, scanState, untilRe, waitSec, waiters: cmd.waiters,
      isSettled: () => cmd.status === 'done' || cmd.status === 'cancelled', signal,
    });
    return { ...this.#viewJob(cmd), ...(untilRe ? { matched: matchedLine !== null, ...(matchedLine !== null ? { matchedLine } : {}) } : {}) };
  }

  /** Tail last N lines of a session or session command log. */
  async tail(id, lines = 50, maxBytes = 16 * 1024) {
    const t = this.#resolveTarget(id);
    if (!t?.cmd) throw new Error(`WORKSPACE_JOB_NOT_FOUND: ${id}`);
    return { ...this.#viewJob(t.cmd), ...(await readLogTail(t.cmd.logPath, lines, maxBytes)) };
  }

  /** Cancel and close a running session or session command. */
  async cancel(id) {
    const t = this.#resolveTarget(id);
    if (!t) throw new Error(`WORKSPACE_JOB_NOT_FOUND: ${id}`);
    if (t.kind === 'session') {
      const dur = Math.max(0, Date.now() - t.sess.startedAt);
      await this.#closeSession(t.sess, 'aborted');
      return { status: 'cancelled', id: t.sess.key, session: t.sess.key, code: null, signal: 'SIGKILL', durationMs: dur, logPath: t.cmd?.logPath ?? '', reason: 'aborted' };
    }
    const { cmd, sess } = t;
    if (cmd.status === 'done' || cmd.status === 'cancelled') return this.#viewJob(cmd);
    if (cmd.status === 'queued') { this.#finalizeCmd(sess, cmd, { status: 'cancelled', reason: 'aborted' }); return this.#viewJob(cmd); }
    if (sess?.activeCmd === cmd) await this.#closeSession(sess, 'aborted');
    else this.#finalizeCmd(sess, cmd, { status: 'cancelled', reason: 'aborted' });
    return this.#viewJob(cmd);
  }

  hasTarget(id) { return Boolean(this.#resolveTarget(id)); }
  listJobs() {
    return [...this.jobs.values()].filter(c => c.backgrounded || c.status === 'running' || c.status === 'queued')
      .sort((a, b) => b.startedAt - a.startedAt).map(c => this.#viewJob(c));
  }
  listSessions() {
    return [...this.sessions.values()].filter(s => s.alive || s.busyCount > 0)
      .map(s => ({ session: s.key, lang: s.lang, pid: s.pid, commands: s.commands, activeJobId: s.activeCmd?.id ?? null, logPath: s.logPath }));
  }

  /** Gracefully terminate and reap all persistent session child processes. */
  async dispose() {
    this.closed = true;
    const list = [...this.sessions.values()];
    for (const cmd of this.jobs.values()) {
      if (cmd.status === 'queued') this.#finalizeCmd(null, cmd, { status: 'cancelled', reason: 'aborted' });
    }
    await Promise.allSettled(list.map(s => this.#closeSession(s, 'aborted')));
    await Promise.allSettled(list.map(s => s.tail));
  }
}

/** Resolve explicit ctx.sessionManager or lazily attach one to ctx.jobManager so standalone tool tests auto-dispose. */
export function ensureSessionManager(ctx) {
  if (ctx?.sessionManager) return ctx.sessionManager;
  const jm = ctx?.jobManager;
  if (!jm) return null;
  if (!jm._sessions || jm._sessions.closed) {
    const sm = new SessionManager({ stateDir: jm.stateDir, onEvent: jm.onEvent });
    jm._sessions = sm; jm._onDispose = () => sm.dispose();
  }
  return jm._sessions;
}
