import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fstatSync, statSync, watch } from 'node:fs';
import { chmod, mkdir, open, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { constants as osConstants, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { trimHeadTailBytes } from '../algos/budget.mjs';
import { utf8ByteLength } from '../algos/lines.mjs';
import { privateMode, shellSpec, taskkillArgs, windows } from './platform.mjs';

const execFileAsync = promisify(execFile);
const PACKAGE_BIN_DIR = fileURLToPath(new URL('../../bin', import.meta.url));
const UTF8_LOSSY = new TextDecoder('utf-8', { fatal: false });
const GB18030_LOSSY = new TextDecoder('gb18030', { fatal: false });
const SYSTEMD_SHOW_PROPS = [
  'LoadState', 'ActiveState', 'SubState', 'Result',
  'ExecMainPID', 'ExecMainStatus', 'ExecMainCode',
  'ExecMainStartTimestampMonotonic', 'ExecMainExitTimestampMonotonic',
].join(',');
const SYSTEMD_BASE_ENV = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TERM', 'TMPDIR', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'NODE_OPTIONS', 'NVM_DIR', 'PNPM_HOME', 'WSE_STATE_DIR',
]);
const isAllowedSystemdEnvKey = k => SYSTEMD_BASE_ENV.has(k) || k.startsWith('LC_') || k.startsWith('XDG_');
const SENSITIVE_ENV_KEY_RE = /^(?:ANTHROPIC_|OPENAI_)|(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|PRIVATE_KEY|ACCESS_KEY|SIGNING_KEY|ENCRYPTION_KEY|AUTH_KEY|MYSQL_PWD)(?:_|$)|(?:PASSWORD|PASSWD|PASSPHRASE)$/i;

export const isSensitiveEnvKey = key => typeof key === 'string' && SENSITIVE_ENV_KEY_RE.test(key);

export function buildChildEnv(baseEnv = process.env, extraEnv, stateDir) {
  // Normalize Path before merging. Windows treats PATH and Path as the same key.
  const envKey = key => windows && key.toUpperCase() === 'PATH' ? 'PATH' : key;
  const merged = {};
  for (const [k, v] of Object.entries(baseEnv ?? {})) {
    if (v !== undefined && !isSensitiveEnvKey(k)) merged[envKey(k)] = v;
  }
  for (const [k, v] of Object.entries(extraEnv ?? {})) {
    if (v === undefined) delete merged[envKey(k)];
    else merged[envKey(k)] = v;
  }
  const curPath = typeof merged.PATH === 'string' ? merged.PATH : '';
  const parts = curPath ? curPath.split(delimiter) : [];
  if (!parts.includes(PACKAGE_BIN_DIR)) {
    merged.PATH = curPath ? `${curPath}${delimiter}${PACKAGE_BIN_DIR}` : PACKAGE_BIN_DIR;
  }
  if (stateDir && (!extraEnv || !Object.hasOwn(extraEnv, 'WSE_STATE_DIR'))) {
    merged.WSE_STATE_DIR = stateDir;
  }
  return merged;
}

function countReplacementChars(str) {
  let n = 0;
  for (let i = 0; i < str.length; i++) if (str.charCodeAt(i) === 0xFFFD) n++;
  return n;
}

function decodeLogBuffer(buf) {
  const utf8Text = UTF8_LOSSY.decode(buf);
  if (!utf8Text.length) return { text: utf8Text, encoding: 'utf-8' };
  const badUtf8 = countReplacementChars(utf8Text);
  if (badUtf8 > 0 && badUtf8 / utf8Text.length > 0.02) {
    const gbText = GB18030_LOSSY.decode(buf);
    const badGb = countReplacementChars(gbText);
    if (badGb < badUtf8 * 0.5) return { text: gbText, encoding: 'gb18030' };
  }
  return { text: utf8Text, encoding: 'utf-8' };
}
const MAX_SYSTEMD_RUNTIME_MS = 86400_000 * 365;
const NORMAL_SYSTEMD_RESULTS = new Set(['success', 'exit-code', 'signal', 'core-dump']);

const SIGNAL_NAMES = {};
for (const [name, num] of Object.entries(osConstants.signals)) {
  if (SIGNAL_NAMES[num] === undefined) SIGNAL_NAMES[num] = name;
}

export const DEFAULT_MAX_LOG_BYTES = 512 * 1024 * 1024;
let serviceProbePromise;

const runQuiet = (bin, args, env, timeout = 2000) =>
  execFileAsync(bin, args, { env, timeout, killSignal: 'SIGKILL', maxBuffer: 16384 }).catch(() => null);

const runQuietSync = (bin, args, env, timeout = 2000) => {
  try {
    return execFileSync(bin, args, { env, timeout, killSignal: 'SIGKILL', maxBuffer: 16384, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    return null;
  }
};

function probePid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'dead';
  try { process.kill(pid, 0); return 'alive'; }
  catch (err) { return err?.code === 'EPERM' ? 'eperm' : 'dead'; }
}

function parseSystemdShow(stdout, unit) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  const raw = {};
  for (const line of stdout.split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) raw[line.slice(0, eq)] = line.slice(eq + 1);
  }
  const loadState = raw.LoadState || '';
  const activeState = raw.ActiveState || '';
  const subState = raw.SubState || '';
  const result = raw.Result || '';
  const rawPid = Number(raw.ExecMainPID);
  const pid = Number.isInteger(rawPid) && rawPid > 0 ? rawPid : 0;
  const execMainStatus = Number(raw.ExecMainStatus) || 0;
  const execMainCode = Number(raw.ExecMainCode) || 0;
  const startTimestampMonotonic = Number(raw.ExecMainStartTimestampMonotonic) || 0;
  const exitTimestampMonotonic = Number(raw.ExecMainExitTimestampMonotonic) || 0;

  let state = 'missing';
  let code = null;
  let signal = null;
  let reason = null;

  if (loadState !== 'not-found') {
    const hasExit = subState === 'exited' || activeState === 'failed'
      || (activeState === 'inactive' && (execMainCode > 0 || exitTimestampMonotonic > 0 || (result && result !== 'success')));
    if (hasExit) {
      state = 'exited';
      if (execMainCode === 1) code = execMainStatus;
      else if (execMainCode === 2 || execMainCode === 3) signal = SIGNAL_NAMES[execMainStatus] ?? `SIG${execMainStatus}`;
      else if (result === 'oom-kill') signal = 'SIGKILL';
      if (result && !NORMAL_SYSTEMD_RESULTS.has(result)) reason = result;
    } else if (activeState === 'active' || activeState === 'activating' || activeState === 'deactivating' || activeState === 'reloading') {
      state = 'running';
    }
  }

  return {
    unit,
    exists: loadState !== 'not-found',
    loadState,
    activeState,
    subState,
    result,
    pid,
    execMainStatus,
    execMainCode,
    startTimestampMonotonic,
    exitTimestampMonotonic,
    state,
    code,
    signal,
    reason,
  };
}

function buildSystemdEnvArgs(spawnEnv, explicitEnv) {
  const args = [];
  for (const [k, v] of Object.entries(spawnEnv)) {
    if (!k || k.includes('=') || k.includes('\0') || typeof v !== 'string' || v.includes('\0')) continue;
    const isExplicit = Boolean(explicitEnv && Object.hasOwn(explicitEnv, k));
    if (!isExplicit && !isAllowedSystemdEnvKey(k)) continue;
    args.push(`--setenv=${k}=${v}`);
  }
  return args;
}

/** Probe whether systemd-run --user transient .service units are operational on this host. */
export async function probeSystemdService({ systemdBin, processEnv = process.env } = {}) {
  if (process.platform !== 'linux') return null;
  const probe = async bins => {
    for (const bin of bins) {
      const ver = await runQuiet(bin, ['--version'], processEnv);
      if (!ver) continue;
      const version = Number(/^systemd (\d+)/.exec(ver.stdout)?.[1] ?? 0);
      if (await runQuiet(bin, ['--user', '--service-type=exec', '--quiet', '--wait', '--', '/bin/true'], processEnv)) {
        return { bin, version };
      }
    }
    return null;
  };
  if (systemdBin !== undefined) return probe(systemdBin ? [systemdBin] : []);
  return (serviceProbePromise ??= probe(['/usr/bin/systemd-run', 'systemd-run']));
}

export const probeSystemdScope = probeSystemdService;

/** Query transient systemd user service state and exit details. */
export async function inspectSystemdService(unit, { processEnv = process.env } = {}) {
  if (process.platform !== 'linux' || !unit) return null;
  const res = await runQuiet('systemctl', ['--user', 'show', unit, '-p', SYSTEMD_SHOW_PROPS], processEnv, 3000);
  return res ? parseSystemdShow(res.stdout, unit) : null;
}

/** Synchronously query transient systemd user service state (for constructor/list reconciliation). */
export function inspectSystemdServiceSync(unit, { processEnv = process.env } = {}) {
  if (process.platform !== 'linux' || !unit) return null;
  const stdout = runQuietSync('systemctl', ['--user', 'show', unit, '-p', SYSTEMD_SHOW_PROPS], processEnv, 3000);
  return stdout !== null ? parseSystemdShow(stdout, unit) : null;
}

/** Stop and reset a transient systemd user service so exited/failed units leave zero residue. */
export async function cleanupSystemdService(unit, { processEnv = process.env } = {}) {
  if (process.platform !== 'linux' || !unit) return false;
  await runQuiet('systemctl', ['--user', 'stop', unit], processEnv, 3000);
  await runQuiet('systemctl', ['--user', 'reset-failed', unit], processEnv, 1500);
  return true;
}

/** Synchronously stop and reset a transient systemd user service. */
export function cleanupSystemdServiceSync(unit, { processEnv = process.env } = {}) {
  if (process.platform !== 'linux' || !unit) return false;
  runQuietSync('systemctl', ['--user', 'stop', unit], processEnv, 3000);
  runQuietSync('systemctl', ['--user', 'reset-failed', unit], processEnv, 1500);
  return true;
}

function killDirect(pid, child) {
  if (windows && child) {
    try { child.kill(); } catch { /* already exited */ }
    return;
  }
  if (!windows) {
    try { process.kill(-pid, 'SIGKILL'); } catch { /* no process group */ }
  }
  try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
}

const killOptions = { windowsHide: true, timeout: 5000, stdio: 'ignore' };

export async function killProcessTree(pid, { unit, processEnv, child } = {}) {
  const hasPid = Number.isInteger(pid) && pid > 0;
  if (hasPid && windows) {
    // Register before closing stdin: an idle REPL may exit on EOF.
    const closed = child && child.exitCode === null && child.signalCode === null
      ? new Promise(resolve => child.once('close', resolve)) : null;
    for (const pipe of child?.stdio ?? []) pipe?.destroy();
    try { await execFileAsync('taskkill', taskkillArgs(pid), killOptions); }
    catch { killDirect(pid, child); }
    if (closed) {
      const timeout = new AbortController();
      try {
        await Promise.race([closed, sleep(1500, undefined, { signal: timeout.signal })]);
        if (child.exitCode === null && child.signalCode === null) killDirect(pid, child);
      } finally { timeout.abort(); }
    } else if (!child) {
      for (let i = 0; i < 60 && probePid(pid) === 'alive'; i++) await sleep(25);
    }
    // ProcessWrap is released by libuv after the close callback returns.
    await nextTurn();
  } else if (hasPid) killDirect(pid);
  if (unit) await cleanupSystemdService(unit, { processEnv });
  return Boolean(hasPid || unit);
}

export function killProcessTreeSync(pid, { unit, processEnv, child } = {}) {
  const hasPid = Number.isInteger(pid) && pid > 0;
  if (hasPid && windows) {
    try { execFileSync('taskkill', taskkillArgs(pid), killOptions); }
    catch { killDirect(pid, child); }
  } else if (hasPid) killDirect(pid);
  if (unit) cleanupSystemdServiceSync(unit, { processEnv });
  return Boolean(hasPid || unit);
}

export function buildDiagnostic(reason, finalBytes, maxLogBytes, timeoutMs) {
  if (reason === 'log_limit_exceeded') return `Process terminated: log exceeded maxLogBytes (${finalBytes} > ${maxLogBytes})`;
  if (reason === 'timeout') return `Process timed out after ${timeoutMs}ms`;
  if (reason === 'aborted') return 'Process cancelled';
  return null;
}

/** Spawn a shell command via transient systemd .service (survives reload) or direct spawn fallback. */
export async function runProcess({
  script, command, args: argv = [], stdin, cwd = process.cwd(), env, logPath, stdinPath, jobId, stateDir,
  maxLogBytes = DEFAULT_MAX_LOG_BYTES, timeoutMs, signal, useScope = true, loginShell = true, systemdBin,
} = {}) {
  if (command === undefined) {
    if (typeof script !== 'string') throw new TypeError('script must be a string');
  } else if (script !== undefined || typeof command !== 'string' || !command || !Array.isArray(argv) || argv.some(a => typeof a !== 'string')) {
    throw new TypeError('pass script or command with string args');
  }
  if (!Number.isFinite(maxLogBytes) || maxLogBytes < 0) throw new TypeError('maxLogBytes must be non-negative');
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) throw new TypeError('timeoutMs must be >= 0');
  if (!(await stat(cwd).catch(() => null))?.isDirectory()) throw new Error(`WORKSPACE_CWD_NOT_FOUND: ${cwd}`);
  signal?.throwIfAborted();

  const resolvedLog = logPath ?? join(tmpdir(), `wse-${randomUUID().slice(0, 8)}.log`);
  await mkdir(dirname(resolvedLog), { recursive: true });
  const spawnEnv = buildChildEnv(process.env, env, stateDir);
  const service = useScope ? await probeSystemdService({ systemdBin, processEnv: spawnEnv }) : null;
  signal?.throwIfAborted();

  const { bin: shellBin, args: shellArgs, fileSource } = command === undefined
    ? shellSpec(script, loginShell, spawnEnv.PATH) : { bin: command, args: argv };
  const startedAt = performance.now();

  if (service) {
    const tag = jobId ?? randomUUID().slice(0, 8);
    const unit = `wse-${tag}.service`;
    const hasNonEmptyStdin = typeof stdin === 'string' && stdin.length > 0;
    const resolvedStdin = hasNonEmptyStdin ? (stdinPath ?? join(dirname(resolvedLog), `.stdin-${tag}`)) : null;

    const logHandle = await open(resolvedLog, 'w', privateMode);
    await logHandle.close().catch(() => {});
    if (resolvedStdin) {
      await writeFile(resolvedStdin, stdin, { mode: 0o600 });
      await chmod(resolvedStdin, 0o600);
    }

    const args = [
      '--user', `--unit=${unit}`, '--service-type=exec', '--quiet',
      ...(service.version >= 254 ? ['--expand-environment=no'] : []),
      '-p', 'RemainAfterExit=yes',
      '-p', 'KillMode=control-group',
      '-p', 'KillSignal=SIGKILL',
      ...(timeoutMs > 0 && timeoutMs <= MAX_SYSTEMD_RUNTIME_MS ? ['-p', `RuntimeMaxSec=${Math.max(1, Math.round(timeoutMs))}ms`] : []),
      '-p', `WorkingDirectory=${cwd}`,
      '-p', `StandardOutput=file:${resolvedLog}`,
      '-p', `StandardError=file:${resolvedLog}`,
      ...(resolvedStdin ? ['-p', `StandardInput=file:${resolvedStdin}`] : []),
      ...buildSystemdEnvArgs(spawnEnv, env),
      '--', shellBin, ...shellArgs,
    ];

    let initialInfo;
    try {
      await execFileAsync(service.bin, args, { env: spawnEnv, timeout: 10000, maxBuffer: 64 * 1024 });
      initialInfo = await inspectSystemdService(unit, { processEnv: spawnEnv });
    } catch (err) {
      initialInfo = await inspectSystemdService(unit, { processEnv: spawnEnv });
      if (!initialInfo || initialInfo.state === 'missing') {
        await cleanupSystemdService(unit, { processEnv: spawnEnv });
        if (resolvedStdin) await unlink(resolvedStdin).catch(() => {});
        throw err;
      }
    }

    let pid = initialInfo?.pid ?? 0;
    let settled = false, detached = false, stopReason = null, stopPromise, timeoutTimer, pollTimer, watcher, polling = false, pollTick = 0, finalBytes = 0;

    const getLogSize = () => {
      try { return statSync(resolvedLog).size; } catch { return finalBytes; }
    };

    let resolveDone;
    const done = new Promise(resolve => { resolveDone = resolve; });

    const clearWatchers = () => {
      clearTimeout(timeoutTimer);
      clearInterval(pollTimer);
      watcher?.close();
      signal?.removeEventListener('abort', onAbort);
    };

    const finishService = async info => {
      if (settled || detached) return;
      settled = true;
      clearWatchers();
      if (!stopReason) await cleanupSystemdService(unit, { processEnv: spawnEnv });
      if (resolvedStdin) await unlink(resolvedStdin).catch(() => {});
      finalBytes = getLogSize();
      const logLimitExceeded = stopReason === 'log_limit_exceeded' || finalBytes > maxLogBytes;
      const reason = stopReason ?? (logLimitExceeded ? 'log_limit_exceeded' : (info?.reason ?? null));
      const exitCode = stopReason ? null : (info?.state === 'exited' ? info.code : null);
      const exitSignal = stopReason ? 'SIGKILL' : (info?.state === 'exited' ? info.signal : null);
      resolveDone({
        code: exitCode,
        signal: exitSignal,
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        logPath: resolvedLog,
        logBytes: finalBytes,
        logLimitExceeded,
        reason,
        diagnostic: buildDiagnostic(reason, finalBytes, maxLogBytes, timeoutMs),
        scoped: true,
        backend: 'systemd-service',
      });
    };

    const cancel = (why = 'aborted') => {
      if (settled || detached) return Promise.resolve(true);
      if (!stopReason) {
        stopReason = why;
        stopPromise = killProcessTree(pid, { unit, processEnv: spawnEnv }).finally(() => finishService(null));
      }
      return stopPromise;
    };

    const detach = () => {
      if (settled || detached) return;
      detached = true;
      clearWatchers();
      resolveDone({ detached: true });
    };

    const onAbort = () => { cancel('aborted'); };
    signal?.addEventListener('abort', onAbort, { once: true });

    if (signal?.aborted) {
      cancel('aborted');
    } else if (initialInfo && (initialInfo.state === 'exited' || (initialInfo.state === 'missing' && probePid(pid) === 'dead'))) {
      queueMicrotask(() => { finishService(initialInfo); });
    } else {
      if (timeoutMs > 0) (timeoutTimer = setTimeout(() => cancel('timeout'), timeoutMs)).unref();
      const checkLogLimit = () => { if (!settled && !detached && !stopReason && getLogSize() > maxLogBytes) cancel('log_limit_exceeded'); };
      const pollCheck = () => {
        checkLogLimit();
        if (settled || detached || stopReason || polling) return;
        pollTick++;
        if (pid > 0 && probePid(pid) !== 'dead' && pollTick % 15 !== 0) return;
        polling = true;
        inspectSystemdService(unit, { processEnv: spawnEnv })
          .then(info => {
            if (settled || detached || stopReason) return;
            if (info?.pid > 0) pid = info.pid;
            if (!info || info.state === 'exited' || (info.state === 'missing' && probePid(pid) === 'dead')) {
              return finishService(info);
            }
          })
          .finally(() => { polling = false; });
      };
      try { (watcher = watch(resolvedLog, { persistent: false }, checkLogLimit)).on('error', () => {}); } catch { /* poll handles it */ }
      (pollTimer = setInterval(pollCheck, 35)).unref();
    }

    return {
      pid, unit, backend: 'systemd-service',
      ...(resolvedStdin ? { stdinPath: resolvedStdin } : {}),
      logPath: resolvedLog, done, cancel, detach, getLogSize,
    };
  }

  // Direct spawn fallback (useScope: false, non-Linux, or systemd unavailable)
  const logHandle = await open(resolvedLog, 'w', privateMode);
  let child, scriptPath;
  const closeFiles = async () => {
    await logHandle.close().catch(() => {});
    if (scriptPath) await unlink(scriptPath).catch(() => {});
  };
  try {
    if (fileSource) {
      scriptPath = resolve(dirname(resolvedLog), `.wse-${randomUUID()}.ps1`);
      await writeFile(scriptPath, fileSource, { flag: 'wx' });
      shellArgs.push('-File', scriptPath);
    }
    signal?.throwIfAborted();
    const hasStdin = stdin !== undefined && stdin !== null;
    // Windows PowerShell 5.1 exits silently with empty output under DETACHED_PROCESS.
    const detached = !windows || (Boolean(jobId) && !/^powershell(?:\.exe)?$/i.test(shellBin));
    child = spawn(shellBin, shellArgs, {
      cwd, env: spawnEnv, stdio: [hasStdin ? 'pipe' : 'ignore', logHandle.fd, logHandle.fd],
      detached, windowsHide: true,
    });
    if (hasStdin && child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(stdin); }
  } catch (err) {
    await closeFiles();
    throw err;
  }

  let settled = false, stopReason = null, stopPromise, timeoutTimer, pollTimer, watcher, finalBytes = 0, fdClosed = false;
  const getLogSize = () => {
    if (!fdClosed) { try { return fstatSync(logHandle.fd).size; } catch { /* fall through */ } }
    try { return statSync(resolvedLog).size; } catch { return finalBytes; }
  };
  const cancel = (why = 'aborted') => {
    if (settled) return Promise.resolve(true);
    if (!stopReason) { stopReason = why; stopPromise = killProcessTree(child.pid, { child }); }
    return stopPromise;
  };
  const onAbort = () => { cancel('aborted'); };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (timeoutMs > 0) (timeoutTimer = setTimeout(() => cancel('timeout'), timeoutMs)).unref();

  const checkLogLimit = () => { if (!settled && !stopReason && getLogSize() > maxLogBytes) cancel('log_limit_exceeded'); };
  try { (watcher = watch(resolvedLog, { persistent: false }, checkLogLimit)).on('error', () => {}); } catch { /* poll handles it */ }
  (pollTimer = setInterval(checkLogLimit, 35)).unref();

  const cleanup = async () => {
    clearTimeout(timeoutTimer);
    clearInterval(pollTimer);
    watcher?.close();
    signal?.removeEventListener('abort', onAbort);
    finalBytes = getLogSize();
    fdClosed = true;
    await closeFiles();
  };

  const done = new Promise((resolve, reject) => {
    child.once('error', async err => { if (settled) return; settled = true; await cleanup(); reject(err); });
    // Resolve on main process 'exit' (not 'close') so orphaned children holding logFd never hang.
    child.once('exit', async (code, exitSignal) => {
      if (settled) return;
      settled = true;
      if (stopPromise) await stopPromise.catch(() => {});
      await cleanup();
      const logLimitExceeded = stopReason === 'log_limit_exceeded' || finalBytes > maxLogBytes;
      const reason = stopReason ?? (logLimitExceeded ? 'log_limit_exceeded' : null);
      resolve({
        code: stopReason ? null : code, signal: stopReason ? 'SIGKILL' : exitSignal, durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        logPath: resolvedLog, logBytes: finalBytes, logLimitExceeded, reason,
        diagnostic: buildDiagnostic(reason, finalBytes, maxLogBytes, timeoutMs),
        scoped: false, backend: 'spawn',
      });
    });
  });

  if (signal?.aborted) cancel('aborted');
  return {
    pid: child.pid, unit: null, backend: 'spawn', logPath: resolvedLog, done, cancel, getLogSize,
    detach: () => {}, unref: () => child.unref(),
  };
}

/** Read a head+tail byte-bounded view of logPath without loading huge logs into memory. */
export async function readLogView(logPath, maxBytes = 10 * 1024, opts = {}) {
  const st = await stat(logPath).catch(err => { if (err?.code === 'ENOENT') return null; throw err; });
  if (!st) return { text: '', truncated: false, bytes: 0, totalBytes: 0 };
  if (!(maxBytes > 0)) return { text: '', truncated: st.size > 0, bytes: 0, totalBytes: st.size };
  if (st.size <= Math.max(256 * 1024, maxBytes * 4)) {
    const decoded = decodeLogBuffer(await readFile(logPath));
    return {
      ...trimHeadTailBytes(decoded.text, maxBytes, opts),
      totalBytes: st.size,
      ...(decoded.encoding !== 'utf-8' ? { encoding: decoded.encoding } : {}),
    };
  }
  const chunkCap = Math.max(4096, maxBytes * 2);
  const headLen = Math.min(st.size, chunkCap), tailLen = Math.min(st.size - headLen, chunkCap);
  const headBuf = Buffer.allocUnsafe(headLen), tailBuf = Buffer.allocUnsafe(tailLen);
  const h = await open(logPath, 'r');
  try { await h.read(headBuf, 0, headLen, 0); if (tailLen > 0) await h.read(tailBuf, 0, tailLen, st.size - tailLen); }
  finally { await h.close(); }
  let skip = 0;
  while (skip < tailBuf.length && skip < 3 && (tailBuf[skip] & 0xC0) === 0x80) skip++;
  const headDec = decodeLogBuffer(headBuf);
  const tailDec = headDec.encoding === 'gb18030'
    ? { text: GB18030_LOSSY.decode(tailBuf), encoding: 'gb18030' }
    : decodeLogBuffer(tailBuf.subarray(skip));
  const headText = headDec.text, tailText = tailDec.text;
  const encoding = headDec.encoding === 'gb18030' || tailDec.encoding === 'gb18030' ? 'gb18030' : 'utf-8';
  const gapBytes = Math.max(0, st.size - utf8ByteLength(headText) - utf8ByteLength(tailText));
  return {
    ...trimHeadTailBytes(`${headText}\n${tailText}`, maxBytes, {
      ...opts,
      marker: opts.marker ?? (({ omittedBytes }) => `\n[… ${gapBytes + Math.max(0, omittedBytes - 1)} bytes omitted …]\n`),
    }),
    totalBytes: st.size,
    ...(encoding !== 'utf-8' ? { encoding } : {}),
  };
}
