import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const TASK_ID_RE = /^[A-Za-z0-9._-]{3,80}$/;
export const TASK_KINDS = Object.freeze(['dispatch', 'steer', 'cancel']);
export const TASK_STATES = Object.freeze(['idle', 'running', 'blocked', 'done', 'cancelled', 'failed']);
export const TERMINAL_TASK_STATES = new Set(['blocked', 'done', 'cancelled', 'failed']);
export const REPORT_STATUSES = Object.freeze(['progress', 'need_decision', 'done', 'blocked', 'failed']);

export const DEFAULT_MAX_HOPS = 10;
export const MAX_HOPS_CEILING = 30;
export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_RECENT_TASKS = 10;
export const PEER_DEVICE_ID = 'peer-worker-stream';

const MAX_TEXT_CHARS = 32000;
const MAX_GOAL_CHARS = 4000;
const MAX_ACCEPTANCE_ITEMS = 32;
const MAX_ACCEPTANCE_ITEM_CHARS = 1000;
const MAX_SUMMARY_CHARS = 16000;
const MAX_NEXT_ACTION_CHARS = 2000;
const MAX_REFS = 64;
const MAX_REF_CHARS = 512;
const MAX_ARTIFACTS = 64;
const MAX_ARTIFACT_CHARS = 1024;
const MAX_WORKDIR_CHARS = 1024;
const MAX_HISTORY_ENTRIES = 32;
const MAX_PENDING_STEERS = 64;
const MAX_COMMITTED_REPORTS = 64;
const MAX_REJECTED_ACKS = 32;

export function protocolError(code, status = 400, message = code, extra = undefined) {
  return Object.assign(new Error(message), { code, status, ...(extra ?? {}) });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
  return structuredClone(value);
}

export function validateTaskId(taskId) {
  if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) {
    throw protocolError('INVALID_TASK_ID', 400, 'taskId must match ^[A-Za-z0-9._-]{3,80}$');
  }
  return taskId;
}

function validateStringList(raw, field, maxItems, maxItemChars) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > maxItems) {
    throw protocolError(`INVALID_${field.toUpperCase()}`, 400, `${field} must be an array of at most ${maxItems} strings`);
  }
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim() || item.length > maxItemChars) {
      throw protocolError(`INVALID_${field.toUpperCase()}`, 400, `${field} items must be non-empty strings <= ${maxItemChars} chars`);
    }
    out.push(item.trim());
  }
  return out;
}

function validateWorkdir(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !raw.trim() || raw.length > MAX_WORKDIR_CHARS || /[\u0000-\u001f]/.test(raw)) {
    throw protocolError('INVALID_WORKDIR', 400, 'workdir must be a valid path string');
  }
  return raw.trim();
}

function validateGoal(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (
    typeof raw !== 'string'
    || !raw.trim()
    || raw.length > MAX_GOAL_CHARS
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(raw)
  ) {
    throw protocolError('INVALID_GOAL', 400, `goal must be a non-empty string <= ${MAX_GOAL_CHARS} chars`);
  }
  return raw.trim();
}

function validateOptionalNonNegInt(raw, code, fieldLabel) {
  if (raw === undefined) return undefined;
  if (!Number.isSafeInteger(raw) || raw < 0) {
    throw protocolError(code, 400, `${fieldLabel} must be a non-negative integer`);
  }
  return raw;
}

function validateOptionalPosInt(raw, code, fieldLabel) {
  if (raw === undefined) return undefined;
  if (!Number.isSafeInteger(raw) || raw < 1) {
    throw protocolError(code, 400, `${fieldLabel} must be a positive integer >= 1`);
  }
  return raw;
}

export function validateTaskPayload(body) {
  if (!isPlainObject(body)) {
    throw protocolError('JSON_OBJECT_REQUIRED', 400, 'Request body must be a JSON object');
  }
  const taskId = validateTaskId(body.taskId);
  const kind = body.kind;
  if (typeof kind !== 'string' || !TASK_KINDS.includes(kind)) {
    throw protocolError('INVALID_KIND', 400, `kind must be one of ${TASK_KINDS.join(', ')}`);
  }

  const hop = validateOptionalPosInt(body.hop, 'INVALID_HOP', 'hop');

  let maxHops;
  if (body.maxHops !== undefined) {
    if (!Number.isSafeInteger(body.maxHops) || body.maxHops < 1 || body.maxHops > MAX_HOPS_CEILING) {
      throw protocolError('INVALID_MAX_HOPS', 400, `maxHops must be an integer between 1 and ${MAX_HOPS_CEILING}`);
    }
    maxHops = body.maxHops;
  }

  const expectedEpoch = validateOptionalNonNegInt(body.expectedEpoch, 'INVALID_EXPECTED_EPOCH', 'expectedEpoch');
  const expectedAssignmentRev = validateOptionalNonNegInt(
    body.expectedAssignmentRev,
    'INVALID_EXPECTED_ASSIGNMENT_REV',
    'expectedAssignmentRev',
  );

  let text = '';
  if (body.text !== undefined) {
    if (typeof body.text !== 'string' || body.text.length > MAX_TEXT_CHARS) {
      throw protocolError('INVALID_TEXT', 400, `text must be a string <= ${MAX_TEXT_CHARS} chars`);
    }
    text = body.text.trim();
  }
  if (kind === 'cancel') {
    if (!text) text = 'Task cancelled by coordinator';
  } else if (!text) {
    throw protocolError('INVALID_TEXT', 400, 'text is required and must be non-empty');
  }

  const goal = validateGoal(body.goal);
  const acceptance = validateStringList(body.acceptance, 'acceptance', MAX_ACCEPTANCE_ITEMS, MAX_ACCEPTANCE_ITEM_CHARS);
  const refs = validateStringList(body.refs, 'refs', MAX_REFS, MAX_REF_CHARS);
  const workdir = validateWorkdir(body.workdir);

  return {
    taskId,
    kind,
    hop,
    maxHops,
    expectedEpoch,
    expectedAssignmentRev,
    text,
    ...(goal !== undefined ? { goal } : {}),
    acceptance,
    refs,
    ...(workdir ? { workdir } : {}),
  };
}

export function validateCancelPayload(body) {
  if (body === undefined || body === null) {
    return { taskId: undefined, expectedEpoch: undefined, expectedAssignmentRev: undefined, text: 'Task cancelled by coordinator' };
  }
  if (!isPlainObject(body)) {
    throw protocolError('JSON_OBJECT_REQUIRED', 400, 'Request body must be a JSON object');
  }
  const taskId = body.taskId === undefined ? undefined : validateTaskId(body.taskId);
  const expectedEpoch = validateOptionalNonNegInt(body.expectedEpoch, 'INVALID_EXPECTED_EPOCH', 'expectedEpoch');
  const expectedAssignmentRev = validateOptionalNonNegInt(
    body.expectedAssignmentRev,
    'INVALID_EXPECTED_ASSIGNMENT_REV',
    'expectedAssignmentRev',
  );
  const rawText = body.text ?? body.reason;
  let text = 'Task cancelled by coordinator';
  if (rawText !== undefined) {
    if (typeof rawText !== 'string' || rawText.length > MAX_TEXT_CHARS) {
      throw protocolError('INVALID_TEXT', 400, `cancel text must be a string <= ${MAX_TEXT_CHARS} chars`);
    }
    if (rawText.trim()) text = rawText.trim();
  }
  return { taskId, expectedEpoch, expectedAssignmentRev, text };
}

export function validateReportInput(args, { requireFence = false } = {}) {
  if (!isPlainObject(args)) {
    throw protocolError('INVALID_REPORT_ARGS', 400, 'peer_report arguments must be an object');
  }
  const taskId = validateTaskId(args.taskId);
  const status = args.status;
  if (typeof status !== 'string' || !REPORT_STATUSES.includes(status)) {
    throw protocolError('INVALID_REPORT_STATUS', 400, `status must be one of ${REPORT_STATUSES.join(', ')}`);
  }
  if (typeof args.summary !== 'string' || !args.summary.trim() || args.summary.length > MAX_SUMMARY_CHARS) {
    throw protocolError('INVALID_SUMMARY', 400, `summary must be a non-empty string <= ${MAX_SUMMARY_CHARS} chars`);
  }

  if (args.reportSeq !== undefined && args.seq !== undefined && args.reportSeq !== args.seq) {
    throw protocolError('INVALID_REPORT_SEQ', 400, 'reportSeq and seq must match when both are provided');
  }
  const rawReportSeq = args.reportSeq !== undefined ? args.reportSeq : args.seq;

  const assignmentRev = validateOptionalPosInt(args.assignmentRev, 'INVALID_ASSIGNMENT_REV', 'assignmentRev');
  const epoch = validateOptionalNonNegInt(args.epoch, 'INVALID_EPOCH', 'epoch');
  const hop = validateOptionalPosInt(args.hop, 'INVALID_HOP', 'hop');
  const reportSeq = validateOptionalPosInt(rawReportSeq, 'INVALID_REPORT_SEQ', 'reportSeq');

  if (requireFence) {
    const missing = [];
    if (assignmentRev === undefined) missing.push('assignmentRev');
    if (epoch === undefined) missing.push('epoch');
    if (hop === undefined) missing.push('hop');
    if (reportSeq === undefined) missing.push('reportSeq');
    if (missing.length > 0) {
      throw protocolError(
        'FENCE_REQUIRED',
        400,
        `4-tuple fence (assignmentRev, epoch, hop, reportSeq) is required; missing: ${missing.join(', ')}`,
        { missing },
      );
    }
  }

  const artifacts = validateStringList(args.artifacts, 'artifacts', MAX_ARTIFACTS, MAX_ARTIFACT_CHARS);
  let nextSuggestedAction = '';
  if (args.nextSuggestedAction !== undefined) {
    if (typeof args.nextSuggestedAction !== 'string' || args.nextSuggestedAction.length > MAX_NEXT_ACTION_CHARS) {
      throw protocolError('INVALID_NEXT_ACTION', 400, `nextSuggestedAction must be a string <= ${MAX_NEXT_ACTION_CHARS} chars`);
    }
    nextSuggestedAction = args.nextSuggestedAction.trim();
  }
  let awaitingAsync = false;
  if (args.awaitingAsync !== undefined) {
    if (typeof args.awaitingAsync !== 'boolean') {
      throw protocolError('INVALID_AWAITING_ASYNC', 400, 'awaitingAsync must be a boolean');
    }
    awaitingAsync = args.awaitingAsync;
  }
  return {
    taskId,
    status,
    assignmentRev,
    epoch,
    hop,
    reportSeq,
    summary: args.summary.trim(),
    artifacts,
    nextSuggestedAction,
    awaitingAsync,
  };
}

export function triggerForKind(kind) {
  if (kind === 'dispatch') return 'flush';
  if (kind === 'steer' || kind === 'cancel') return 'interrupt';
  throw protocolError('INVALID_KIND', 400, `Unsupported task kind: ${String(kind)}`);
}

export function eventTypeForKind(kind) {
  if (!TASK_KINDS.includes(kind)) {
    throw protocolError('INVALID_KIND', 400, `Unsupported task kind: ${String(kind)}`);
  }
  return `peer.${kind}`;
}

export function formatWakeEventText({
  taskId,
  kind,
  assignmentRev,
  hop,
  maxHops,
  epoch,
  nextReportSeq,
  goal,
  acceptance = [],
  refs = [],
  workdir,
  unreadSteers = [],
  text,
}) {
  const lines = [`[主脑指令 kind=${kind} task=${taskId} hop=${hop}/${maxHops}]`];
  if (assignmentRev !== undefined) lines.push(`assignmentRev: ${assignmentRev}`);
  if (epoch !== undefined) lines.push(`epoch: ${epoch}`);
  if (nextReportSeq !== undefined) lines.push(`nextReportSeq: ${nextReportSeq}`);
  if (goal) lines.push(`goal: ${goal}`);
  if (acceptance.length > 0) {
    lines.push('acceptance:');
    for (const item of acceptance) lines.push(`- ${item}`);
  }
  if (workdir) lines.push(`workdir: ${workdir}`);
  if (refs.length > 0) lines.push(`refs: ${refs.join(', ')}`);
  if (unreadSteers.length > 0) {
    lines.push(`unreadSteers (${unreadSteers.length}):`);
    for (const s of unreadSteers) {
      const revTag = Number.isSafeInteger(s.assignmentRev) ? ` rev=${s.assignmentRev}` : '';
      lines.push(`- [s${s.seq}${revTag} hop=${s.hop}] ${s.text}`);
    }
  }
  lines.push(text);
  return lines.join('\n');
}

export function formatStartupUnreadSteerWakeText(task, unreadSteers) {
  return formatWakeEventText({
    taskId: task.taskId,
    kind: 'steer',
    assignmentRev: task.assignmentRev,
    hop: task.hop,
    maxHops: task.maxHops,
    epoch: task.epoch,
    nextReportSeq: (task.reportSeq ?? 0) + 1,
    goal: task.goal,
    acceptance: task.acceptance ?? [],
    refs: task.refs ?? [],
    workdir: task.workdir,
    unreadSteers,
    text: `[重启自动重投] 副流重启前尚有 ${unreadSteers.length} 条未读 steer 待消化，请结合上述指令继续推进并通过 peer_report 汇报。`,
  });
}

function truncateCallbackText(text) {
  if (text.length <= MAX_TEXT_CHARS) return text;
  return text.slice(0, MAX_TEXT_CHARS - 16) + '\n…[truncated]';
}

export function sanitizeWorkerTag(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 40);
}

export function buildCallbackId({ workerTag = '', epoch, taskId, seq, kind = 'r' }) {
  const tag = sanitizeWorkerTag(workerTag);
  const hasEpoch = Number.isSafeInteger(epoch) && epoch >= 0;
  const suffix = kind === 'nc' ? `nc${seq}` : `r${seq}`;
  if (!tag && !hasEpoch) {
    return kind === 'nc' ? `peer-worker-${taskId}-nc${seq}` : `peer-worker-${taskId}-${seq}`;
  }
  const parts = ['peer-worker'];
  if (tag) parts.push(tag);
  if (hasEpoch) parts.push(`e${epoch}`);
  parts.push(taskId);
  parts.push(suffix);
  return parts.join('-');
}

export function computeReportSignature(input, task) {
  return createHash('sha256')
    .update(JSON.stringify({
      taskId: input.taskId,
      assignmentRev: task.assignmentRev,
      epoch: task.epoch,
      hop: task.hop,
      status: input.status,
      summary: input.summary,
      artifacts: input.artifacts ?? [],
      nextSuggestedAction: input.nextSuggestedAction ?? '',
      awaitingAsync: Boolean(input.awaitingAsync),
    }), 'utf8')
    .digest('hex');
}

function makeFenceKey(fence) {
  return `${fence.assignmentRev}:${fence.epoch}:${fence.hop}:${fence.reportSeq}`;
}

export function buildMainCallbackPayload({
  taskId,
  seq,
  status,
  assignmentRev,
  hop,
  maxHops,
  epoch,
  workerTag = '',
  summary,
  artifacts = [],
  nextSuggestedAction = '',
  createdAt = new Date().toISOString(),
}) {
  validateTaskId(taskId);
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw protocolError('INVALID_REPORT_SEQ', 400, 'seq must be a positive integer');
  }
  if (!REPORT_STATUSES.includes(status)) {
    throw protocolError('INVALID_REPORT_STATUS', 400, `Unsupported report status: ${String(status)}`);
  }
  const lines = [`[副流回报 task=${taskId} status=${status} hop=${hop}/${maxHops}]`];
  if (Number.isSafeInteger(epoch) && epoch >= 0) {
    const revPart = Number.isSafeInteger(assignmentRev) && assignmentRev >= 1
      ? ` assignmentRev=${assignmentRev} seq=${seq}`
      : '';
    lines.push(`epoch: ${epoch}${revPart}`);
  } else if (Number.isSafeInteger(assignmentRev) && assignmentRev >= 1) {
    lines.push(`assignmentRev: ${assignmentRev} seq=${seq}`);
  }
  lines.push(String(summary ?? '').trim());
  if (artifacts.length > 0) {
    lines.push(`artifacts: ${artifacts.join(', ')}`);
  }
  if (nextSuggestedAction) {
    lines.push(`next: ${nextSuggestedAction}`);
  }
  return {
    id: buildCallbackId({ workerTag, epoch, taskId, seq, kind: 'r' }),
    device_id: PEER_DEVICE_ID,
    text: truncateCallbackText(lines.join('\n')),
    created_at: createdAt,
  };
}

export function buildNeedsContinuePayload({
  taskId,
  seq,
  assignmentRev,
  hop,
  maxHops,
  epoch,
  workerTag = '',
  unreadSteerCount = 0,
  createdAt = new Date().toISOString(),
}) {
  validateTaskId(taskId);
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw protocolError('INVALID_REPORT_SEQ', 400, 'seq must be a positive integer');
  }
  const lines = [
    `[副流提醒 task=${taskId} status=needs_continue hop=${hop}/${maxHops} epoch=${epoch}] 本批已回到 idle 但尚未 peer_report 结单（可能已达单批轮次上限或遭遇上游断轮），可检查产物或发送 steer 继续推进。`,
  ];
  if (Number.isSafeInteger(assignmentRev) && assignmentRev >= 1) {
    lines.push(`assignmentRev: ${assignmentRev}`);
  }
  if (unreadSteerCount > 0) {
    lines.push(`unreadSteers: ${unreadSteerCount}`);
  }
  return {
    id: buildCallbackId({ workerTag, epoch, taskId, seq, kind: 'nc' }),
    device_id: PEER_DEVICE_ID,
    text: truncateCallbackText(lines.join('\n')),
    created_at: createdAt,
  };
}

function emptyState() {
  return {
    version: 2,
    epoch: 0,
    assignmentRev: 0,
    activeTaskId: null,
    lastTaskId: null,
    totalHops: 0,
    lastReportAt: null,
    rejectedAckCount: 0,
    recentRejectedAcks: [],
    recentTasks: [],
    tasks: {},
  };
}

function normalizePendingSteer(raw, fallbackEpoch = 0, fallbackRev = 0) {
  if (!isPlainObject(raw)) return null;
  const seq = Number.isSafeInteger(raw.seq) && raw.seq >= 1 ? raw.seq : 1;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `steer-legacy-${seq}`,
    seq,
    assignmentRev: Number.isSafeInteger(raw.assignmentRev) && raw.assignmentRev >= 0 ? raw.assignmentRev : fallbackRev,
    hop: Number.isSafeInteger(raw.hop) && raw.hop >= 1 ? raw.hop : 1,
    epoch: Number.isSafeInteger(raw.epoch) && raw.epoch >= 0 ? raw.epoch : fallbackEpoch,
    text: typeof raw.text === 'string' ? raw.text : '',
    at: typeof raw.at === 'string' ? raw.at : null,
    delivered: Boolean(raw.delivered),
    readAt: typeof raw.readAt === 'string' ? raw.readAt : null,
    ...(typeof raw.readBy === 'string' ? { readBy: raw.readBy } : {}),
  };
}

function normalizeCommittedReports(rawMap) {
  if (!isPlainObject(rawMap)) return {};
  const entries = [];
  for (const [key, item] of Object.entries(rawMap)) {
    if (!isPlainObject(item) || !isPlainObject(item.fence) || typeof item.signature !== 'string') continue;
    if (
      !Number.isSafeInteger(item.fence.assignmentRev)
      || !Number.isSafeInteger(item.fence.epoch)
      || !Number.isSafeInteger(item.fence.hop)
      || !Number.isSafeInteger(item.fence.reportSeq)
    ) {
      continue;
    }
    entries.push([
      key,
      {
        fence: {
          taskId: String(item.fence.taskId ?? ''),
          assignmentRev: item.fence.assignmentRev,
          epoch: item.fence.epoch,
          hop: item.fence.hop,
          reportSeq: item.fence.reportSeq,
        },
        signature: item.signature,
        receipt: isPlainObject(item.receipt) ? clone(item.receipt) : {},
      },
    ]);
  }
  const trimmed = entries.slice(-MAX_COMMITTED_REPORTS);
  return Object.fromEntries(trimmed);
}

function summarizeTask(task) {
  return {
    taskId: task.taskId,
    assignmentRev: task.assignmentRev ?? 0,
    epoch: task.epoch ?? 0,
    status: task.status,
    hop: task.hop ?? 0,
    maxHops: task.maxHops ?? DEFAULT_MAX_HOPS,
    reportSeq: task.reportSeq ?? 0,
    lastReportSeq: task.lastReportSeq ?? 0,
    goal: task.goal ?? null,
    lastReportStatus: task.lastReportStatus ?? null,
    lastReportAt: task.lastReportAt ?? null,
    createdAt: task.createdAt ?? null,
    updatedAt: task.updatedAt ?? null,
    finishedAt: task.finishedAt ?? task.updatedAt ?? null,
  };
}

function normalizeTask(task) {
  const epoch = Number.isSafeInteger(task.epoch) && task.epoch >= 0 ? task.epoch : 0;
  const assignmentRev = Number.isSafeInteger(task.assignmentRev) && task.assignmentRev >= 0
    ? task.assignmentRev
    : epoch;
  const reportSeq = Number.isSafeInteger(task.reportSeq) && task.reportSeq >= 0 ? task.reportSeq : 0;
  const fallbackLastReportSeq = (
    Number.isSafeInteger(task.lastFinalizedSeq) && task.lastFinalizedSeq >= 0
      ? task.lastFinalizedSeq
      : (task.lastReportError === null && task.lastReportStatus ? reportSeq : 0)
  );
  const lastReportSeq = Number.isSafeInteger(task.lastReportSeq) && task.lastReportSeq >= 0
    ? task.lastReportSeq
    : fallbackLastReportSeq;
  const pendingSteers = Array.isArray(task.pendingSteers)
    ? task.pendingSteers.map((s) => normalizePendingSteer(s, epoch, assignmentRev)).filter(Boolean)
    : [];
  const next = {
    ...task,
    epoch,
    assignmentRev,
    reportSeq,
    lastReportSeq,
    lastFinalizedSeq: lastReportSeq,
    goal: typeof task.goal === 'string' ? task.goal : null,
    acceptance: Array.isArray(task.acceptance) ? task.acceptance.filter((x) => typeof x === 'string') : [],
    refs: Array.isArray(task.refs) ? task.refs.filter((x) => typeof x === 'string') : [],
    steerSeq: Number.isSafeInteger(task.steerSeq) && task.steerSeq >= 0 ? task.steerSeq : pendingSteers.length,
    pendingSteers,
    needsContinueNotifiedAt: typeof task.needsContinueNotifiedAt === 'string' ? task.needsContinueNotifiedAt : null,
    needsContinueNotifiedHop: Number.isSafeInteger(task.needsContinueNotifiedHop) ? task.needsContinueNotifiedHop : null,
    awaitingAsync: Boolean(task.awaitingAsync),
    pendingReportRetry:
      isPlainObject(task.pendingReportRetry)
      && Number.isSafeInteger(task.pendingReportRetry.seq)
      && task.pendingReportRetry.seq >= 1
      && typeof task.pendingReportRetry.signature === 'string'
        ? {
            seq: task.pendingReportRetry.seq,
            signature: task.pendingReportRetry.signature,
            assignmentRev: Number.isSafeInteger(task.pendingReportRetry.assignmentRev)
              ? task.pendingReportRetry.assignmentRev
              : assignmentRev,
            epoch: Number.isSafeInteger(task.pendingReportRetry.epoch)
              ? task.pendingReportRetry.epoch
              : epoch,
            hop: Number.isSafeInteger(task.pendingReportRetry.hop)
              ? task.pendingReportRetry.hop
              : (task.hop ?? 0),
          }
        : null,
    pendingNeedsContinue:
      isPlainObject(task.pendingNeedsContinue)
      && Number.isSafeInteger(task.pendingNeedsContinue.seq)
      && task.pendingNeedsContinue.seq >= 1
      && Number.isSafeInteger(task.pendingNeedsContinue.epoch)
      && Number.isSafeInteger(task.pendingNeedsContinue.hop)
        ? {
            seq: task.pendingNeedsContinue.seq,
            assignmentRev: Number.isSafeInteger(task.pendingNeedsContinue.assignmentRev)
              ? task.pendingNeedsContinue.assignmentRev
              : assignmentRev,
            epoch: task.pendingNeedsContinue.epoch,
            hop: task.pendingNeedsContinue.hop,
          }
        : null,
    committedReports: normalizeCommittedReports(task.committedReports),
    finishedAt: typeof task.finishedAt === 'string' ? task.finishedAt : null,
    history: Array.isArray(task.history) ? task.history : [],
  };
  // Reconcile half-committed terminal report state after abrupt restart
  if (
    next.status === 'running'
    && next.lastReportError === null
    && ['done', 'failed', 'blocked'].includes(next.lastReportStatus)
  ) {
    next.status = next.lastReportStatus;
    next.finishedAt = next.finishedAt ?? next.lastReportAt ?? next.updatedAt ?? null;
  }
  return next;
}

export function readStateFile(filePath) {
  if (!filePath || !existsSync(filePath)) return emptyState();
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw protocolError('STATE_FILE_CORRUPTED', 500, `Failed to parse peer-stream state file: ${error.message}`);
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.tasks)) {
    throw protocolError('STATE_FILE_CORRUPTED', 500, 'Invalid peer-stream state structure');
  }

  const tasks = {};
  let maxTaskEpoch = 0;
  let maxTaskRev = 0;
  for (const [taskId, rawTask] of Object.entries(parsed.tasks)) {
    if (!isPlainObject(rawTask)) continue;
    const normalized = normalizeTask({ taskId, ...rawTask });
    tasks[taskId] = normalized;
    if (normalized.epoch > maxTaskEpoch) maxTaskEpoch = normalized.epoch;
    if (normalized.assignmentRev > maxTaskRev) maxTaskRev = normalized.assignmentRev;
  }

  let activeTaskId = typeof parsed.activeTaskId === 'string' ? parsed.activeTaskId : null;
  if (activeTaskId) {
    const active = tasks[activeTaskId];
    if (!active || active.status !== 'running') {
      activeTaskId = null;
    }
  }

  const epoch = Number.isSafeInteger(parsed.epoch) && parsed.epoch >= maxTaskEpoch
    ? parsed.epoch
    : maxTaskEpoch;
  const minRev = Math.max(maxTaskRev, epoch);
  const parsedRev = Number.isSafeInteger(parsed.assignmentRev)
    ? parsed.assignmentRev
    : (Number.isSafeInteger(parsed.assignmentSeq) ? parsed.assignmentSeq : 0);
  const assignmentRev = parsedRev >= minRev ? parsedRev : minRev;

  let recentTasks = [];
  if (Array.isArray(parsed.recentTasks)) {
    recentTasks = parsed.recentTasks
      .filter((item) => isPlainObject(item) && typeof item.taskId === 'string')
      .slice(0, MAX_RECENT_TASKS);
  }
  if (recentTasks.length === 0) {
    recentTasks = Object.values(tasks)
      .filter((t) => TERMINAL_TASK_STATES.has(t.status))
      .sort((a, b) => String(b.finishedAt ?? b.updatedAt ?? '').localeCompare(String(a.finishedAt ?? a.updatedAt ?? '')))
      .slice(0, MAX_RECENT_TASKS)
      .map(summarizeTask);
  }

  const recentRejectedAcks = Array.isArray(parsed.recentRejectedAcks)
    ? parsed.recentRejectedAcks.filter((item) => isPlainObject(item)).slice(-MAX_REJECTED_ACKS)
    : [];
  const rejectedAckCount = Number.isSafeInteger(parsed.rejectedAckCount) && parsed.rejectedAckCount >= recentRejectedAcks.length
    ? parsed.rejectedAckCount
    : recentRejectedAcks.length;

  return {
    version: 2,
    epoch,
    assignmentRev,
    activeTaskId,
    lastTaskId: typeof parsed.lastTaskId === 'string' ? parsed.lastTaskId : null,
    totalHops: Number.isSafeInteger(parsed.totalHops) && parsed.totalHops >= 0 ? parsed.totalHops : 0,
    lastReportAt: typeof parsed.lastReportAt === 'string' ? parsed.lastReportAt : null,
    rejectedAckCount,
    recentRejectedAcks,
    recentTasks,
    tasks,
  };
}

export function writeStateFileAtomic(filePath, state, replace = renameSync) {
  if (!filePath) return;
  const dir = dirname(filePath);
  const windows = process.platform === 'win32';
  mkdirSync(dir, { recursive: true, mode: windows ? undefined : 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: windows ? undefined : 0o600 });
    if (process.platform !== 'win32') chmodSync(tmpPath, 0o600);
    // Retry the same closed file. Removing the destination first would lose the last good state.
    for (let attempt = 0; ; attempt++) {
      try { replace(tmpPath, filePath); break; }
      catch (error) {
        if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES', 'EEXIST'].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt);
      }
    }
  } catch (error) {
    try { rmSync(tmpPath, { force: true }); } catch {}
    throw error;
  }
}

function pushHistory(task, entry) {
  task.history ??= [];
  task.history.push(entry);
  if (task.history.length > MAX_HISTORY_ENTRIES) {
    task.history = task.history.slice(-MAX_HISTORY_ENTRIES);
  }
}

function appendPendingSteer(task, steer) {
  task.pendingSteers ??= [];
  task.pendingSteers.push(steer);
  if (task.pendingSteers.length > MAX_PENDING_STEERS) {
    const unread = task.pendingSteers.filter((s) => !s.delivered);
    const read = task.pendingSteers.filter((s) => s.delivered);
    const keepRead = Math.max(0, MAX_PENDING_STEERS - unread.length);
    task.pendingSteers = [...read.slice(-keepRead), ...unread].slice(-MAX_PENDING_STEERS);
  }
}

function storeCommittedReport(task, fence, signature, receipt) {
  task.committedReports ??= {};
  const key = makeFenceKey(fence);
  task.committedReports[key] = {
    fence: { ...fence },
    signature,
    receipt: clone(receipt),
  };
  const keys = Object.keys(task.committedReports);
  if (keys.length > MAX_COMMITTED_REPORTS) {
    const dropCount = keys.length - MAX_COMMITTED_REPORTS;
    for (let i = 0; i < dropCount; i += 1) {
      delete task.committedReports[keys[i]];
    }
  }
}

function buildWakeOutcome(task, { kind, trigger, eventType, text, steer = null, unreadSteers = [] }) {
  return {
    limitExceeded: false,
    shouldWake: true,
    shouldNotifyBlocked: false,
    trigger,
    eventType,
    steer: steer ? clone(steer) : null,
    wakeText: formatWakeEventText({
      taskId: task.taskId,
      kind,
      assignmentRev: task.assignmentRev,
      hop: task.hop,
      maxHops: task.maxHops,
      epoch: task.epoch,
      nextReportSeq: (task.reportSeq ?? 0) + 1,
      goal: task.goal,
      acceptance: task.acceptance ?? [],
      text,
      refs: task.refs,
      workdir: task.workdir,
      unreadSteers,
    }),
    task: clone(task),
  };
}

export class PeerTaskStore {
  constructor(stateFile = '') {
    this.stateFile = stateFile || '';
    this.state = readStateFile(this.stateFile);
  }

  save() {
    if (this.stateFile) writeStateFileAtomic(this.stateFile, this.state);
  }

  activeTask() {
    const id = this.state.activeTaskId;
    if (!id) return null;
    const task = this.state.tasks[id] ?? null;
    if (!task || task.status !== 'running') return null;
    return task;
  }

  unreadSteers(taskId = this.state.activeTaskId) {
    if (!taskId) return [];
    const task = this.state.tasks[taskId];
    if (!task || task.status !== 'running') return [];
    return (task.pendingSteers ?? []).filter((s) => !s.delivered);
  }

  recordRecentTask(task) {
    const summary = summarizeTask(task);
    this.state.recentTasks = [
      summary,
      ...(this.state.recentTasks ?? []).filter((item) => item.taskId !== task.taskId),
    ].slice(0, MAX_RECENT_TASKS);
  }

  assertEpochFresh(expectedEpoch) {
    if (expectedEpoch !== undefined && expectedEpoch !== this.state.epoch) {
      throw protocolError(
        'STALE_EPOCH',
        409,
        `Expected epoch ${expectedEpoch} does not match current epoch ${this.state.epoch}`,
      );
    }
  }

  assertAssignmentRevFresh(expectedAssignmentRev) {
    if (expectedAssignmentRev !== undefined && expectedAssignmentRev !== this.state.assignmentRev) {
      throw protocolError(
        'STALE_ASSIGNMENT_REV',
        409,
        `Expected assignmentRev ${expectedAssignmentRev} does not match current assignmentRev ${this.state.assignmentRev}`,
      );
    }
  }

  _recordRejectedAck(taskId, code, gotFence, task, at = new Date().toISOString()) {
    const expected = task
      ? {
          status: task.status,
          assignmentRev: task.assignmentRev,
          epoch: task.epoch,
          hop: task.hop,
          reportSeq: task.reportSeq,
          lastReportSeq: task.lastReportSeq,
        }
      : null;
    const record = { at, taskId, code, got: gotFence ?? null, expected };
    this.state.rejectedAckCount = (this.state.rejectedAckCount ?? 0) + 1;
    this.state.recentRejectedAcks ??= [];
    this.state.recentRejectedAcks.push(record);
    if (this.state.recentRejectedAcks.length > MAX_REJECTED_ACKS) {
      this.state.recentRejectedAcks = this.state.recentRejectedAcks.slice(-MAX_REJECTED_ACKS);
    }
    this.save();
    return {
      accepted: false,
      rejected: true,
      code,
      expected,
      got: gotFence ?? null,
      task: task ? clone(task) : null,
    };
  }

  applyTaskAction(rawInput, now = new Date().toISOString()) {
    const input = validateTaskPayload(rawInput);
    this.assertEpochFresh(input.expectedEpoch);
    this.assertAssignmentRevFresh(input.expectedAssignmentRev);
    const existing = this.state.tasks[input.taskId] ?? null;

    if (input.kind === 'cancel') {
      if (!existing) {
        throw protocolError('TASK_NOT_FOUND', 404, `Task not found: ${input.taskId}`);
      }
      if (existing.status === 'cancelled') {
        return {
          limitExceeded: false,
          alreadyTerminal: true,
          shouldWake: false,
          shouldNotifyBlocked: false,
          task: clone(existing),
        };
      }
      if (existing.status === 'done' || existing.status === 'failed') {
        throw protocolError(
          `TASK_ALREADY_${existing.status.toUpperCase()}`,
          409,
          `Task ${input.taskId} is already ${existing.status}`,
        );
      }
      this.state.assignmentRev += 1;
      existing.assignmentRev = this.state.assignmentRev;
      existing.status = 'cancelled';
      existing.awaitingAsync = false;
      existing.pendingReportRetry = null;
      existing.pendingNeedsContinue = null;
      existing.lastKind = 'cancel';
      existing.lastText = input.text;
      existing.lastTrigger = 'interrupt';
      existing.updatedAt = now;
      existing.finishedAt = now;
      if (this.state.activeTaskId === input.taskId) {
        this.state.activeTaskId = null;
      }
      this.state.lastTaskId = input.taskId;
      pushHistory(existing, {
        at: now,
        kind: 'cancel',
        assignmentRev: existing.assignmentRev,
        hop: existing.hop,
        epoch: existing.epoch,
        text: input.text.slice(0, 240),
      });
      this.recordRecentTask(existing);
      this.save();
      return {
        limitExceeded: false,
        alreadyTerminal: false,
        shouldWake: true,
        shouldNotifyBlocked: false,
        trigger: 'interrupt',
        eventType: 'peer.cancel',
        wakeText: formatWakeEventText({
          taskId: existing.taskId,
          kind: 'cancel',
          assignmentRev: existing.assignmentRev,
          hop: existing.hop,
          maxHops: existing.maxHops,
          epoch: existing.epoch,
          text: input.text,
          refs: input.refs.length ? input.refs : existing.refs,
          workdir: input.workdir ?? existing.workdir,
        }),
        task: clone(existing),
      };
    }

    if (input.kind === 'steer' && !existing) {
      throw protocolError('TASK_NOT_FOUND', 404, `Cannot steer unknown task: ${input.taskId}`);
    }

    if (existing && !(input.kind === 'dispatch' && existing.status === 'cancelled')) {
      if (input.kind === 'steer' && existing.epoch !== this.state.epoch) {
        throw protocolError(
          'STALE_EPOCH',
          409,
          `Task ${input.taskId} belongs to stale epoch ${existing.epoch} (current epoch ${this.state.epoch})`,
        );
      }
      if (existing.status === 'blocked') {
        const notify = !existing.blockedNotified;
        if (notify) {
          existing.blockedNotified = true;
          this.recordRecentTask(existing);
          this.save();
        }
        return {
          limitExceeded: true,
          shouldWake: false,
          shouldNotifyBlocked: notify,
          attemptedHop: input.hop ?? existing.hop + 1,
          task: clone(existing),
        };
      }
      if (existing.status === 'done') {
        throw protocolError('TASK_ALREADY_DONE', 409, `Task ${input.taskId} is already done`);
      }
      if (existing.status === 'failed') {
        throw protocolError('TASK_ALREADY_FAILED', 409, `Task ${input.taskId} has already failed`);
      }
      if (existing.status === 'cancelled') {
        throw protocolError('TASK_CANCELLED', 409, `Task ${input.taskId} is already cancelled`);
      }

      if (input.maxHops !== undefined && input.maxHops > existing.maxHops) {
        throw protocolError('MAX_HOPS_CANNOT_INCREASE', 400, `Cannot raise maxHops above ${existing.maxHops}`);
      }
      const effectiveMaxHops = input.maxHops ?? existing.maxHops;
      const nextHop = input.hop !== undefined
        ? input.hop
        : (existing.status === 'idle' ? 1 : existing.hop + 1);

      if (existing.status === 'running' && nextHop <= existing.hop) {
        throw protocolError(
          'NON_MONOTONIC_HOP',
          409,
          `hop (${nextHop}) must be greater than current hop (${existing.hop})`,
        );
      }

      if (nextHop > effectiveMaxHops) {
        this.state.assignmentRev += 1;
        existing.assignmentRev = this.state.assignmentRev;
        existing.status = 'blocked';
        existing.blockedReason = 'HOP_LIMIT_EXCEEDED';
        existing.blockedAttemptHop = nextHop;
        existing.maxHops = effectiveMaxHops;
        existing.pendingReportRetry = null;
        existing.pendingNeedsContinue = null;
        existing.updatedAt = now;
        existing.finishedAt = now;
        const notify = !existing.blockedNotified;
        existing.blockedNotified = true;
        if (this.state.activeTaskId === input.taskId) {
          this.state.activeTaskId = null;
        }
        this.state.lastTaskId = input.taskId;
        pushHistory(existing, {
          at: now,
          kind: input.kind,
          assignmentRev: existing.assignmentRev,
          attemptedHop: nextHop,
          blocked: true,
        });
        this.recordRecentTask(existing);
        this.save();
        return {
          limitExceeded: true,
          shouldWake: false,
          shouldNotifyBlocked: notify,
          attemptedHop: nextHop,
          task: clone(existing),
        };
      }

      const priorUnreadSteers = clone((existing.pendingSteers ?? []).filter((s) => !s.delivered));
      const trigger = triggerForKind(input.kind);
      const eventType = eventTypeForKind(input.kind);
      this.state.assignmentRev += 1;
      existing.assignmentRev = this.state.assignmentRev;
      existing.status = 'running';
      existing.hop = nextHop;
      existing.maxHops = effectiveMaxHops;
      existing.totalHops += 1;
      existing.lastKind = input.kind;
      existing.lastText = input.text;
      if (input.goal !== undefined) existing.goal = input.goal;
      if (input.acceptance.length > 0) existing.acceptance = input.acceptance;
      existing.refs = input.refs.length ? input.refs : existing.refs;
      if (input.workdir) existing.workdir = input.workdir;
      existing.lastTrigger = trigger;
      existing.updatedAt = now;
      existing.needsContinueNotifiedAt = null;
      existing.needsContinueNotifiedHop = null;
      existing.awaitingAsync = false;
      existing.pendingReportRetry = null;
      existing.pendingNeedsContinue = null;

      let addedSteer = null;
      if (input.kind === 'steer') {
        existing.steerSeq = (existing.steerSeq ?? 0) + 1;
        addedSteer = {
          id: `steer-${existing.taskId}-e${existing.epoch}-s${existing.steerSeq}`,
          seq: existing.steerSeq,
          assignmentRev: existing.assignmentRev,
          hop: nextHop,
          epoch: existing.epoch,
          text: input.text,
          at: now,
          delivered: false,
          readAt: null,
        };
        appendPendingSteer(existing, addedSteer);
      }

      this.state.activeTaskId = input.taskId;
      this.state.lastTaskId = input.taskId;
      this.state.totalHops += 1;
      pushHistory(existing, {
        at: now,
        kind: input.kind,
        assignmentRev: existing.assignmentRev,
        hop: nextHop,
        epoch: existing.epoch,
        trigger,
      });
      this.save();
      return buildWakeOutcome(existing, {
        kind: input.kind,
        trigger,
        eventType,
        text: input.text,
        steer: addedSteer,
        unreadSteers: priorUnreadSteers,
      });
    }

    // Brand new dispatch (or re-dispatch of cancelled taskId): supersede any leftover active task and bump epoch + assignmentRev
    const nextEpoch = this.state.epoch + 1;
    this.state.assignmentRev += 1;
    const nextAssignmentRev = this.state.assignmentRev;

    if (this.state.activeTaskId) {
      const prev = this.state.tasks[this.state.activeTaskId];
      if (prev && prev.status === 'running') {
        prev.status = 'cancelled';
        prev.awaitingAsync = false;
        prev.pendingReportRetry = null;
        prev.pendingNeedsContinue = null;
        prev.cancelledReason = 'SUPERSEDED_BY_NEW_DISPATCH';
        prev.supersededByTaskId = input.taskId;
        prev.supersededByEpoch = nextEpoch;
        prev.supersededByAssignmentRev = nextAssignmentRev;
        prev.updatedAt = now;
        prev.finishedAt = now;
        pushHistory(prev, {
          at: now,
          kind: 'superseded',
          byTaskId: input.taskId,
          newEpoch: nextEpoch,
          newAssignmentRev: nextAssignmentRev,
        });
        this.recordRecentTask(prev);
      }
      this.state.activeTaskId = null;
    }

    this.state.epoch = nextEpoch;
    const effectiveMaxHops = input.maxHops ?? DEFAULT_MAX_HOPS;
    const nextHop = input.hop ?? 1;
    const task = {
      taskId: input.taskId,
      assignmentRev: nextAssignmentRev,
      epoch: nextEpoch,
      status: 'idle',
      hop: 0,
      maxHops: effectiveMaxHops,
      totalHops: 0,
      reportSeq: 0,
      lastReportSeq: 0,
      lastFinalizedSeq: 0,
      steerSeq: 0,
      pendingSteers: [],
      needsContinueNotifiedAt: null,
      needsContinueNotifiedHop: null,
      awaitingAsync: false,
      pendingReportRetry: null,
      pendingNeedsContinue: null,
      committedReports: {},
      blockedNotified: false,
      blockedReason: null,
      blockedAttemptHop: null,
      goal: input.goal ?? null,
      acceptance: input.acceptance,
      workdir: input.workdir ?? null,
      refs: input.refs,
      lastKind: input.kind,
      lastText: input.text,
      lastTrigger: null,
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
      lastReportAt: null,
      lastReportStatus: null,
      lastReportId: null,
      lastReportError: null,
      history: [],
    };
    this.state.tasks[input.taskId] = task;

    if (nextHop > effectiveMaxHops) {
      task.status = 'blocked';
      task.blockedReason = 'HOP_LIMIT_EXCEEDED';
      task.blockedAttemptHop = nextHop;
      task.blockedNotified = true;
      task.finishedAt = now;
      this.state.lastTaskId = input.taskId;
      pushHistory(task, {
        at: now,
        kind: input.kind,
        assignmentRev: task.assignmentRev,
        attemptedHop: nextHop,
        blocked: true,
      });
      this.recordRecentTask(task);
      this.save();
      return {
        limitExceeded: true,
        shouldWake: false,
        shouldNotifyBlocked: true,
        attemptedHop: nextHop,
        task: clone(task),
      };
    }

    const trigger = triggerForKind(input.kind);
    const eventType = eventTypeForKind(input.kind);
    task.status = 'running';
    task.hop = nextHop;
    task.totalHops = 1;
    task.lastTrigger = trigger;
    this.state.activeTaskId = input.taskId;
    this.state.lastTaskId = input.taskId;
    this.state.totalHops += 1;
    pushHistory(task, {
      at: now,
      kind: input.kind,
      assignmentRev: task.assignmentRev,
      hop: nextHop,
      epoch: task.epoch,
      trigger,
    });
    this.save();
    return buildWakeOutcome(task, {
      kind: input.kind,
      trigger,
      eventType,
      text: input.text,
    });
  }

  cancelTask(rawBody, now = new Date().toISOString()) {
    const { taskId, expectedEpoch, expectedAssignmentRev, text } = validateCancelPayload(rawBody);
    this.assertEpochFresh(expectedEpoch);
    this.assertAssignmentRevFresh(expectedAssignmentRev);
    const targetId = taskId ?? this.state.activeTaskId;
    if (!targetId) {
      throw protocolError('NO_ACTIVE_TASK', 404, 'No active task to cancel');
    }
    return this.applyTaskAction({ taskId: targetId, kind: 'cancel', expectedEpoch, expectedAssignmentRev, text }, now);
  }

  allocateBlockedNotifyFence(taskId) {
    const task = this.state.tasks[taskId];
    if (!task) throw protocolError('TASK_NOT_FOUND', 404, `Task not found: ${taskId}`);
    task.reportSeq += 1;
    this.save();
    const fence = Object.freeze({
      taskId,
      assignmentRev: task.assignmentRev,
      epoch: task.epoch,
      hop: task.hop,
      reportSeq: task.reportSeq,
    });
    return { seq: task.reportSeq, fence };
  }

  allocateBlockedNotifySeq(taskId) {
    return this.allocateBlockedNotifyFence(taskId).seq;
  }

  allocateReportSeq(taskId) {
    return this.allocateBlockedNotifySeq(taskId);
  }

  allocateNeedsContinueFence(taskId, expectedAssignmentRev, expectedEpoch, expectedHop) {
    const task = this.state.tasks[taskId];
    if (!task) throw protocolError('TASK_NOT_FOUND', 404, `Task not found: ${taskId}`);
    if (task.assignmentRev !== expectedAssignmentRev) {
      throw protocolError('STALE_ASSIGNMENT_REV', 409, `Expected assignmentRev ${expectedAssignmentRev} != ${task.assignmentRev}`);
    }
    if (task.epoch !== expectedEpoch || task.epoch !== this.state.epoch) {
      throw protocolError('STALE_EPOCH', 409, `Expected epoch ${expectedEpoch} != ${task.epoch}`);
    }
    if (task.hop !== expectedHop) {
      throw protocolError('STALE_HOP', 409, `Expected hop ${expectedHop} != ${task.hop}`);
    }
    if (
      task.pendingNeedsContinue
      && task.pendingNeedsContinue.assignmentRev === expectedAssignmentRev
      && task.pendingNeedsContinue.epoch === expectedEpoch
      && task.pendingNeedsContinue.hop === expectedHop
      && Number.isSafeInteger(task.pendingNeedsContinue.seq)
      && task.pendingNeedsContinue.seq >= 1
    ) {
      const seq = task.pendingNeedsContinue.seq;
      const fence = Object.freeze({
        taskId,
        assignmentRev: expectedAssignmentRev,
        epoch: expectedEpoch,
        hop: expectedHop,
        reportSeq: seq,
      });
      return { seq, fence };
    }
    task.reportSeq += 1;
    task.pendingNeedsContinue = {
      assignmentRev: expectedAssignmentRev,
      epoch: expectedEpoch,
      hop: expectedHop,
      seq: task.reportSeq,
    };
    this.save();
    const fence = Object.freeze({
      taskId,
      assignmentRev: expectedAssignmentRev,
      epoch: expectedEpoch,
      hop: expectedHop,
      reportSeq: task.reportSeq,
    });
    return { seq: task.reportSeq, fence };
  }

  allocateNeedsContinueSeq(taskId, expectedEpoch, expectedHop) {
    const task = this.state.tasks[taskId];
    if (!task) throw protocolError('TASK_NOT_FOUND', 404, `Task not found: ${taskId}`);
    return this.allocateNeedsContinueFence(taskId, task.assignmentRev, expectedEpoch, expectedHop).seq;
  }

  recordBlockedNotifyResult(taskId, { fence = null, ok, reportId, error = null, at = new Date().toISOString() }) {
    const task = this.state.tasks[taskId];
    if (!task) return { accepted: false, rejected: true, code: 'TASK_NOT_FOUND', task: null };
    if (fence) {
      if (fence.assignmentRev !== task.assignmentRev) {
        return this._recordRejectedAck(taskId, 'STALE_ASSIGNMENT_REV', fence, task, at);
      }
      if (fence.epoch !== task.epoch || task.epoch !== this.state.epoch) {
        return this._recordRejectedAck(taskId, 'STALE_EPOCH', fence, task, at);
      }
    }
    if (ok) {
      task.lastReportAt = at;
      task.lastReportStatus = 'blocked';
      task.lastReportId = reportId;
      task.lastReportError = null;
      this.state.lastReportAt = at;
    } else {
      task.lastReportError = error;
    }
    this.save();
    return { accepted: Boolean(ok), rejected: false, task: clone(task) };
  }

  recordNeedsContinueNotifyResult(
    taskId,
    {
      fence = null,
      expectedAssignmentRev,
      expectedEpoch,
      expectedHop,
      ok,
      reportId,
      error = null,
      at = new Date().toISOString(),
    },
  ) {
    const task = this.state.tasks[taskId];
    if (!task) return { accepted: false, rejected: true, code: 'TASK_NOT_FOUND', task: null };

    const targetRev = fence ? fence.assignmentRev : expectedAssignmentRev;
    const targetEpoch = fence ? fence.epoch : expectedEpoch;
    const targetHop = fence ? fence.hop : expectedHop;
    const targetSeq = fence?.reportSeq;

    if (targetRev !== undefined && task.assignmentRev !== targetRev) {
      return this._recordRejectedAck(taskId, 'STALE_ASSIGNMENT_REV', fence ?? { taskId, assignmentRev: targetRev, epoch: targetEpoch, hop: targetHop }, task, at);
    }
    if (task.epoch !== targetEpoch || task.epoch !== this.state.epoch) {
      return this._recordRejectedAck(taskId, 'STALE_EPOCH', fence ?? { taskId, assignmentRev: targetRev, epoch: targetEpoch, hop: targetHop }, task, at);
    }
    if (task.hop !== targetHop) {
      return this._recordRejectedAck(taskId, 'STALE_HOP', fence ?? { taskId, assignmentRev: targetRev, epoch: targetEpoch, hop: targetHop }, task, at);
    }
    if (task.status !== 'running') {
      return this._recordRejectedAck(taskId, 'TASK_NOT_RUNNING', fence ?? { taskId, assignmentRev: targetRev, epoch: targetEpoch, hop: targetHop }, task, at);
    }
    if (targetSeq !== undefined && task.pendingNeedsContinue && task.pendingNeedsContinue.seq !== targetSeq) {
      return this._recordRejectedAck(taskId, 'STALE_REPORT_SEQ', fence, task, at);
    }

    if (ok) {
      task.needsContinueNotifiedAt = at;
      task.needsContinueNotifiedHop = targetHop;
      task.pendingNeedsContinue = null;
      task.lastReportError = null;
      task.updatedAt = at;
      pushHistory(task, {
        at,
        kind: 'needs_continue',
        assignmentRev: task.assignmentRev,
        hop: targetHop,
        epoch: targetEpoch,
        seq: targetSeq ?? task.reportSeq,
        reportId,
      });
    } else {
      task.lastReportError = error;
      task.updatedAt = at;
    }
    this.save();
    return { accepted: Boolean(ok), rejected: false, task: clone(task) };
  }

  markPendingSteersDelivered(taskId, { readBy = 'tools', at = new Date().toISOString(), unsettledIds = null } = {}) {
    const task = this.state.tasks[taskId];
    if (!task || task.status !== 'running' || !Array.isArray(task.pendingSteers)) return 0;
    let marked = 0;
    for (const steer of task.pendingSteers) {
      if (steer.delivered) continue;
      if (unsettledIds && unsettledIds.has(steer.id)) continue;
      steer.delivered = true;
      steer.readAt = at;
      steer.readBy = readBy;
      marked += 1;
    }
    if (marked > 0) {
      task.updatedAt = at;
      this.save();
    }
    return marked;
  }

  prepareReport(rawArgs, { requireFence = false } = {}) {
    const input = validateReportInput(rawArgs, { requireFence });
    const task = this.state.tasks[input.taskId];
    if (!task) {
      throw protocolError('TASK_NOT_FOUND', 404, `Cannot report for unknown task: ${input.taskId}`);
    }
    if (input.assignmentRev !== undefined && input.assignmentRev !== task.assignmentRev) {
      throw protocolError(
        'STALE_ASSIGNMENT_REV',
        409,
        `Report assignmentRev ${input.assignmentRev} does not match task assignmentRev ${task.assignmentRev}`,
        { expected: task.assignmentRev, got: input.assignmentRev },
      );
    }
    if (input.epoch !== undefined && input.epoch !== task.epoch) {
      throw protocolError(
        'STALE_EPOCH',
        409,
        `Report epoch ${input.epoch} does not match task epoch ${task.epoch}`,
        { expected: task.epoch, got: input.epoch },
      );
    }
    if (task.epoch !== this.state.epoch) {
      throw protocolError(
        'STALE_EPOCH',
        409,
        `Task ${input.taskId} belongs to stale epoch ${task.epoch} (current epoch ${this.state.epoch})`,
        { expected: this.state.epoch, got: task.epoch },
      );
    }
    if (input.hop !== undefined && input.hop !== task.hop) {
      throw protocolError(
        'STALE_HOP',
        409,
        `Report hop ${input.hop} does not match task hop ${task.hop}`,
        { expected: task.hop, got: input.hop },
      );
    }

    const signature = computeReportSignature(input, task);

    // Idempotent replay / conflict detection for committed reports on the exact matching (assignmentRev, epoch, hop, reportSeq)
    if (input.reportSeq !== undefined) {
      const committedKey = makeFenceKey({
        assignmentRev: task.assignmentRev,
        epoch: task.epoch,
        hop: task.hop,
        reportSeq: input.reportSeq,
      });
      const committed = task.committedReports?.[committedKey];
      if (committed) {
        if (committed.signature === signature) {
          return {
            idempotent: true,
            input,
            fence: Object.freeze({ ...committed.fence }),
            signature,
            assignmentRev: task.assignmentRev,
            epoch: task.epoch,
            hop: task.hop,
            maxHops: task.maxHops,
            seq: input.reportSeq,
            reportSeq: input.reportSeq,
            receipt: clone(committed.receipt),
          };
        }
        throw protocolError(
          'REPORT_SEQ_CONFLICT',
          409,
          `reportSeq ${input.reportSeq} already committed with a different payload`,
          { expected: task.lastReportSeq, got: input.reportSeq },
        );
      }
    }

    if (TERMINAL_TASK_STATES.has(task.status) && !(task.status === 'blocked' && !task.blockedNotified)) {
      throw protocolError(
        `TASK_TERMINAL_${task.status.toUpperCase()}`,
        409,
        `Task ${input.taskId} is already in terminal state "${task.status}"`,
      );
    }
    if (task.hop > task.maxHops) {
      throw protocolError('HOP_LIMIT_EXCEEDED', 409, `Task ${input.taskId} exceeded maxHops (${task.maxHops})`);
    }

    let seq;
    if (input.reportSeq !== undefined) {
      if (
        task.pendingReportRetry
        && task.pendingReportRetry.seq === input.reportSeq
        && task.pendingReportRetry.assignmentRev === task.assignmentRev
        && task.pendingReportRetry.epoch === task.epoch
        && task.pendingReportRetry.hop === task.hop
      ) {
        if (task.pendingReportRetry.signature === signature) {
          seq = input.reportSeq;
        } else {
          throw protocolError(
            'REPORT_SEQ_CONFLICT',
            409,
            `Pending reportSeq ${input.reportSeq} conflicts with a different payload`,
          );
        }
      } else if (input.reportSeq <= task.lastReportSeq) {
        const code = input.reportSeq === task.lastReportSeq ? 'DUPLICATE_REPORT_SEQ' : 'STALE_REPORT_SEQ';
        throw protocolError(
          code,
          409,
          `Report seq ${input.reportSeq} is not greater than last committed reportSeq ${task.lastReportSeq}`,
          { expected: task.reportSeq + 1, got: input.reportSeq },
        );
      } else if (input.reportSeq <= task.reportSeq) {
        throw protocolError(
          'STALE_REPORT_SEQ',
          409,
          `Report seq ${input.reportSeq} is stale (current allocated reportSeq ${task.reportSeq})`,
          { expected: task.reportSeq + 1, got: input.reportSeq },
        );
      } else if (input.reportSeq > task.reportSeq + 1) {
        throw protocolError(
          'OUT_OF_ORDER_REPORT_SEQ',
          409,
          `Out-of-order reportSeq ${input.reportSeq}; expected ${task.reportSeq + 1}`,
          { expected: task.reportSeq + 1, got: input.reportSeq },
        );
      } else {
        seq = input.reportSeq;
        task.reportSeq = seq;
        task.pendingReportRetry = {
          seq,
          signature,
          assignmentRev: task.assignmentRev,
          epoch: task.epoch,
          hop: task.hop,
        };
        this.save();
      }
    } else if (
      task.pendingReportRetry
      && task.pendingReportRetry.signature === signature
      && task.pendingReportRetry.assignmentRev === task.assignmentRev
      && task.pendingReportRetry.epoch === task.epoch
      && task.pendingReportRetry.hop === task.hop
      && Number.isSafeInteger(task.pendingReportRetry.seq)
      && task.pendingReportRetry.seq >= 1
    ) {
      seq = task.pendingReportRetry.seq;
    } else {
      seq = task.reportSeq + 1;
      task.reportSeq = seq;
      task.pendingReportRetry = {
        seq,
        signature,
        assignmentRev: task.assignmentRev,
        epoch: task.epoch,
        hop: task.hop,
      };
      this.save();
    }

    const fence = Object.freeze({
      taskId: input.taskId,
      assignmentRev: task.assignmentRev,
      epoch: task.epoch,
      hop: task.hop,
      reportSeq: seq,
    });

    return {
      idempotent: false,
      input,
      fence,
      signature,
      assignmentRev: fence.assignmentRev,
      epoch: fence.epoch,
      hop: fence.hop,
      maxHops: task.maxHops,
      seq,
      reportSeq: seq,
    };
  }

  finalizeReport(
    taskId,
    {
      fence,
      ok,
      status,
      awaitingAsync = false,
      reportId = null,
      callbackStatus = null,
      serverSeq = null,
      signature = null,
      error = null,
      at = new Date().toISOString(),
    },
  ) {
    const task = this.state.tasks[taskId];
    if (!task) {
      return this._recordRejectedAck(taskId, 'TASK_NOT_FOUND', fence, null, at);
    }
    if (!fence || typeof fence !== 'object') {
      return this._recordRejectedAck(taskId, 'FENCE_REQUIRED', fence, task, at);
    }
    if (fence.assignmentRev !== task.assignmentRev) {
      return this._recordRejectedAck(taskId, 'STALE_ASSIGNMENT_REV', fence, task, at);
    }
    if (fence.epoch !== task.epoch || task.epoch !== this.state.epoch) {
      return this._recordRejectedAck(taskId, 'STALE_EPOCH', fence, task, at);
    }
    if (fence.hop !== task.hop) {
      return this._recordRejectedAck(taskId, 'STALE_HOP', fence, task, at);
    }
    if (!Number.isSafeInteger(fence.reportSeq) || fence.reportSeq < 1) {
      return this._recordRejectedAck(taskId, 'INVALID_REPORT_SEQ', fence, task, at);
    }
    if ((task.lastReportSeq ?? 0) >= fence.reportSeq) {
      return this._recordRejectedAck(taskId, 'DUPLICATE_REPORT_SEQ', fence, task, at);
    }
    if (task.status !== 'running' && !(task.status === 'blocked' && !task.blockedNotified)) {
      return this._recordRejectedAck(taskId, 'TASK_NOT_RUNNING', fence, task, at);
    }
    if (fence.reportSeq !== task.reportSeq) {
      return this._recordRejectedAck(taskId, 'STALE_REPORT_SEQ', fence, task, at);
    }

    if (ok) {
      const committedSignature = signature
        ?? (task.pendingReportRetry?.seq === fence.reportSeq ? task.pendingReportRetry.signature : '')
        ?? '';
      task.lastReportSeq = fence.reportSeq;
      task.lastFinalizedSeq = fence.reportSeq;
      task.pendingReportRetry = null;
      task.lastReportAt = at;
      task.lastReportStatus = status;
      task.lastReportId = reportId;
      task.lastReportError = null;
      task.updatedAt = at;
      this.state.lastReportAt = at;

      for (const steer of task.pendingSteers ?? []) {
        if (!steer.delivered && (steer.assignmentRev ?? 0) <= fence.assignmentRev) {
          steer.delivered = true;
          steer.readAt = at;
          steer.readBy = 'peer_report';
        }
      }

      if (status === 'progress') {
        task.awaitingAsync = Boolean(awaitingAsync);
        if (task.awaitingAsync) {
          task.needsContinueNotifiedAt = null;
          task.needsContinueNotifiedHop = null;
          task.pendingNeedsContinue = null;
        }
      } else if (status === 'done' || status === 'blocked' || status === 'failed') {
        task.awaitingAsync = false;
        task.status = status;
        task.finishedAt = at;
        if (status === 'blocked') {
          task.blockedNotified = true;
          task.blockedReason = task.blockedReason || 'WORKER_BLOCKED';
        }
        if (this.state.activeTaskId === taskId) {
          this.state.activeTaskId = null;
        }
        this.recordRecentTask(task);
      } else {
        task.awaitingAsync = false;
      }

      const receipt = {
        id: reportId,
        device_id: PEER_DEVICE_ID,
        taskId,
        assignmentRev: fence.assignmentRev,
        epoch: fence.epoch,
        hop: fence.hop,
        maxHops: task.maxHops,
        seq: fence.reportSeq,
        reportSeq: fence.reportSeq,
        status,
        callbackStatus,
        serverSeq,
        committedAt: at,
      };
      if (committedSignature) {
        storeCommittedReport(task, fence, committedSignature, receipt);
      }

      pushHistory(task, {
        at,
        kind: 'report',
        status,
        assignmentRev: fence.assignmentRev,
        epoch: fence.epoch,
        hop: fence.hop,
        seq: fence.reportSeq,
        reportId,
      });
      this.save();
      return {
        accepted: true,
        rejected: false,
        reason: null,
        task: clone(task),
        receipt,
      };
    }

    task.lastReportError = error;
    task.updatedAt = at;
    this.save();
    return {
      accepted: false,
      rejected: false,
      reason: error || 'CALLBACK_FAILED',
      task: clone(task),
    };
  }

  statusSnapshot() {
    const counts = { idle: 0, running: 0, blocked: 0, done: 0, cancelled: 0, failed: 0 };
    for (const task of Object.values(this.state.tasks)) {
      if (Object.hasOwn(counts, task.status)) counts[task.status] += 1;
    }
    const activeTask = this.activeTask();
    const lastTask = this.state.lastTaskId ? (this.state.tasks[this.state.lastTaskId] ?? null) : null;
    const pendingSteers = this.unreadSteers(activeTask?.taskId);
    const activeLastReportSeq = activeTask
      ? (activeTask.lastReportSeq ?? 0)
      : (lastTask?.lastReportSeq ?? 0);
    const nextReportSeq = activeTask
      ? ((activeTask.reportSeq ?? 0) + 1)
      : ((lastTask?.reportSeq ?? 0) + 1);

    return {
      epoch: this.state.epoch,
      assignmentRev: activeTask ? activeTask.assignmentRev : this.state.assignmentRev,
      globalAssignmentRev: this.state.assignmentRev,
      lastReportSeq: activeLastReportSeq,
      nextReportSeq,
      activeTaskId: activeTask ? activeTask.taskId : null,
      activeTask: activeTask ? clone(activeTask) : null,
      lastTaskId: this.state.lastTaskId,
      totalHops: this.state.totalHops,
      lastReportAt: this.state.lastReportAt,
      unreadSteerCount: pendingSteers.length,
      pendingSteers: clone(pendingSteers),
      rejectedAckCount: this.state.rejectedAckCount ?? 0,
      recentRejectedAcks: clone(this.state.recentRejectedAcks ?? []),
      stateCounts: counts,
      recentTasks: clone(this.state.recentTasks ?? []),
      tasks: clone(this.state.tasks),
    };
  }
}
