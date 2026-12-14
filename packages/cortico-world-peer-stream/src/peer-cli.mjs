#!/usr/bin/env node
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertLoopbackUrl,
  assertNonEmptyToken,
  readTokenFile,
  redactSecrets,
} from './auth.mjs';

const DEFAULT_URL = 'http://127.0.0.1:7811';
const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled', 'blocked']);
const BOOLEAN_FLAGS = new Set(['compact', 'help', 'all', 'awaiting-async']);
function cliError(code, message) {
  return Object.assign(new Error(message), { code });
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const opts = { refs: [], acceptance: [], artifacts: [] };
  const positionals = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    const key = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
    if (eqIdx < 0 && BOOLEAN_FLAGS.has(key)) {
      opts[key] = true;
      continue;
    }
    const nextVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : rest[++i];
    if (nextVal === undefined) {
      throw cliError('INVALID_ARGS', `Missing value for --${key}`);
    }
    if (key === 'ref') {
      opts.refs.push(nextVal);
    } else if (key === 'refs') {
      opts.refs.push(...nextVal.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (key === 'acceptance') {
      opts.acceptance.push(nextVal);
    } else if (key === 'artifact') {
      opts.artifacts.push(nextVal);
    } else if (key === 'artifacts') {
      opts.artifacts.push(...nextVal.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (BOOLEAN_FLAGS.has(key)) {
      opts[key] = nextVal !== 'false' && nextVal !== '0';
    } else {
      opts[key] = nextVal;
    }
  }
  return { command, opts, positionals };
}

export function parseDotEnv(content) {
  const vars = {};
  for (const rawLine of String(content ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eqIdx + 1).trim();
    if (val.startsWith('"') || val.startsWith("'")) {
      const quote = val[0];
      let endIdx = -1;
      for (let i = 1; i < val.length; i += 1) {
        if (quote === '"' && val[i] === '\\') {
          i += 1;
          continue;
        }
        if (val[i] === quote) {
          endIdx = i;
          break;
        }
      }
      if (endIdx >= 1) {
        const trailing = val.slice(endIdx + 1).trim();
        if (!trailing || trailing.startsWith('#')) {
          val = val.slice(1, endIdx);
          if (quote === '"') {
            val = val.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
          }
        }
      }
    } else {
      const hashIdx = val.search(/\s+#/);
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    vars[key] = val;
  }
  return vars;
}

function readEnvFileVars(envFilePath) {
  let st;
  try {
    st = statSync(envFilePath);
  } catch (error) {
    throw cliError('INVALID_ENV_FILE', `Cannot read env file ${envFilePath}: ${error.message}`);
  }
  if (!st.isFile()) {
    throw cliError('INVALID_ENV_FILE', `env path is not a regular file: ${envFilePath}`);
  }
  return parseDotEnv(readFileSync(envFilePath, 'utf8'));
}

function getDefaultWorkersFile(env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(home, '.config', 'cortico-peer', 'workers.json');
}

function readWorkersRegistry(opts, env) {
  const filePath = opts['workers-file'] || env.PEER_WORKERS_FILE || getDefaultWorkersFile(env);
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw cliError('INVALID_WORKERS_FILE', `Cannot read workers file ${filePath}: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw cliError('INVALID_WORKERS_FILE', `Invalid JSON in workers file ${filePath}: ${error.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.workers || typeof parsed.workers !== 'object' || Array.isArray(parsed.workers)) {
    throw cliError('INVALID_WORKERS_FILE', `Workers file ${filePath} must contain a "workers" object`);
  }
  return { filePath, workers: parsed.workers };
}

function lookupWorkerEntry(workers, name) {
  const target = String(name ?? '').trim().toLowerCase();
  if (!target) {
    throw cliError('INVALID_ARGS', '--worker must be non-empty');
  }
  for (const [key, entry] of Object.entries(workers)) {
    if (!entry || typeof entry !== 'object') continue;
    if (key.toLowerCase() === target) return { key, entry };
    if (Array.isArray(entry.aliases) && entry.aliases.some((a) => typeof a === 'string' && a.trim().toLowerCase() === target)) {
      return { key, entry };
    }
  }
  throw cliError('WORKER_NOT_FOUND', `Worker alias not found: ${name}`);
}

function resolveWorkerConfig(entry, opts, env, dotEnv, secrets) {
  let token = '';
  const tokenFile = opts['token-file']
    || entry?.tokenFile
    || env.PEER_STREAM_TOKEN_FILE
    || dotEnv.PEER_STREAM_TOKEN_FILE
    || '';
  if (tokenFile) {
    token = readTokenFile(tokenFile, { requirePrivateMode: true });
  } else if (opts['env-file'] || env.PEER_STREAM_ENV_FILE) {
    token = assertNonEmptyToken(dotEnv.PEER_STREAM_TOKEN || '', `PEER_STREAM_TOKEN in ${opts['env-file'] || env.PEER_STREAM_ENV_FILE}`);
  } else {
    token = assertNonEmptyToken(env.PEER_STREAM_TOKEN || '', 'PEER_STREAM_TOKEN');
  }
  secrets.push(token);

  const rawUrl = opts.url || entry?.url || env.PEER_STREAM_URL || dotEnv.PEER_STREAM_URL || DEFAULT_URL;
  const baseUrl = assertLoopbackUrl(rawUrl, 'peer-stream URL');
  return { token, baseUrl, secrets };
}

function resolveCliConfig(opts, env) {
  const envFile = opts['env-file'] || env.PEER_STREAM_ENV_FILE || '';
  const dotEnv = envFile ? readEnvFileVars(envFile) : {};
  const secrets = [];
  for (const k of ['PEER_STREAM_TOKEN', 'PEER_CALLBACK_TOKEN']) {
    if (typeof dotEnv[k] === 'string' && dotEnv[k].trim()) secrets.push(dotEnv[k].trim());
  }

  let workerEntry = null;
  if (opts.worker !== undefined) {
    const { workers } = readWorkersRegistry(opts, env);
    workerEntry = lookupWorkerEntry(workers, opts.worker).entry;
  }

  return resolveWorkerConfig(workerEntry, opts, env, dotEnv, secrets);
}

function readOptionalInt(raw, name) {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) {
    throw cliError('INVALID_ARGS', `--${name} must be an integer`);
  }
  return n;
}

function readPositiveNumber(raw, name, fallback) {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw cliError('INVALID_ARGS', `--${name} must be a positive number`);
  }
  return n;
}

export function isDirectCliExecution(argv1, metaUrl = import.meta.url) {
  if (!argv1) return false;
  const resolveReal = (target) => {
    try {
      return realpathSync(target);
    } catch {
      return resolve(target);
    }
  };
  try {
    return resolveReal(argv1) === resolveReal(fileURLToPath(metaUrl));
  } catch {
    return resolve(argv1) === fileURLToPath(metaUrl);
  }
}

export function formatCompactStatus(data) {
  const active = data.activeTask;
  const taskId = data.activeTaskId || 'idle';
  const baseStatus = active ? active.status : 'idle';
  let status = baseStatus;
  if (data.needsContinue) {
    status = `${baseStatus}(needs_continue)`;
  } else if (baseStatus === 'running' && (data.awaitingAsync || active?.awaitingAsync)) {
    status = 'running(awaiting_async)';
  }
  const phase = data.runPhase?.state || 'unknown';
  const hop = active ? `${active.hop}/${active.maxHops}` : '-';
  const epoch = data.epoch ?? 0;
  const assignmentRev = active?.assignmentRev ?? data.assignmentRev ?? 0;
  const lastReportSeq = active?.lastReportSeq ?? data.lastReportSeq ?? 0;
  const unreadSteers = data.unreadSteerCount ?? 0;
  const idleWhileRunningMs = data.idleWhileRunningMs ?? 0;
  const extras = [];
  if (Number.isSafeInteger(data.runPhase?.round)) {
    extras.push(`round=${data.runPhase.round}`);
  }
  if (typeof data.runPhase?.enteredAt === 'string') {
    const enteredMs = Date.parse(data.runPhase.enteredAt);
    if (Number.isFinite(enteredMs)) {
      const ageSec = Math.max(0, Math.round((Date.now() - enteredMs) / 1000));
      extras.push(`phaseAge=${ageSec}s`);
    }
  }
  if (Array.isArray(data.runPhase?.running) && data.runPhase.running.length > 0) {
    extras.push(`running=${data.runPhase.running.join(',')}`);
  }
  if (active?.lastReportStatus === 'progress') {
    extras.push('lastReport=progress');
  }
  extras.push(`assignmentRev=${assignmentRev}`);
  extras.push(`lastReportSeq=${lastReportSeq}`);
  const suffix = extras.length > 0 ? ` ${extras.join(' ')}` : '';
  return `task=${taskId} status=${status} phase=${phase} hop=${hop} epoch=${epoch} unreadSteers=${unreadSteers} idleWhileRunningMs=${idleWhileRunningMs}${suffix}`;
}

function formatCompactAction(data) {
  const task = data.task || {};
  const taskId = task.taskId || 'unknown';
  const status = task.status || 'unknown';
  const epoch = task.epoch ?? data.epoch ?? 0;
  const hop = task.hop !== undefined && task.maxHops !== undefined ? `${task.hop}/${task.maxHops}` : '-';
  const trigger = data.trigger ?? 'none';
  const alreadyTerminal = Boolean(data.alreadyTerminal);
  return `ok=${Boolean(data.ok)} task=${taskId} status=${status} epoch=${epoch} hop=${hop} trigger=${trigger} alreadyTerminal=${alreadyTerminal}`;
}
async function requestJson(endpoint, { method = 'GET', token, body, timeoutMs = 15000 }) {
  const res = await fetch(endpoint, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json; charset=utf-8' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await res.text();
  let data;
  try {
    data = raw ? JSON.parse(raw) : { ok: res.ok };
  } catch {
    data = { ok: res.ok, status: res.status, raw };
  }
  return { res, data };
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function resolveAutoExpectedEpoch({ command, taskId, baseUrl, token, timeoutMs }) {
  const statusUrl = new URL('/v1/status', baseUrl);
  const { res, data } = await requestJson(statusUrl, { method: 'GET', token, timeoutMs });
  if (!res.ok) {
    throw cliError(data?.error || 'STATUS_FAILED', data?.message || `Failed to fetch status (HTTP ${res.status})`);
  }
  const active = data.activeTask ?? null;
  if (command === 'dispatch') {
    if (active !== null) {
      throw cliError('WORKER_BUSY', `Worker is busy running task ${active.taskId || data.activeTaskId || 'unknown'} (status=${active.status || 'running'})`);
    }
    return data.epoch ?? 0;
  }
  if (active === null) {
    throw cliError('NO_ACTIVE_TASK', `Cannot ${command} with --expected-epoch auto: worker is idle`);
  }
  const activeId = active.taskId || data.activeTaskId || '';
  if (taskId && activeId && activeId !== taskId) {
    throw cliError('TASK_MISMATCH', `Active task is ${activeId}, does not match --task-id ${taskId}`);
  }
  return data.epoch ?? active.epoch ?? 0;
}

export async function runCli(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const secretsToRedact = [];
  const writeLine = (stream, text) => {
    stream.write(redactSecrets(text, secretsToRedact) + '\n');
  };
  const writeOut = (stream, payload) => {
    writeLine(stream, JSON.stringify(payload));
  };

  try {
    const { command, opts, positionals } = parseArgs(argv);
    if (!command || opts.help || !['status', 'peers', 'dispatch', 'steer', 'cancel', 'wait', 'report'].includes(command)) {
      throw cliError(
        'USAGE',
        'Usage: peer-cli.mjs <status|peers|dispatch|steer|cancel|wait|report> [--worker ALIAS] [--workers-file FILE] [--all] [--compact] [--task-id ID] [--text TEXT | --text-file FILE] [--goal TEXT] [--acceptance ITEM] [--expected-epoch N|auto] [--expected-rev N] [--assignment-rev N] [--epoch N] [--hop N] [--max-hops N] [--report-seq N] [--status STATUS] [--summary TEXT] [--ref REF] [--workdir DIR] [--timeout SEC] [--poll-ms MS] [--url URL] [--token-file FILE] [--env-file FILE]',
      );
    }

    const timeoutMs = readOptionalInt(opts['timeout-ms'], 'timeout-ms') ?? 15000;

    if (command === 'peers' || (command === 'status' && opts.all)) {
      const { workers } = readWorkersRegistry(opts, env);
      const entries = Object.entries(workers);
      const envFile = opts['env-file'] || env.PEER_STREAM_ENV_FILE || '';
      const dotEnv = envFile ? readEnvFileVars(envFile) : {};
      const results = await Promise.all(entries.map(async ([key, entry]) => {
        try {
          const localSecrets = [];
          const { token, baseUrl } = resolveWorkerConfig(entry, {}, env, dotEnv, localSecrets);
          secretsToRedact.push(...localSecrets);
          const statusUrl = new URL('/v1/status', baseUrl);
          const { res, data } = await requestJson(statusUrl, { method: 'GET', token, timeoutMs });
          if (!res.ok) {
            const errCode = data?.error || `HTTP_${res.status}`;
            return `[${key}] offline error=${errCode}`;
          }
          return `[${key}] ${formatCompactStatus(data)}`;
        } catch (error) {
          const isTimeout = error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR';
          const errLabel = isTimeout
            ? 'REQUEST_TIMEOUT'
            : (typeof error?.code === 'string' && error.code ? error.code : (error?.message || 'ERROR'));
          return `[${key}] offline error=${errLabel}`;
        }
      }));
      for (const line of results) {
        writeLine(stdout, line);
      }
      return 0;
    }

    const { token, baseUrl, secrets } = resolveCliConfig(opts, env);
    secretsToRedact.push(...secrets);

    if (command === 'wait') {
      const timeoutSec = readPositiveNumber(opts.timeout, 'timeout', 60);
      const pollMs = readOptionalInt(opts['poll-ms'], 'poll-ms') ?? 250;
      if (pollMs < 10 || pollMs > 10000) {
        throw cliError('INVALID_ARGS', '--poll-ms must be in 10..10000');
      }
      const deadline = Date.now() + Math.round(timeoutSec * 1000);
      let targetId = opts['task-id'] || opts.task || positionals[0] || '';
      const statusUrl = new URL('/v1/status', baseUrl);

      while (true) {
        const remainingMs = Math.max(100, deadline - Date.now());
        const { res, data } = await requestJson(statusUrl, {
          method: 'GET',
          token,
          timeoutMs: Math.min(timeoutMs, remainingMs),
        });
        if (!res.ok) {
          writeOut(stderr, { ok: false, httpStatus: res.status, ...data });
          return 1;
        }
        if (!targetId) {
          targetId = data.activeTaskId || '';
          if (!targetId) {
            writeOut(stderr, { ok: false, error: 'NO_ACTIVE_TASK', message: 'No taskId specified and no activeTaskId running' });
            return 1;
          }
        }
        const task = data.tasks?.[targetId] ?? (data.activeTask?.taskId === targetId ? data.activeTask : null);
        if (!task) {
          writeOut(stderr, { ok: false, error: 'TASK_NOT_FOUND', taskId: targetId, message: `Task not found: ${targetId}` });
          return 1;
        }
        if (TERMINAL_STATUSES.has(task.status)) {
          writeOut(stdout, {
            ok: true,
            reason: 'terminal',
            taskId: task.taskId,
            status: task.status,
            assignmentRev: task.assignmentRev ?? data.assignmentRev ?? 0,
            epoch: task.epoch ?? data.epoch ?? 0,
            hop: task.hop,
            maxHops: task.maxHops,
            lastReportSeq: task.lastReportSeq ?? data.lastReportSeq ?? 0,
            needsContinue: false,
            unreadSteerCount: 0,
            idleWhileRunningMs: 0,
            task,
          });
          return 0;
        }
        if (data.activeTaskId === task.taskId && data.needsContinue === true) {
          writeOut(stdout, {
            ok: true,
            reason: 'needs_continue',
            taskId: task.taskId,
            status: task.status,
            assignmentRev: task.assignmentRev ?? data.assignmentRev ?? 0,
            epoch: task.epoch ?? data.epoch ?? 0,
            hop: task.hop,
            maxHops: task.maxHops,
            lastReportSeq: task.lastReportSeq ?? data.lastReportSeq ?? 0,
            needsContinue: true,
            unreadSteerCount: data.unreadSteerCount ?? 0,
            idleWhileRunningMs: data.idleWhileRunningMs ?? 0,
            task,
          });
          return 0;
        }
        const leftMs = deadline - Date.now();
        if (leftMs <= 0) {
          writeOut(stderr, {
            ok: false,
            error: 'WAIT_TIMEOUT',
            taskId: targetId,
            timeoutSec,
            status: task.status,
            assignmentRev: task.assignmentRev ?? data.assignmentRev ?? 0,
            hop: task.hop,
            maxHops: task.maxHops,
            epoch: task.epoch ?? data.epoch ?? 0,
            lastReportSeq: task.lastReportSeq ?? data.lastReportSeq ?? 0,
            unreadSteerCount: data.unreadSteerCount ?? 0,
            idleWhileRunningMs: data.idleWhileRunningMs ?? 0,
            message: `Timed out waiting ${timeoutSec}s for task ${targetId}`,
          });
          return 1;
        }
        await sleep(Math.min(pollMs, leftMs));
      }
    }

    let method = 'GET';
    let path = '/v1/status';
    let body;

    if (command === 'dispatch' || command === 'steer') {
      method = 'POST';
      path = '/v1/tasks';
      if (opts['text-file'] !== undefined && opts.text !== undefined) {
        throw cliError('INVALID_ARGS', 'Cannot specify both --text and --text-file');
      }
      const taskId = opts['task-id'] || opts.task || positionals[0];
      const text = opts['text-file']
        ? readFileSync(opts['text-file'], 'utf8')
        : (opts.text ?? positionals[1]);
      const hop = readOptionalInt(opts.hop, 'hop');
      const maxHops = readOptionalInt(opts['max-hops'], 'max-hops');
      const expectedEpoch = opts['expected-epoch'] === 'auto'
        ? await resolveAutoExpectedEpoch({ command, taskId, baseUrl, token, timeoutMs })
        : readOptionalInt(opts['expected-epoch'], 'expected-epoch');
      const expectedAssignmentRev = readOptionalInt(
        opts['expected-rev'] ?? opts['expected-assignment-rev'],
        'expected-rev',
      );
      body = {
        taskId,
        kind: command,
        text,
        ...(hop !== undefined ? { hop } : {}),
        ...(maxHops !== undefined ? { maxHops } : {}),
        ...(expectedEpoch !== undefined ? { expectedEpoch } : {}),
        ...(expectedAssignmentRev !== undefined ? { expectedAssignmentRev } : {}),
        ...(opts.goal !== undefined ? { goal: opts.goal } : {}),
        ...(opts.acceptance.length ? { acceptance: opts.acceptance } : {}),
        ...(opts.refs.length ? { refs: opts.refs } : {}),
        ...(opts.workdir ? { workdir: opts.workdir } : {}),
      };
    } else if (command === 'cancel') {
      method = 'POST';
      path = '/v1/cancel';
      const taskId = opts['task-id'] || opts.task || positionals[0];
      const text = opts.text ?? opts.reason ?? positionals[1];
      const expectedEpoch = opts['expected-epoch'] === 'auto'
        ? await resolveAutoExpectedEpoch({ command, taskId, baseUrl, token, timeoutMs })
        : readOptionalInt(opts['expected-epoch'], 'expected-epoch');
      const expectedAssignmentRev = readOptionalInt(
        opts['expected-rev'] ?? opts['expected-assignment-rev'],
        'expected-rev',
      );
      body = {
        ...(taskId ? { taskId } : {}),
        ...(expectedEpoch !== undefined ? { expectedEpoch } : {}),
        ...(expectedAssignmentRev !== undefined ? { expectedAssignmentRev } : {}),
        ...(text ? { text } : {}),
      };
    } else if (command === 'report') {
      method = 'POST';
      path = '/v1/report';
      const taskId = opts['task-id'] || opts.task || positionals[0];
      const status = opts.status || positionals[1];
      const summary = opts['summary-file']
        ? readFileSync(opts['summary-file'], 'utf8')
        : (opts.summary ?? opts.text ?? positionals[2]);
      const assignmentRev = readOptionalInt(opts['assignment-rev'] ?? opts.rev, 'assignment-rev');
      const epoch = readOptionalInt(opts.epoch, 'epoch');
      const hop = readOptionalInt(opts.hop, 'hop');
      const reportSeq = readOptionalInt(opts['report-seq'] ?? opts.seq, 'report-seq');
      body = {
        taskId,
        status,
        summary,
        ...(assignmentRev !== undefined ? { assignmentRev } : {}),
        ...(epoch !== undefined ? { epoch } : {}),
        ...(hop !== undefined ? { hop } : {}),
        ...(reportSeq !== undefined ? { reportSeq } : {}),
        ...(opts.artifacts.length ? { artifacts: opts.artifacts } : {}),
        ...(opts['next-suggested-action'] !== undefined ? { nextSuggestedAction: opts['next-suggested-action'] } : {}),
        ...(opts['awaiting-async'] !== undefined ? { awaitingAsync: Boolean(opts['awaiting-async']) } : {}),
      };
    }

    const endpoint = new URL(path, baseUrl);
    const { res, data } = await requestJson(endpoint, { method, token, body, timeoutMs });

    if (!res.ok) {
      writeOut(stderr, { ok: false, httpStatus: res.status, ...data });
      return 1;
    }
    if (command === 'status' && opts.compact) {
      writeLine(stdout, formatCompactStatus(data));
      return 0;
    }
    if ((command === 'dispatch' || command === 'steer' || command === 'cancel') && opts.compact) {
      writeLine(stdout, formatCompactAction(data));
      return 0;
    }
    if (command === 'report' && opts.compact) {
      writeLine(
        stdout,
        `ok=${Boolean(data.ok)} idempotent=${Boolean(data.idempotent)} task=${data.taskId || 'unknown'} status=${data.status || 'unknown'} assignmentRev=${data.assignmentRev ?? 0} epoch=${data.epoch ?? 0} hop=${data.hop ?? 0} reportSeq=${data.reportSeq ?? data.seq ?? 0}`,
      );
      return 0;
    }
    writeOut(stdout, data);
    return 0;
  } catch (error) {
    const isTimeout = error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR';
    const errorCode = isTimeout
      ? 'REQUEST_TIMEOUT'
      : (typeof error?.code === 'string' && error.code ? error.code : (error?.name || 'CLI_ERROR'));
    writeOut(stderr, {
      ok: false,
      error: errorCode,
      message: error instanceof Error ? error.message : String(error),
    });
    return 1;
  }
}

if (isDirectCliExecution(process.argv[1], import.meta.url)) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
