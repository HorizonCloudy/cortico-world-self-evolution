import { ensureSessionManager } from '../io/sessions.mjs';

const MAX_WAIT_SEC = 600;
const DEFAULT_WAIT_SEC = 120;
const LEGACY_READ_WAIT_SEC = 5;
const DEFAULT_TAIL_LINES = 80;
const DEFAULT_TAIL_BYTES = 16 * 1024;

const capAnchor = (line, max = 160) => (line.length <= max ? line : `${line.slice(0, max - 3)}...`);
const fmtDur = ms => (ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`);
const fmtSec = s => (s === 0 || s >= 1 ? `${Math.round(s * 10) / 10}s` : `${Math.round(s * 1000)}ms`);
const fmtSize = b => (b < 1024 ? `${b}B` : b < 1048576 ? `${(b / 1024).toFixed(1).replace(/\.0$/, '')}KB` : `${(b / 1048576).toFixed(1).replace(/\.0$/, '')}MB`);

function resolveWaitSec(action, wait, waitMs, until) {
  if (wait !== undefined && waitMs !== undefined) throw new TypeError('pass either wait or waitMs, not both');
  if (wait !== undefined) {
    if (typeof wait !== 'number' || !Number.isFinite(wait) || wait < 0 || wait > MAX_WAIT_SEC) throw new RangeError(`wait must be 0..${MAX_WAIT_SEC} seconds`);
    return wait;
  }
  if (waitMs !== undefined) {
    if (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs < 0) throw new RangeError('waitMs must be >= 0');
    return Math.min(MAX_WAIT_SEC, waitMs / 1000);
  }
  if (action === 'read') return until !== undefined ? DEFAULT_WAIT_SEC : LEGACY_READ_WAIT_SEC;
  return DEFAULT_WAIT_SEC;
}

function formatWaitHead(id, res, waitSec, until) {
  if (res.matched) {
    const pat = until.length > 48 ? `${until.slice(0, 45)}...` : until;
    const state = res.status === 'running' ? 'running' : `${res.status} exit=${res.code ?? res.signal ?? 'null'}`;
    return capAnchor(`JOB ${id} matched /${pat}/ (${state})`);
  }
  if (res.status === 'running') {
    const note = until !== undefined ? ', until unmatched' : '';
    return capAnchor(`JOB ${id} running (timeout ${fmtSec(waitSec)}${note})`);
  }
  const extra = res.reason ? `, ${res.reason}` : '';
  return capAnchor(`JOB ${id} ${res.status} exit=${res.code ?? res.signal ?? 'null'} (${fmtDur(res.durationMs)}${extra})`);
}

/** Follow, tail, feed stdin input, cancel, or list background commands and persistent sessions. */
export async function workspaceJob(args = {}, ctx = {}) {
  const signal = ctx?.signal;
  signal?.throwIfAborted();
  const jobManager = ctx?.jobManager;
  const sessionManager = ensureSessionManager(ctx);
  if (!jobManager && !sessionManager) throw new Error('WORKSPACE_JOBS_UNAVAILABLE');

  const rawAction = args.action;
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  const action = rawAction === 'read' ? 'wait' : (rawAction === 'status' ? (id ? 'tail' : 'list') : rawAction);
  if (!['wait', 'tail', 'cancel', 'list', 'input'].includes(action)) {
    throw new TypeError('action must be wait, tail, cancel, list, or input');
  }

  if (action === 'list') {
    const sessItems = sessionManager?.listSessions() ?? [];
    const items = [...(sessionManager?.listJobs() ?? []), ...(jobManager?.list() ?? [])];
    const runN = items.filter(j => j.status === 'running').length;
    const doneN = items.filter(j => j.status === 'done').length;
    const canN = items.length - runN - doneN;
    const sessNote = sessItems.length ? `, ${sessItems.length} session${sessItems.length === 1 ? '' : 's'}` : '';
    const head = capAnchor(`JOBS ${items.length} total (${runN} running, ${doneN} done${canN ? `, ${canN} cancelled` : ''}${sessNote})`);
    if (!items.length && !sessItems.length) return head;
    const sessRows = sessItems.slice(0, 25).map(s =>
      `session=${s.session}  ${s.activeJobId ? `running(${s.activeJobId})` : 'idle'}  pid=${s.pid}  cmds=${s.commands}${s.logPath ? `  log=${s.logPath}` : ''}`);
    const jobRows = items.slice(0, 50).map(j => (j.status === 'running'
      ? `${j.id}${j.session ? `(${j.session})` : ''}  running  pid=${j.pid}  elapsed=${fmtDur(j.elapsedMs)}  log=${j.logPath}`
      : `${j.id}${j.session ? `(${j.session})` : ''}  ${j.status}  exit=${j.code ?? j.signal ?? 'null'}  dur=${fmtDur(j.durationMs)}${j.reason ? ` (${j.reason})` : ''}  log=${j.logPath}`));
    return [head, ...sessRows, ...jobRows].join('\n');
  }

  if (!id) throw new TypeError(`id is required for ${action}`);
  const mgr = sessionManager?.hasTarget(id) ? sessionManager : jobManager;
  if (!mgr) throw new Error(`WORKSPACE_JOB_NOT_FOUND: ${id}`);

  const linesCount = args.lines ?? args.tailLines ?? DEFAULT_TAIL_LINES;
  if (!Number.isSafeInteger(linesCount) || linesCount < 1) throw new TypeError('lines must be a positive integer');
  const maxBytes = args.maxChars !== undefined ? args.maxChars : DEFAULT_TAIL_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TypeError('maxChars must be a positive integer');

  if (action === 'cancel') {
    const res = await mgr.cancel(id);
    const label = res.status === 'cancelled' ? 'cancelled' : `already ${res.status} exit=${res.code ?? res.signal ?? 'null'}`;
    const head = capAnchor(`JOB ${id} ${label} (${fmtDur(res.durationMs)}${res.reason ? `, ${res.reason}` : ''})`);
    return res.logPath ? `${head}\nlog: ${res.logPath}` : head;
  }

  if (action === 'tail') {
    const res = await mgr.tail(id, linesCount, maxBytes);
    const state = res.status === 'running' ? 'running' : `${res.status} exit=${res.code ?? res.signal ?? 'null'}`;
    const head = capAnchor(`JOB ${id} tail (${state}, last ${linesCount} lines, ${fmtSize(res.totalBytes)})`);
    return [head, `log: ${res.logPath}`, res.output].filter(Boolean).join('\n');
  }

  if (action === 'input') {
    if (typeof args.input !== 'string' || args.input.includes('\0')) throw new TypeError('input must be a string without NUL');
    const hasWait = args.wait !== undefined || args.waitMs !== undefined || args.until !== undefined;
    const waitSec = hasWait ? resolveWaitSec(rawAction, args.wait, args.waitMs, args.until) : 0.05;
    const res = await mgr.input(id, args.input, { waitSec, until: args.until, signal });
    const tail = await mgr.tail(id, linesCount, maxBytes);
    const head = res.matched || res.status !== 'running'
      ? formatWaitHead(id, res, waitSec, args.until)
      : capAnchor(`JOB ${id} input sent (running${args.until !== undefined ? ', until unmatched' : ''})`);
    return [head, res.matchedLine ? `match: ${res.matchedLine}` : '', res.logPath ? `log: ${res.logPath}` : '', tail.output].filter(Boolean).join('\n');
  }

  const waitSec = resolveWaitSec(rawAction, args.wait, args.waitMs, args.until);
  const res = await mgr.wait(id, { waitSec, until: args.until, signal });
  const tail = await mgr.tail(id, linesCount, maxBytes);
  const lines = [
    formatWaitHead(id, res, waitSec, args.until),
    res.matchedLine ? `match: ${res.matchedLine}` : '',
    res.logPath ? `log: ${res.logPath}` : '',
    tail.output,
  ].filter(Boolean);
  return lines.join('\n');
}
