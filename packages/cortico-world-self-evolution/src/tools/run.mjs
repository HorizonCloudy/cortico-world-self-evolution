import { trimHeadTailBytes, waterFill } from '../algos/budget.mjs';
import { sliceUtf8Head, utf8ByteLength } from '../algos/lines.mjs';
import { resolvePath } from '../io/fsx.mjs';
import { DEFAULT_MAX_LOG_BYTES, readLogView } from '../io/proc.mjs';
import { ensureSessionManager, parseSessionSpec } from '../io/sessions.mjs';
import { DEFAULT_WAIT_SEC } from '../config.mjs';

const DEFAULT_OUTPUT_BYTES = 10 * 1024;
const DEFAULT_OK_OUTPUT_BYTES = 2560;
const DEFAULT_FAIL_OUTPUT_BYTES = 6144;
const MAX_OUTPUT_BYTES = 200_000;
const MAX_WAIT_SEC = 600;
const MAX_STEPS = 12;

const capAnchor = (line, max = 160) => (line.length <= max ? line : `${line.slice(0, max - 3)}...`);
const fmtDur = ms => (ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`);
const fmtSec = s => (s === 0 || s >= 1 ? `${Math.round(s * 10) / 10}s` : `${Math.round(s * 1000)}ms`);
const fmtSize = b => (b < 1024 ? `${b}B` : b < 1048576 ? `${(b / 1024).toFixed(1).replace(/\.0$/, '')}KB` : `${(b / 1048576).toFixed(1).replace(/\.0$/, '')}MB`);
const shQuote = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

function validateEnv(env) {
  if (env === undefined) return undefined;
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw new TypeError('env must be a plain object');
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (!k || k.includes('=') || k.includes('\0')) throw new TypeError(`Invalid env name: ${k}`);
    if (typeof v !== 'string' || v.includes('\0')) throw new TypeError(`env[${k}] must be a string without NUL`);
    out[k] = v;
  }
  return out;
}

function resolveWaitSec(wait, waitMs, fallbackSec = DEFAULT_WAIT_SEC) {
  if (wait !== undefined && waitMs !== undefined) throw new TypeError('pass either wait or waitMs, not both');
  if (wait !== undefined) {
    if (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0 || wait > MAX_WAIT_SEC) throw new RangeError(`wait must be 0..${MAX_WAIT_SEC} seconds`);
    return wait;
  }
  if (waitMs !== undefined) {
    if (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs < 0) throw new RangeError('waitMs must be >= 0');
    return Math.min(MAX_WAIT_SEC, waitMs / 1000);
  }
  return fallbackSec;
}

function resolveTimeoutMs(timeout, timeoutMs, fallbackSec) {
  if (timeout !== undefined && timeoutMs !== undefined) throw new TypeError('pass either timeout or timeoutMs, not both');
  if (timeout !== undefined) {
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0) throw new RangeError('timeout must be >= 0');
    return timeout > 0 ? Math.round(timeout * 1000) : undefined;
  }
  if (timeoutMs !== undefined) {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) throw new RangeError('timeoutMs must be >= 0');
    return timeoutMs > 0 ? Math.round(timeoutMs) : undefined;
  }
  return fallbackSec > 0 ? Math.round(fallbackSec * 1000) : undefined;
}

function invocation({ script, command, args }, prefix = '', sessionLang) {
  const hasScript = script !== undefined;
  const hasCmd = command !== undefined || args !== undefined;
  if (hasScript === hasCmd) throw new TypeError(`${prefix}pass either script or command (+ args), not both`);
  if (hasScript) {
    if (typeof script !== 'string' || !script || script.includes('\0')) throw new TypeError(`${prefix}script must be a non-empty string`);
    return { script };
  }
  const argv = args ?? [];
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')
      || !Array.isArray(argv) || argv.some(a => typeof a !== 'string' || a.includes('\0'))) {
    throw new TypeError(`${prefix}command must be a non-empty string and args must be strings`);
  }
  if (!sessionLang) return { command, args: argv };
  if (sessionLang === 'powershell') {
    const quoted = [command, ...argv].map(s => "'" + s.replaceAll("'", "''") + "'");
    return { script: '& ' + quoted.join(' ') };
  }
  return { script: [command, ...argv].map(shQuote).join(' ') };
}

function allocateStepBudgets(done, rawBytes, avail) {
  const failIdx = [];
  const okIdx = [];
  for (let i = 0; i < done.length; i++) (done[i].ok ? okIdx : failIdx).push(i);
  if (!failIdx.length || !okIdx.length) return waterFill(rawBytes, avail);

  const failLengths = failIdx.map(i => rawBytes[i]);
  const okLengths = okIdx.map(i => rawBytes[i]);
  const failNeed = failLengths.reduce((s, n) => s + n, 0);
  const okNeed = okLengths.reduce((s, n) => s + n, 0);

  // Preserve failing steps' tails first; compress ok steps when total exceeds bodyBudget.
  const minOkReserve = Math.min(okNeed, Math.min(okIdx.length * 200, Math.floor(avail * 0.25)));
  const failBudget = Math.min(failNeed, Math.max(0, avail - minOkReserve));
  const okBudget = Math.max(0, avail - failBudget);

  const failAlloc = waterFill(failLengths, failBudget);
  const okAlloc = waterFill(okLengths, okBudget);
  const alloc = new Array(done.length).fill(0);
  failIdx.forEach((idx, k) => { alloc[idx] = failAlloc[k]; });
  okIdx.forEach((idx, k) => { alloc[idx] = okAlloc[k]; });
  return alloc;
}

function renderStepSections(done, secHeads, rawSections, rawBytes, bodyBudget) {
  if (utf8ByteLength(rawSections.join('\n')) <= bodyBudget) {
    return { body: rawSections.join('\n'), trimmed: done.map(() => false) };
  }
  const avail = Math.max(done.length * 16, bodyBudget - (done.length - 1));
  const alloc = allocateStepBudgets(done, rawBytes, avail);
  const trimmed = new Array(done.length).fill(false);

  const rendered = done.map((r, i) => {
    const budget = alloc[i];
    if (rawBytes[i] <= budget) return rawSections[i];
    trimmed[i] = true;
    const headBytes = utf8ByteLength(secHeads[i]);
    if (budget <= headBytes + 20) return sliceUtf8Head(rawSections[i], Math.max(16, budget));
    const clipped = trimHeadTailBytes(r.text, budget - headBytes - 1, { headRatio: r.ok ? 0.4 : 0.2 }).text;
    return clipped ? `${secHeads[i]}\n${clipped}` : secHeads[i];
  });
  return { body: rendered.join('\n'), trimmed };
}

async function runSteps(steps, baseCwd, opts) {
  if (!Array.isArray(steps) || !steps.length || steps.length > MAX_STEPS) throw new TypeError(`steps must be 1..${MAX_STEPS} objects`);
  const parsed = steps.map((st, i) => {
    if (!st || typeof st !== 'object' || Array.isArray(st)) throw new TypeError(`steps[${i}] must be an object`);
    if (st.stdin !== undefined && typeof st.stdin !== 'string') throw new TypeError(`steps[${i}].stdin must be a string`);
    if (st.cwd !== undefined && (typeof st.cwd !== 'string' || !st.cwd.trim())) throw new TypeError(`steps[${i}].cwd must be non-empty`);
    if (st.maxOutputChars !== undefined && (!Number.isSafeInteger(st.maxOutputChars) || st.maxOutputChars < 1)) throw new TypeError(`steps[${i}].maxOutputChars invalid`);
    const label = (typeof st.label === 'string' && st.label.trim()) || (typeof st.name === 'string' && st.name.trim()) || `step-${i + 1}`;
    return { label, invocation: invocation(st, `steps[${i}]: `), stdin: st.stdin, cwd: st.cwd !== undefined ? resolvePath(baseCwd, st.cwd) : baseCwd, maxChars: st.maxOutputChars };
  });

  const { jobManager, env, waitSec, waitNote, timeoutMs, outputBudget, explicitBudget, maxLogBytes, loginShell, useScope, signal } = opts;
  const startedAt = performance.now();
  const done = [];

  for (let i = 0; i < parsed.length; i++) {
    signal?.throwIfAborted();
    const st = parsed[i];
    const elapsedMs = performance.now() - startedAt;
    if (timeoutMs !== undefined && elapsedMs >= timeoutMs) {
      done.push({ label: st.label, ok: false, exitLabel: 'timeout', durationMs: 0, text: `note: Overall timeout (${timeoutMs}ms) reached`, truncated: false, logPath: '' });
      continue;
    }
    const remWait = waitSec === 0 ? 0 : Math.max(0, (waitSec * 1000 - elapsedMs) / 1000);
    const remTimeout = timeoutMs === undefined ? undefined : Math.max(10, Math.ceil(timeoutMs - elapsedMs));

    let res;
    try {
      res = await jobManager.runWithWait({ ...st.invocation, stdin: st.stdin, cwd: st.cwd, env, waitSec: remWait, timeoutMs: remTimeout, maxLogBytes, loginShell, useScope, signal });
    } catch (err) {
      if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || signal?.aborted || String(err?.message).includes('WORKSPACE_JOBS_CLOSED')) throw err;
      done.push({ label: st.label, ok: false, exitLabel: 127, durationMs: 0, text: err?.message ?? String(err), truncated: false, logPath: '' });
      continue;
    }

    if (res.status === 'running') {
      const partial = await readLogView(res.logPath, Math.min(outputBudget, 4096), { headRatio: 0 });
      const remaining = parsed.slice(i + 1);
      const lines = [capAnchor(`RUN bg id=${res.id} pid=${res.pid} (step ${i + 1}/${parsed.length} ${st.label}, running >${fmtSec(waitSec)}${waitNote ? `, ${waitNote}` : ''}, will auto-wake on exit)`), `log: ${res.logPath}`];
      if (remaining.length) {
        lines.push(`remaining steps not started (${remaining.length}): ${remaining.map((s, k) => `${i + 2 + k}:${s.label}`).join(', ')}`);
      }
      for (const r of done) lines.push(`=== ${r.label} (exit=${r.exitLabel}, ${fmtDur(r.durationMs)}${r.encoding === 'gb18030' ? ', [gb18030]' : ''}) ===${r.text ? `\n${r.text}` : ''}`);
      if (partial.text) lines.push(`=== ${st.label} (running) ===\n${partial.text}`);
      return lines.join('\n');
    }

    const ok = res.code === 0 && !res.reason && !res.logLimitExceeded;
    const stepBudget = st.maxChars
      ? Math.min(MAX_OUTPUT_BYTES, st.maxChars)
      : (explicitBudget ? outputBudget : (ok ? DEFAULT_OK_OUTPUT_BYTES : DEFAULT_FAIL_OUTPUT_BYTES));
    let view = await readLogView(res.logPath, stepBudget, { headRatio: ok ? 0.4 : 0.2 });
    if (ok && view.truncated && view.totalBytes <= Math.floor(stepBudget * 1.15)) {
      const fullView = await readLogView(res.logPath, Math.floor(stepBudget * 1.15), { headRatio: 0.4 });
      if (!fullView.truncated) view = fullView;
    }
    const body = [res.diagnostic ? `note: ${res.diagnostic}` : '', view.text.replace(/\r?\n$/, '')].filter(Boolean).join('\n');
    done.push({ label: st.label, ok, exitLabel: res.code ?? res.signal ?? 'null', durationMs: res.durationMs, text: body, truncated: view.truncated || res.logLimitExceeded, logPath: res.logPath, encoding: view.encoding });
  }

  const totalMs = Math.max(0, Math.round(performance.now() - startedAt));
  const okCount = done.filter(r => r.ok).length;
  const failCount = done.length - okCount;
  const header = capAnchor(failCount === 0 ? `RUN steps ${okCount}/${done.length} ok (${fmtDur(totalMs)})` : `RUN steps ${okCount}/${done.length} ok, ${failCount} failed (${fmtDur(totalMs)})`);

  const secHeads = done.map(r => `=== ${r.label} (exit=${r.exitLabel}, ${fmtDur(r.durationMs)}${r.encoding === 'gb18030' ? ', [gb18030]' : ''}) ===`);
  const rawSections = done.map((r, i) => (r.text ? `${secHeads[i]}\n${r.text}` : secHeads[i]));
  const rawBytes = rawSections.map(utf8ByteLength);

  const preLogs = done.filter(r => r.logPath && r.truncated).map(r => `log (${r.label}): ${r.logPath}`);
  const preOverhead = utf8ByteLength([header, ...preLogs].join('\n')) + 1;
  let { body, trimmed } = renderStepSections(done, secHeads, rawSections, rawBytes, Math.max(120, outputBudget - preOverhead));

  const logsFor = trimMask => done.filter((r, i) => r.logPath && (r.truncated || trimMask[i])).map(r => `log (${r.label}): ${r.logPath}`);
  let logs = logsFor(trimmed);
  const fullOverhead = utf8ByteLength([header, ...logs].join('\n')) + 1;
  if (utf8ByteLength(body) + fullOverhead > outputBudget) {
    ({ body, trimmed } = renderStepSections(done, secHeads, rawSections, rawBytes, Math.max(120, outputBudget - fullOverhead)));
    logs = logsFor(trimmed);
  }
  return [header, ...logs, body].filter(Boolean).join('\n');
}

/** Run a host shell script, sequential steps, or persistent stateful session with wait-to-background semantics. */
export async function workspaceRun(args = {}, ctx = {}) {
  const signal = ctx?.signal;
  signal?.throwIfAborted();
  const jobManager = ctx?.jobManager;
  const sessionManager = ensureSessionManager(ctx);
  if (!jobManager && !sessionManager) throw new Error('WORKSPACE_JOBS_UNAVAILABLE');

  const { script, command, args: cmdArgs, stdin, steps, session, cwd, env, wait, waitMs, timeout, timeoutMs, maxOutputChars, budget } = args;
  if (steps !== undefined && (script !== undefined || command !== undefined || cmdArgs !== undefined || stdin !== undefined || session !== undefined)) {
    throw new TypeError('pass either steps or script/command/session, not both');
  }
  if (stdin !== undefined && typeof stdin !== 'string') throw new TypeError('stdin must be a string');
  if (cwd !== undefined && (typeof cwd !== 'string' || !cwd.trim())) throw new TypeError('cwd must be a non-empty string');

  const rawOut = budget ?? maxOutputChars;
  if (rawOut !== undefined && (!Number.isSafeInteger(rawOut) || rawOut < 1)) throw new TypeError('budget must be a positive integer');
  const explicitBudget = rawOut !== undefined;
  const outputBudget = explicitBudget ? Math.min(MAX_OUTPUT_BYTES, rawOut) : DEFAULT_OUTPUT_BYTES;
  const defaultWaitSec = ctx?.defaultWaitSec ?? DEFAULT_WAIT_SEC;
  const requestedWaitSec = resolveWaitSec(wait, waitMs, defaultWaitSec);
  // Explicit wait may shorten the foreground window but never extend it: long commands always background.
  const waitSec = Math.min(requestedWaitSec, defaultWaitSec);
  const waitNote = requestedWaitSec > waitSec ? `wait ${fmtSec(requestedWaitSec)} capped` : '';
  const effTimeoutMs = resolveTimeoutMs(timeout, timeoutMs, ctx?.defaultTimeoutSec);
  const cleanEnv = validateEnv(env);
  const baseCwd = resolvePath(process.cwd(), ctx?.rootDir || process.cwd());
  const workDir = cwd !== undefined ? resolvePath(baseCwd, cwd) : baseCwd;
  const maxLogBytes = ctx?.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  const loginShell = ctx?.loginShell ?? true;
  const useScope = ctx?.useScope ?? true;

  if (steps !== undefined) {
    if (!jobManager) throw new Error('WORKSPACE_JOBS_UNAVAILABLE');
    return runSteps(steps, workDir, { jobManager, env: cleanEnv, waitSec, waitNote, timeoutMs: effTimeoutMs, outputBudget, explicitBudget, maxLogBytes, loginShell, useScope, signal });
  }

  let res;
  if (session !== undefined) {
    const spec = parseSessionSpec(session);
    if (!['bash', 'powershell'].includes(spec.lang) && (command !== undefined || cmdArgs !== undefined)) {
      throw new TypeError(`command/args is only supported for shell sessions; pass script for ${spec.lang} sessions`);
    }
    if (stdin !== undefined) {
      throw new TypeError('session does not support stdin (persistent sessions never send EOF); embed data in script via a quoted heredoc (e.g. <<\'EOF\') or use workspace_job(action="input")');
    }
    res = await sessionManager.run({
      session, ...invocation({ script, command, args: cmdArgs }, '', spec.lang),
      cwd: workDir, explicitCwd: cwd !== undefined, env: cleanEnv, waitSec, timeoutMs: effTimeoutMs, maxLogBytes, loginShell, signal,
    });
  } else {
    if (!jobManager) throw new Error('WORKSPACE_JOBS_UNAVAILABLE');
    res = await jobManager.runWithWait({
      ...invocation({ script, command, args: cmdArgs }), stdin, cwd: workDir, env: cleanEnv,
      waitSec, timeoutMs: effTimeoutMs, maxLogBytes, loginShell, useScope, signal,
    });
  }

  const ok = res.status !== 'running' && res.code === 0 && !res.reason && !res.logLimitExceeded;
  const inlineBudget = res.status === 'running'
    ? Math.min(outputBudget, 4096)
    : (explicitBudget ? outputBudget : (ok ? DEFAULT_OK_OUTPUT_BYTES : DEFAULT_FAIL_OUTPUT_BYTES));
  const headRatio = res.status === 'running' ? 0 : (ok ? 0.4 : 0.2);
  let view = await readLogView(res.logPath, inlineBudget, { headRatio });
  if (ok && view.truncated && view.totalBytes <= Math.floor(inlineBudget * 1.15)) {
    const fullView = await readLogView(res.logPath, Math.floor(inlineBudget * 1.15), { headRatio });
    if (!fullView.truncated) view = fullView;
  }
  if (res.status === 'running') {
    const sessLabel = res.session ? `session=${res.session}${res.newSession ? '(new)' : ''}, ` : '';
    const tag = `${sessLabel}running >${fmtSec(waitSec)}${waitNote ? `, ${waitNote}` : ''}, will auto-wake on exit`;
    return [capAnchor(`RUN bg id=${res.id} pid=${res.pid} (${tag})`), `log: ${res.logPath}`, view.text].filter(Boolean).join('\n');
  }
  const exitLabel = res.code ?? res.signal ?? 'null';
  const sessPart = res.session ? `session=${res.session}${res.newSession ? '(new)' : ''} ` : '';
  const extras = [
    fmtDur(res.durationMs),
    fmtSize(view.totalBytes),
    view.encoding === 'gb18030' ? '[gb18030]' : null,
    res.code === null && res.signal ? res.signal : null,
    res.reason,
    view.truncated && 'truncated',
  ].filter(Boolean).join(', ');
  return [
    capAnchor(`RUN ${sessPart}exit=${exitLabel} (${extras})`),
    res.diagnostic ? `note: ${res.diagnostic}` : '',
    view.truncated || res.logLimitExceeded ? `log: ${res.logPath}` : '',
    view.text,
  ].filter(Boolean).join('\n');
}
