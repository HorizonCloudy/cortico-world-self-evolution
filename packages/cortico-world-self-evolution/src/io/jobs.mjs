import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, watch } from 'node:fs';
import { mkdir, open, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { trimHeadTailBytes } from '../algos/budget.mjs';
import { atomicReplace } from './fsx.mjs';
import { retryDelay } from './platform.mjs';
import {
  cleanupSystemdService, cleanupSystemdServiceSync,
  inspectSystemdService, inspectSystemdServiceSync,
  killProcessTree, killProcessTreeSync, runProcess,
} from './proc.mjs';

const MAX_WAIT_SEC = 600;
const MAX_LINE_SCAN_CHARS = 4096;
const POLL_MS = 150;
const EXT_POLL_MS = 50;
const UTF8_LOSSY = new TextDecoder('utf-8', { fatal: false });

function readQuantifier(pattern, idx) {
  const ch = pattern[idx];
  if (ch === '+' || ch === '*') {
    return { repeating: true, end: pattern[idx + 1] === '?' ? idx + 2 : idx + 1 };
  }
  if (ch === '?') {
    return { repeating: false, end: pattern[idx + 1] === '?' ? idx + 2 : idx + 1 };
  }
  if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(idx));
    if (m) {
      const max = m[2] === undefined ? Number(m[1]) : (m[2] === '' ? Infinity : Number(m[2]));
      const after = idx + m[0].length;
      return { repeating: max > 1, end: pattern[after] === '?' ? after + 1 : after };
    }
  }
  return null;
}

function branchStartToken(branch) {
  let i = 0;
  while (i < branch.length && (branch[i] === '^' || branch[i] === '$')) i++;
  if (i >= branch.length) return { kind: 'wild' };
  const ch = branch[i];
  if (ch === '.' || ch === '[' || ch === '(') return { kind: 'wild' };
  let tokenLen = 1;
  let char = ch;
  if (ch === '\\') {
    if (i + 1 >= branch.length) return { kind: 'wild' };
    const esc = branch[i + 1];
    if ('dDwWsSpPk0123456789u'.includes(esc)) return { kind: 'wild' };
    if (esc === 'b' || esc === 'B') return branchStartToken(branch.slice(i + 2));
    if (esc === 'x') {
      const hex = /^[0-9a-fA-F]{2}/.exec(branch.slice(i + 2));
      if (!hex) return { kind: 'wild' };
      tokenLen = 4;
      char = String.fromCharCode(parseInt(hex[0], 16));
    } else {
      tokenLen = 2;
      char = esc;
    }
  }
  const q = readQuantifier(branch, i + tokenLen);
  if (q && (branch[i + tokenLen] === '?' || branch[i + tokenLen] === '*' || branch.slice(i + tokenLen).startsWith('{0,'))) {
    return { kind: 'wild' };
  }
  return { kind: 'char', char };
}

function hasOverlappingBranches(branches) {
  if (branches.length < 2) return false;
  const seen = new Set();
  for (const b of branches) {
    const tok = branchStartToken(b);
    if (tok.kind === 'wild' || seen.has(tok.char)) return true;
    seen.add(tok.char);
  }
  return false;
}

function isUnsafeRegex(pattern) {
  const stack = [{ hasQuantifier: false, hasOverlap: false, branches: [], currentBranch: '' }];
  const top = () => stack[stack.length - 1];
  const pushAtom = s => { top().currentBranch += s; };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      pushAtom(pattern.slice(i, Math.min(pattern.length, i + 2)));
      i++;
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      if (j < pattern.length && pattern[j] === '^') j++;
      if (j < pattern.length && pattern[j] === ']') j++;
      while (j < pattern.length && pattern[j] !== ']') {
        if (pattern[j] === '\\') j++;
        j++;
      }
      if (j >= pattern.length) return false;
      pushAtom(pattern.slice(i, j + 1));
      i = j;
      continue;
    }
    if (ch === '(') {
      let bodyStart = i + 1;
      if (pattern[bodyStart] === '?') {
        const mod = /^\?[ims-]+:/.exec(pattern.slice(bodyStart));
        if (mod) bodyStart += mod[0].length;
        else if (pattern.startsWith('?:', bodyStart) || pattern.startsWith('?=', bodyStart) || pattern.startsWith('?!', bodyStart)) bodyStart += 2;
        else if (pattern.startsWith('?<=', bodyStart) || pattern.startsWith('?<!', bodyStart)) bodyStart += 3;
        else if (pattern[bodyStart + 1] === '<') {
          const gt = pattern.indexOf('>', bodyStart + 2);
          if (gt > bodyStart + 2) bodyStart = gt + 1;
        }
      }
      pushAtom('(');
      stack.push({ hasQuantifier: false, hasOverlap: false, branches: [], currentBranch: '' });
      i = bodyStart - 1;
      continue;
    }
    if (ch === '|') {
      const cur = top();
      cur.branches.push(cur.currentBranch);
      cur.currentBranch = '';
      continue;
    }
    if (ch === ')') {
      if (stack.length === 1) return false;
      const frame = stack.pop();
      frame.branches.push(frame.currentBranch);
      const q = readQuantifier(pattern, i + 1);
      const selfOverlap = frame.hasOverlap || hasOverlappingBranches(frame.branches);
      if (q?.repeating) {
        if (frame.hasQuantifier || selfOverlap) return true;
        top().hasQuantifier = true;
      } else {
        if (frame.hasQuantifier) top().hasQuantifier = true;
        if (selfOverlap) top().hasOverlap = true;
      }
      if (q) {
        pushAtom(pattern.slice(i, q.end));
        i = q.end - 1;
      }
      continue;
    }
    const q = readQuantifier(pattern, i);
    if (q) {
      if (q.repeating) top().hasQuantifier = true;
      pushAtom(pattern.slice(i, q.end));
      i = q.end - 1;
      continue;
    }
    pushAtom(ch);
  }
  return false;
}

/** Validate and compile `until` regex with length (<=256) and nested/overlapping ReDoS guards. */
export function validateUntilRegex(until) {
  if (typeof until !== 'string' || !until.length || until.length > 256 || isUnsafeRegex(until)) {
    throw new Error('WORKSPACE_JOB_INVALID_UNTIL: until must be a safe non-empty regex <= 256 chars');
  }
  try { return new RegExp(until); }
  catch (err) { throw new Error(`WORKSPACE_JOB_INVALID_UNTIL: ${err.message}`, { cause: err }); }
}

/** Scan newly appended lines of logPath for `until` regex without re-reading earlier bytes. */
export async function scanLogForRegex(logPath, state, re) {
  const st = await stat(logPath).catch(() => null);
  if (!st || st.size === 0) return null;
  const initialTail = state.offset === undefined;
  if (initialTail) state.offset = Math.max(0, st.size - 64 * 1024);
  if (st.size <= state.offset) return null;

  const h = await open(logPath, 'r');
  let buf;
  try {
    const len = st.size - state.offset;
    buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await h.read(buf, 0, len, state.offset);
    buf = buf.subarray(0, bytesRead);
  } finally { await h.close(); }

  let bytePos = 0;
  // On >64KB initial seek, skip up to 3 orphan UTF-8 continuation bytes so the first line isn't garbled.
  if (initialTail && state.offset > 0) {
    while (bytePos < buf.length && bytePos < 3 && (buf[bytePos] & 0xc0) === 0x80) bytePos++;
  }

  const decodeLine = (start, end) => {
    const lineEnd = (end > start && buf[end - 1] === 0x0d) ? end - 1 : end;
    const cappedEnd = Math.min(lineEnd, start + MAX_LINE_SCAN_CHARS * 4);
    const decoded = UTF8_LOSSY.decode(buf.subarray(start, cappedEnd));
    return decoded.length > MAX_LINE_SCAN_CHARS ? decoded.slice(0, MAX_LINE_SCAN_CHARS) : decoded;
  };

  while (bytePos < buf.length) {
    const nl = buf.indexOf(0x0a, bytePos);
    if (nl < 0) {
      const line = decodeLine(bytePos, buf.length);
      if (line && re.test(line)) { state.offset += buf.length; return line; }
      break;
    }
    const line = decodeLine(bytePos, nl);
    bytePos = nl + 1;
    if (re.test(line)) { state.offset += bytePos; return line; }
  }
  state.offset += bytePos;
  return null;
}

function probePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'dead';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    return err?.code === 'EPERM' ? 'eperm' : 'dead';
  }
}

const isPidAlive = pid => probePid(pid) !== 'dead';

function statLogBytesSync(logPath, fallback = 0) {
  if (!logPath) return fallback;
  try { return statSync(logPath).size; } catch { return fallback; }
}

function unlinkQuietSync(filePath) {
  if (!filePath) return;
  try { unlinkSync(filePath); } catch { /* ignore */ }
}

function persistRecordSync(filePath, rec) {
  const temp = join(dirname(filePath), `.wse-${randomUUID().slice(0, 8)}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(rec, null, 2), { mode: 0o644 });
    for (let attempt = 0; ; attempt++) {
      try { renameSync(temp, filePath); break; }
      catch (error) {
        const delay = retryDelay(error, attempt);
        if (!delay) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
      }
    }
  } catch (err) {
    try { unlinkSync(temp); } catch { /* ignore */ }
    throw err;
  }
}

function buildFinalRecord(prev, { status, reason, code, signal, endedAt = Date.now(), durationMs, logBytes, logLimitExceeded } = {}) {
  return {
    ...prev,
    status,
    endedAt,
    code: code === undefined ? (prev.code ?? null) : code,
    signal: signal === undefined ? (prev.signal ?? null) : signal,
    durationMs: durationMs ?? (Number.isFinite(prev.startedAt) ? Math.max(0, endedAt - prev.startedAt) : 0),
    logBytes: logBytes ?? prev.logBytes ?? statLogBytesSync(prev.logPath, 0),
    logLimitExceeded: Boolean(logLimitExceeded ?? prev.logLimitExceeded),
    ...(reason ? { reason } : {}),
  };
}

function buildSystemdFinalRecord(rec, info, logBytes) {
  const logLimitExceeded = rec.maxLogBytes !== undefined && logBytes > rec.maxLogBytes;
  const reason = logLimitExceeded ? 'log_limit_exceeded' : info.reason;
  const hasMono = info.startTimestampMonotonic > 0 && info.exitTimestampMonotonic >= info.startTimestampMonotonic;
  const durationMs = hasMono ? Math.max(0, Math.round((info.exitTimestampMonotonic - info.startTimestampMonotonic) / 1000)) : undefined;
  const endedAt = durationMs !== undefined && Number.isFinite(rec.startedAt)
    ? Math.min(Date.now(), rec.startedAt + durationMs)
    : Date.now();
  return buildFinalRecord(rec, {
    status: 'done',
    reason,
    code: info.code,
    signal: info.signal,
    endedAt,
    durationMs,
    logBytes,
    logLimitExceeded,
  });
}

const isTimedOut = (rec, now = Date.now()) =>
  Number.isFinite(rec.timeoutMs) && rec.timeoutMs > 0 && Number.isFinite(rec.startedAt) && now - rec.startedAt >= rec.timeoutMs;

function timeoutPlan(rec, logBytes, killPid = rec.pid) {
  return {
    action: 'finalize',
    nextRec: buildFinalRecord(rec, {
      status: 'done', reason: 'timeout', code: null, signal: 'SIGKILL', logBytes,
    }),
    cleanupUnit: Boolean(rec.unit),
    killTree: true,
    killPid,
    unlinkStdin: Boolean(rec.stdinPath),
  };
}

function planReconcile(rec, info, logBytes) {
  if (rec.backend === 'systemd-service' && rec.unit && info) {
    if (info.state === 'running') {
      if (rec.maxLogBytes !== undefined && logBytes > rec.maxLogBytes) {
        return {
          action: 'finalize',
          nextRec: buildFinalRecord(rec, {
            status: 'done', reason: 'log_limit_exceeded', code: null, signal: 'SIGKILL', logBytes, logLimitExceeded: true,
          }),
          cleanupUnit: true,
          unlinkStdin: true,
        };
      }
      if (isTimedOut(rec)) return timeoutPlan(rec, logBytes, info.pid > 0 ? info.pid : rec.pid);
      if (info.pid > 0 && info.pid !== rec.pid) {
        return { action: 'update', nextRec: { ...rec, pid: info.pid } };
      }
      return { action: 'keep' };
    }
    if (info.state === 'exited') {
      return { action: 'finalize', nextRec: buildSystemdFinalRecord(rec, info, logBytes), cleanupUnit: true, unlinkStdin: true };
    }
    if (isPidAlive(rec.pid)) {
      return isTimedOut(rec) ? timeoutPlan(rec, logBytes, rec.pid) : { action: 'keep' };
    }
    return {
      action: 'finalize',
      nextRec: buildFinalRecord(rec, { status: 'done', reason: 'lost_after_restart', logBytes }),
      cleanupUnit: false,
      unlinkStdin: true,
    };
  }
  if (isPidAlive(rec.pid)) {
    return isTimedOut(rec) ? timeoutPlan(rec, logBytes, rec.pid) : { action: 'keep' };
  }
  return {
    action: 'finalize',
    nextRec: buildFinalRecord(rec, { status: 'done', reason: 'lost_after_restart', logBytes }),
    cleanupUnit: false,
    unlinkStdin: Boolean(rec.stdinPath),
  };
}

/** Wait up to waitSec for waiters/external completion or an `untilRe` match in logPath. */
export async function waitForLogMatch({ logPath, scanState, untilRe, waitSec, waiters, isSettled, onExtPoll, signal }) {
  let timer, poll, extPoll, watcher, wakeRef, rejectRef, scanPromise = null, reconcilePromise = null, matchedLine = null;
  const onAbort = () => rejectRef?.(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  const tryScan = () => {
    if (!untilRe || matchedLine !== null || scanPromise) return scanPromise;
    scanPromise = scanLogForRegex(logPath, scanState, untilRe)
      .then(hit => { if (hit !== null) { matchedLine = hit; wakeRef?.(); } })
      .finally(() => { scanPromise = null; });
    return scanPromise;
  };
  try {
    await new Promise((resolve, reject) => {
      wakeRef = resolve; rejectRef = reject;
      signal?.addEventListener('abort', onAbort, { once: true });
      // An explicit wait must stay alive even when the background child is unreferenced.
      timer = setTimeout(resolve, waitSec * 1000);
      if (untilRe) {
        try { (watcher = watch(logPath, { persistent: false }, () => { tryScan(); })).on('error', () => {}); } catch { /* poll handles it */ }
        (poll = setInterval(() => { tryScan(); }, POLL_MS)).unref();
      }
      if (waiters) {
        waiters.add(resolve);
        if (isSettled()) resolve();
      } else if (onExtPoll) {
        (extPoll = setInterval(() => {
          if (reconcilePromise) return;
          reconcilePromise = Promise.resolve(onExtPoll(resolve)).catch(() => {}).finally(() => { reconcilePromise = null; });
        }, EXT_POLL_MS)).unref();
      }
    });
    if (reconcilePromise) await reconcilePromise;
    if (untilRe && matchedLine === null) {
      await scanPromise;
      if (matchedLine === null) await tryScan();
    }
  } finally {
    clearTimeout(timer); clearInterval(poll); clearInterval(extPoll); watcher?.close();
    signal?.removeEventListener('abort', onAbort);
    waiters?.delete(wakeRef);
  }
  return matchedLine;
}

/** Read the last N lines of a log file bounded by maxBytes. */
export async function readLogTail(logPath, lines = 50, maxBytes = 16 * 1024) {
  const st = await stat(logPath).catch(() => null);
  if (!st || st.size === 0) return { output: '', totalBytes: 0 };
  const cap = Math.min(st.size, Math.max(64 * 1024, lines * 512));
  const h = await open(logPath, 'r');
  let text;
  try {
    const buf = Buffer.allocUnsafe(cap);
    text = UTF8_LOSSY.decode(buf.subarray(0, (await h.read(buf, 0, cap, st.size - cap)).bytesRead));
  } finally { await h.close(); }
  let arr = text.split(/\r?\n/);
  if (st.size > cap && arr.length > 1) arr = arr.slice(1);
  if (arr.at(-1) === '') arr.pop();
  return { output: trimHeadTailBytes(arr.slice(-Math.max(1, lines)).join('\n'), maxBytes, { headRatio: 0 }).text, totalBytes: st.size };
}

export class JobManager {
  running = new Map();
  records = new Map();
  scanStates = new Map();
  seq = 0;
  closed = false;
  #inspectService;
  #inspectServiceSync;
  #cleanupService;
  #cleanupServiceSync;
  #killTree;
  #killTreeSync;
  #pollMs;

  constructor({
    stateDir,
    onEvent,
    inspectService = inspectSystemdService,
    inspectServiceSync = inspectSystemdServiceSync,
    cleanupService = cleanupSystemdService,
    cleanupServiceSync = cleanupSystemdServiceSync,
    killTree = killProcessTree,
    killTreeSync = killProcessTreeSync,
    pollMs = EXT_POLL_MS,
  } = {}) {
    if (typeof stateDir !== 'string' || !stateDir.trim()) throw new TypeError('stateDir is required');
    this.stateDir = stateDir;
    this.jobsDir = join(stateDir, 'jobs');
    this.logsDir = join(stateDir, 'logs');
    this.onEvent = onEvent;
    this.#inspectService = inspectService;
    this.#inspectServiceSync = inspectServiceSync;
    this.#cleanupService = cleanupService;
    this.#cleanupServiceSync = cleanupServiceSync;
    this.#killTree = killTree;
    this.#killTreeSync = killTreeSync;
    this.#pollMs = pollMs;
    if (!existsSync(this.jobsDir)) return;
    for (const d of readdirSync(this.jobsDir, { withFileTypes: true })) {
      if (!d.isFile() || !d.name.endsWith('.json')) continue;
      const filePath = join(this.jobsDir, d.name);
      try {
        const rec = JSON.parse(readFileSync(filePath, 'utf8'));
        if (!rec?.id) continue;
        const m = /^j(\d+)-/.exec(rec.id);
        if (m) this.seq = Math.max(this.seq, Number(m[1]));
        const converged = this.#reconcileSync(rec, filePath);
        this.records.set(rec.id, converged);
        if (converged.status === 'running' && converged.backend === 'systemd-service' && converged.unit) {
          this.#attachServiceWatcher(converged);
        }
      } catch { /* ignore corrupt record */ }
    }
  }

  #attachServiceWatcher(rec) {
    let pollTimer = null;
    let timeoutTimer = null;
    let logWatcher = null;
    let polling = false;
    let pollTick = 0;
    let resolved = false;
    let stopReason = null;
    let stopPromise = null;
    let resolveDone;
    const done = new Promise(resolve => { resolveDone = resolve; });

    const active = {
      proc: null,
      backend: 'systemd-service',
      waiters: new Set(),
      notify: this.onEvent,
      finalizing: null,
      detached: false,
      recovered: true,
    };

    const clearWatchers = () => {
      clearInterval(pollTimer);
      clearTimeout(timeoutTimer);
      logWatcher?.close();
      pollTimer = null;
      timeoutTimer = null;
      logWatcher = null;
    };

    const settle = payload => {
      if (resolved) return;
      resolved = true;
      clearWatchers();
      resolveDone(payload);
    };

    const cancel = (why = 'aborted') => {
      if (resolved || active.detached) return Promise.resolve(true);
      if (!stopReason) {
        stopReason = why;
        const cur = this.records.get(rec.id) ?? rec;
        stopPromise = Promise.resolve(this.#killTree(cur.pid, { unit: rec.unit })).catch(() => {}).finally(() => {
          const latest = this.records.get(rec.id) ?? cur;
          const logBytes = statLogBytesSync(latest.logPath, latest.logBytes ?? 0);
          settle({
            reason: stopReason,
            code: null,
            signal: 'SIGKILL',
            logBytes,
            logLimitExceeded: stopReason === 'log_limit_exceeded' || (latest.maxLogBytes !== undefined && logBytes > latest.maxLogBytes),
          });
        });
      }
      return stopPromise;
    };

    const detach = () => {
      settle({ detached: true });
    };

    const checkLogLimit = () => {
      if (resolved || active.detached || this.closed || stopReason) return;
      const cur = this.records.get(rec.id) ?? rec;
      if (cur.maxLogBytes !== undefined && statLogBytesSync(cur.logPath, 0) > cur.maxLogBytes) {
        cancel('log_limit_exceeded');
      }
    };

    const pollCheck = (forceInspect = false) => {
      checkLogLimit();
      if (resolved || active.detached || this.closed || stopReason || polling) return null;
      const cur = this.records.get(rec.id) ?? rec;
      if (cur.status !== 'running') {
        clearWatchers();
        return null;
      }
      if (isTimedOut(cur)) return cancel('timeout');
      pollTick++;
      if (!forceInspect && cur.pid > 0 && probePid(cur.pid) !== 'dead' && pollTick % 10 !== 0) return null;
      polling = true;
      return Promise.resolve(this.#inspectService(rec.unit))
        .then(async info => {
          if (resolved || active.detached || this.closed || stopReason) return;
          const latest = this.records.get(rec.id) ?? cur;
          if (latest.status !== 'running') return;
          if (info?.state === 'running') {
            if (info.pid > 0 && info.pid !== latest.pid) {
              this.records.set(rec.id, { ...latest, pid: info.pid });
            }
            return;
          }
          if (info?.state === 'exited') {
            await Promise.resolve(this.#cleanupService(rec.unit)).catch(() => {});
            const finalRec = buildSystemdFinalRecord(latest, info, statLogBytesSync(latest.logPath, latest.logBytes ?? 0));
            settle({
              code: finalRec.code,
              signal: finalRec.signal,
              reason: finalRec.reason,
              durationMs: finalRec.durationMs,
              logBytes: finalRec.logBytes,
              logLimitExceeded: finalRec.logLimitExceeded,
              endedAt: finalRec.endedAt,
            });
            return;
          }
          if ((!info || info.state === 'missing') && probePid(latest.pid) === 'dead') {
            settle({
              reason: 'lost_after_restart',
              code: null,
              signal: null,
              logBytes: statLogBytesSync(latest.logPath, latest.logBytes ?? 0),
            });
          }
        })
        .catch(() => {})
        .finally(() => { polling = false; });
    };

    const proc = {
      pid: rec.pid,
      unit: rec.unit,
      backend: 'systemd-service',
      logPath: rec.logPath,
      done,
      cancel,
      detach,
      pollNow: () => pollCheck(true),
    };
    active.proc = proc;

    if (Number.isFinite(rec.timeoutMs) && rec.timeoutMs > 0 && Number.isFinite(rec.startedAt)) {
      const remMs = Math.max(1, rec.startedAt + rec.timeoutMs - Date.now());
      (timeoutTimer = setTimeout(() => {
        if (!this.closed && !active.detached) cancel('timeout');
      }, remMs)).unref();
    }
    if (rec.maxLogBytes !== undefined && rec.logPath) {
      try { (logWatcher = watch(rec.logPath, { persistent: false }, checkLogLimit)).on('error', () => {}); } catch { /* poll handles it */ }
    }
    (pollTimer = setInterval(() => { pollCheck(false); }, this.#pollMs)).unref();

    this.running.set(rec.id, active);
    if (!this.scanStates.has(rec.id)) this.scanStates.set(rec.id, {});
    done
      .then(outcome => {
        if (!active.detached && !this.closed && !outcome?.detached) {
          return this.#finalize(rec.id, outcome ?? { reason: 'error' });
        }
      })
      .catch(() => { this.running.delete(rec.id); });
  }

  #reconcileSync(rec, filePath = join(this.jobsDir, `${rec.id}.json`)) {
    if (!rec || rec.status !== 'running' || this.running.has(rec.id)) return rec;
    const isService = rec.backend === 'systemd-service' && Boolean(rec.unit);
    const info = isService ? this.#inspectServiceSync(rec.unit) : null;
    const plan = planReconcile(rec, info, statLogBytesSync(rec.logPath, rec.logBytes ?? 0));
    if (plan.action === 'keep') return rec;
    if (plan.killTree) this.#killTreeSync(plan.killPid ?? rec.pid, { unit: plan.cleanupUnit ? rec.unit : undefined });
    else if (plan.cleanupUnit && rec.unit) this.#cleanupServiceSync(rec.unit);
    if (plan.unlinkStdin) unlinkQuietSync(rec.stdinPath);
    this.records.set(rec.id, plan.nextRec);
    try { persistRecordSync(filePath, plan.nextRec); } catch { /* ignore */ }
    return plan.nextRec;
  }

  async #reconcileAsync(rec) {
    if (!rec || rec.status !== 'running' || this.running.has(rec.id)) return rec;
    const isService = rec.backend === 'systemd-service' && Boolean(rec.unit);
    const info = isService ? await this.#inspectService(rec.unit) : null;
    const plan = planReconcile(rec, info, statLogBytesSync(rec.logPath, rec.logBytes ?? 0));
    if (plan.action === 'keep') return rec;
    if (plan.killTree) await this.#killTree(plan.killPid ?? rec.pid, { unit: plan.cleanupUnit ? rec.unit : undefined });
    else if (plan.cleanupUnit && rec.unit) await this.#cleanupService(rec.unit);
    if (plan.unlinkStdin && rec.stdinPath) await unlink(rec.stdinPath).catch(() => {});
    await this.#persist(plan.nextRec).catch(() => {});
    return plan.nextRec;
  }

  async #persist(rec) {
    this.records.set(rec.id, rec);
    await atomicReplace(join(this.jobsDir, `${rec.id}.json`), JSON.stringify(rec, null, 2));
  }

  #view(rec) {
    return rec.status === 'running'
      ? {
          status: 'running', id: rec.id, pid: rec.pid,
          ...(rec.backend ? { backend: rec.backend } : {}),
          ...(rec.unit ? { unit: rec.unit } : {}),
          logPath: rec.logPath, elapsedMs: Date.now() - rec.startedAt,
        }
      : {
          status: rec.status, id: rec.id, code: rec.code, signal: rec.signal, durationMs: rec.durationMs,
          ...(rec.backend ? { backend: rec.backend } : {}),
          logPath: rec.logPath, logLimitExceeded: rec.logLimitExceeded, ...(rec.reason ? { reason: rec.reason } : {}),
        };
  }

  async #finalize(id, res, forcedStatus) {
    const active = this.running.get(id);
    const prev = this.records.get(id);
    if (!prev || active?.detached) return null;
    if (active?.finalizing) return active.finalizing;
    const work = (async () => {
      const status = forcedStatus ?? (prev.status === 'cancelled' ? 'cancelled' : 'done');
      const finalRec = buildFinalRecord(prev, {
        status,
        reason: res.reason,
        code: res.code ?? null,
        signal: res.signal ?? null,
        endedAt: res.endedAt,
        durationMs: res.durationMs,
        logBytes: res.logBytes ?? 0,
        logLimitExceeded: Boolean(res.logLimitExceeded),
      });
      this.running.delete(id);
      if (prev.stdinPath) await unlink(prev.stdinPath).catch(() => {});
      await this.#persist(finalRec).catch(() => {});
      if (active) {
        const hadWaiters = active.waiters.size > 0;
        for (const wake of active.waiters) wake();
        if (!hadWaiters && active.notify && status !== 'cancelled') Promise.resolve(active.notify(finalRec)).catch(() => {});
      }
      return finalRec;
    })();
    if (active) active.finalizing = work;
    return work;
  }

  /** Run process, staying purely in memory if it finishes within waitSec; persist only on backgrounding. */
  async runWithWait({ waitSec = 60, onEvent, ...procOpts } = {}) {
    if (this.closed) throw new Error('WORKSPACE_JOBS_CLOSED');
    if (!Number.isFinite(waitSec) || waitSec < 0) throw new TypeError('waitSec must be >= 0');

    const callerSignal = procOpts.signal;
    callerSignal?.throwIfAborted();

    const id = `j${++this.seq}-${randomUUID().slice(0, 6)}`;
    const logPath = procOpts.logPath ?? join(this.logsDir, `${id}.log`);
    const startedAt = Date.now();

    // Forward callerSignal only during the foreground waitSec window; once backgrounded, reloads must not kill surviving jobs.
    const fgController = new AbortController();
    const onCallerAbort = () => fgController.abort(callerSignal.reason);
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    let proc;
    try {
      proc = await runProcess({ ...procOpts, logPath, jobId: id, stateDir: this.stateDir, signal: fgController.signal });
    } catch (err) {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      throw err;
    }

    let settled = false, outcome, errOutcome;
    const doneTracked = proc.done.then(r => { settled = true; outcome = r; }, e => { settled = true; errOutcome = e; });
    const waitMs = Math.min(waitSec, MAX_WAIT_SEC) * 1000;
    if (waitMs > 0) {
      const ac = new AbortController();
      await Promise.race([doneTracked, sleep(waitMs, undefined, { signal: ac.signal }).catch(() => {})]);
      ac.abort();
    }
    callerSignal?.removeEventListener('abort', onCallerAbort);

    if (callerSignal?.aborted && !settled) {
      await doneTracked.catch(() => {});
      throw callerSignal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    if (settled) {
      if (errOutcome) throw errOutcome;
      return {
        status: 'done', code: outcome.code, signal: outcome.signal, durationMs: outcome.durationMs,
        logPath: outcome.logPath, logLimitExceeded: outcome.logLimitExceeded,
        ...(outcome.reason ? { reason: outcome.reason } : {}), ...(outcome.diagnostic ? { diagnostic: outcome.diagnostic } : {}),
      };
    }

    const record = {
      id,
      pid: proc.pid,
      backend: proc.backend,
      ...(proc.unit ? { unit: proc.unit } : {}),
      ...(proc.stdinPath ? { stdinPath: proc.stdinPath } : {}),
      ...(Number.isFinite(procOpts.maxLogBytes) ? { maxLogBytes: procOpts.maxLogBytes } : {}),
      ...(Number.isFinite(procOpts.timeoutMs) && procOpts.timeoutMs > 0 ? { timeoutMs: procOpts.timeoutMs } : {}),
      logPath: proc.logPath,
      status: 'running',
      startedAt,
    };
    const active = { proc, backend: proc.backend, waiters: new Set(), notify: onEvent ?? this.onEvent, finalizing: null, detached: false };
    this.running.set(id, active);
    this.scanStates.set(id, {});
    await this.#persist(record);
    if (process.platform === 'win32') proc.unref?.();
    doneTracked
      .then(() => {
        if (!active.detached && !this.closed && !outcome?.detached) {
          return this.#finalize(id, outcome ?? { reason: 'error' });
        }
      })
      .catch(() => { this.running.delete(id); });
    return this.#view(record);
  }

  /** Adopt a cancellable async operation as a background job. */
  async adoptAsyncJob({ waitSec = 10, task, onEvent, signal, logPath } = {}) {
    if (this.closed) throw new Error('WORKSPACE_JOBS_CLOSED');
    if (typeof task !== 'function') throw new TypeError('task is required');
    if (!Number.isFinite(waitSec) || waitSec < 0 || waitSec > MAX_WAIT_SEC) {
      throw new RangeError(`waitSec must be between 0 and ${MAX_WAIT_SEC}`);
    }

    const id = `j${++this.seq}-${randomUUID().slice(0, 6)}`;
    signal?.throwIfAborted();
    const outputPath = logPath ?? join(this.logsDir, `${id}.log`);
    const startedAt = Date.now();
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    let promoted = false;
    let settled = false;
    let outcome;
    let foregroundErr;
    const persistOutput = async text => {
      await mkdir(this.logsDir, { recursive: true });
      await writeFile(outputPath, text, 'utf8');
    };
    const done = Promise.resolve().then(() => task({ signal: controller.signal, id, logPath: outputPath }))
      .then(async result => {
        const output = typeof result === 'string' ? result : (result?.output ?? '');
        if (promoted) await persistOutput(output);
        return {
          code: result?.code ?? 0, signal: result?.signal ?? null,
          reason: result?.reason, output, logPath: outputPath,
          logBytes: Buffer.byteLength(output), durationMs: Math.max(0, Date.now() - startedAt),
        };
      })
      .catch(async err => {
        const aborted = controller.signal.aborted || err?.name === 'AbortError';
        if (!promoted && !aborted) {
          foregroundErr = err;
          return null;
        }
        const output = aborted ? '' : `SEARCH error: ${err?.message ?? String(err)}`;
        if (promoted) await persistOutput(output).catch(() => {});
        return {
          code: aborted ? null : 1, signal: aborted ? 'SIGKILL' : null,
          reason: aborted ? 'aborted' : (err?.message ?? String(err)), output,
          logPath: outputPath, logBytes: Buffer.byteLength(output), durationMs: Math.max(0, Date.now() - startedAt),
        };
      });
    const doneTracked = done.then(result => { settled = true; outcome = result; return result; });
    const proc = {
      pid: null, backend: 'async', logPath: outputPath, done: doneTracked,
      cancel: async reason => { if (!controller.signal.aborted) controller.abort(new Error(reason)); await doneTracked; },
    };
    const waitMs = waitSec * 1000;
    if (waitMs > 0) {
      const ac = new AbortController();
      await Promise.race([doneTracked, sleep(waitMs, undefined, { signal: ac.signal }).catch(() => {})]);
      ac.abort();
    }
    signal?.removeEventListener('abort', onCallerAbort);
    if (signal?.aborted) {
      if (!settled) await proc.cancel('aborted');
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    if (settled) {
      if (foregroundErr !== undefined) throw foregroundErr;
      return { status: 'done', ...outcome };
    }

    promoted = true;
    await mkdir(this.logsDir, { recursive: true });
    const record = { id, pid: null, backend: 'async', logPath: outputPath, status: 'running', startedAt };
    const active = { proc, backend: 'async', waiters: new Set(), notify: onEvent ?? this.onEvent, finalizing: null, detached: false };
    this.running.set(id, active);
    this.scanStates.set(id, {});
    await this.#persist(record);
    doneTracked.then(async res => {
      if (active.detached || this.closed) return;
      const finalRes = res ?? {
        code: 1, signal: null,
        reason: foregroundErr?.message ?? 'error',
        output: `SEARCH error: ${foregroundErr?.message ?? String(foregroundErr ?? 'error')}`,
        logPath: outputPath, logBytes: 0, durationMs: Math.max(0, Date.now() - startedAt),
      };
      if (!existsSync(outputPath)) await persistOutput(finalRes.output ?? '').catch(() => {});
      return this.#finalize(id, finalRes);
    }).catch(() => { this.running.delete(id); });
    return this.#view(record);
  }

  /** Wait up to 600s for job exit (active or post-reload surviving service) or `until` regex match. */
  async wait(id, { waitSec = 120, until, signal } = {}) {
    if (!Number.isFinite(waitSec) || waitSec < 0 || waitSec > MAX_WAIT_SEC) {
      throw new RangeError(`waitSec must be between 0 and ${MAX_WAIT_SEC}`);
    }
    const rec = this.records.get(id);
    if (!rec) throw new Error(`WORKSPACE_JOB_NOT_FOUND: ${id}`);
    const untilRe = until !== undefined ? validateUntilRegex(until) : null;
    signal?.throwIfAborted();

    const scanState = this.scanStates.get(id) ?? (this.scanStates.set(id, {}), this.scanStates.get(id));
    if (untilRe) {
      const hit = await scanLogForRegex(rec.logPath, scanState, untilRe);
      if (hit !== null) {
        const active = this.running.get(id);
        if (active?.recovered) await active.proc.pollNow?.();
        const cur = this.records.get(id) ?? rec;
        const latest = this.running.has(id) ? cur : await this.#reconcileAsync(cur);
        return { ...this.#view(latest), matched: true, matchedLine: hit };
      }
    }

    let active = this.running.get(id);
    if (active?.recovered && waitSec === 0) await active.proc.pollNow?.();
    active = this.running.get(id);
    const initialLatest = active ? (this.records.get(id) ?? rec) : await this.#reconcileAsync(this.records.get(id) ?? rec);
    if (initialLatest.status !== 'running' || waitSec === 0) {
      return { ...this.#view(initialLatest), ...(untilRe ? { matched: false } : {}) };
    }

    const deadlineMs = !active && Number.isFinite(initialLatest.timeoutMs) && initialLatest.timeoutMs > 0 && Number.isFinite(initialLatest.startedAt)
      ? initialLatest.startedAt + initialLatest.timeoutMs
      : Infinity;
    const waitDeadlineMs = Date.now() + waitSec * 1000;
    const effectiveWaitSec = Number.isFinite(deadlineMs)
      ? Math.min(waitSec, Math.max(0, (deadlineMs - Date.now() + 2) / 1000))
      : waitSec;

    let extTick = 0;
    const matchedLine = await waitForLogMatch({
      logPath: rec.logPath,
      scanState,
      untilRe,
      waitSec: effectiveWaitSec,
      waiters: active?.waiters,
      isSettled: () => !this.running.has(id),
      onExtPoll: !active
        ? async resolve => {
            const cur = this.records.get(id) ?? initialLatest;
            if (cur.status !== 'running') { resolve(); return; }
            const timedOut = isTimedOut(cur);
            const logOver = cur.maxLogBytes !== undefined && statLogBytesSync(cur.logPath, 0) > cur.maxLogBytes;
            if (!timedOut && !logOver && probePid(cur.pid) !== 'dead' && ++extTick % 10 !== 0) return;
            const updated = await this.#reconcileAsync(cur);
            if (updated.status !== 'running') resolve();
          }
        : null,
      signal,
    });
    if (!active && (this.records.get(id) ?? initialLatest).status === 'running' && (!untilRe || matchedLine === null)) {
      if (Number.isFinite(deadlineMs) && deadlineMs <= waitDeadlineMs) {
        const gap = deadlineMs - Date.now();
        if (gap > 0 && gap <= 50) await sleep(gap, undefined, { signal });
      }
      await this.#reconcileAsync(this.records.get(id) ?? initialLatest);
    }
    return {
      ...this.#view(this.records.get(id) ?? rec),
      ...(untilRe ? { matched: matchedLine !== null, ...(matchedLine !== null ? { matchedLine } : {}) } : {}),
    };
  }

  /** Read the last N lines of a job's log file bounded by maxBytes. */
  async tail(id, lines = 50, maxBytes = 16 * 1024) {
    let rec = this.records.get(id);
    if (!rec) throw new Error(`WORKSPACE_JOB_NOT_FOUND: ${id}`);
    const active = this.running.get(id);
    if (active?.recovered) await active.proc.pollNow?.();
    rec = await this.#reconcileAsync(this.records.get(id) ?? rec);
    const tail = await readLogTail(rec.logPath, lines, maxBytes);
    return { ...this.#view(rec), ...tail };
  }

  /** Write stdin text to an interactive running job and optionally wait for output/exit. */
  async input(id, text, { waitSec = 0.05, until, signal } = {}) {
    if (typeof text !== 'string' || text.includes('\0')) throw new TypeError('input must be a string without NUL');
    let rec = this.records.get(id);
    if (!rec) throw new Error(`WORKSPACE_JOB_NOT_FOUND: ${id}`);
    const active = this.running.get(id);
    if (!active) {
      rec = await this.#reconcileAsync(rec);
      throw new Error(`WORKSPACE_JOB_NOT_RUNNING: job ${id} is ${rec.status}`);
    }
    if (typeof active.proc?.writeStdin !== 'function') {
      throw new Error(`WORKSPACE_JOB_INPUT_UNAVAILABLE: job ${id} does not accept stdin input`);
    }
    const payload = text.endsWith('\n') ? text : `${text}\n`;
    await active.proc.writeStdin(payload);
    return this.wait(id, { waitSec, until, signal });
  }

  /** Cancel a running background job (active or surviving systemd-service) and persist cancelled state. */
  async cancel(id) {
    let rec = this.records.get(id);
    if (!rec) throw new Error(`WORKSPACE_JOB_NOT_FOUND: ${id}`);
    const active = this.running.get(id);
    if (!active) {
      rec = await this.#reconcileAsync(rec);
      if (rec.status !== 'running') return this.#view(rec);
      await this.#killTree(rec.pid, { unit: rec.unit });
      for (let i = 0; i < 20 && probePid(rec.pid) === 'alive'; i++) await sleep(10);
      if (rec.stdinPath) await unlink(rec.stdinPath).catch(() => {});
      const cancelledRec = buildFinalRecord(rec, { status: 'cancelled', reason: 'aborted' });
      await this.#persist(cancelledRec);
      return this.#view(cancelledRec);
    }
    if (active.finalizing) return this.#view(await active.finalizing);
    const latestRec = this.records.get(id) ?? rec;
    latestRec.status = 'cancelled';
    await active.proc.cancel('aborted');
    const res = await active.proc.done.catch(() => ({ reason: 'aborted' }));
    return this.#view(await this.#finalize(id, { ...res, reason: 'aborted' }, 'cancelled'));
  }

  /** List all known background jobs sorted newest first. */
  list() {
    return [...this.records.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .map(rec => this.#view(this.#reconcileSync(rec)));
  }

  /** Detach surviving systemd-service watchers/timers on reload; cancel only spawn fallbacks unless cancelAll is true. */
  async dispose({ cancelAll = false } = {}) {
    this.closed = true;
    const ops = [];
    for (const [id, active] of [...this.running.entries()]) {
      if (!cancelAll && active.backend === 'systemd-service') {
        active.detached = true;
        active.proc.detach?.();
        this.running.delete(id);
      } else {
        ops.push(this.cancel(id));
      }
    }
    if (this._onDispose) ops.push(this._onDispose());
    await Promise.allSettled(ops);
  }
}
