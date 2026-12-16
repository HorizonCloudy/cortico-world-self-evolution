import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertLoopbackHost,
  assertLoopbackUrl,
  assertNonEmptyToken,
  extractBearerToken,
  loadOrCreateInboundToken,
  readTokenFile,
  redactSecrets,
  timingSafeTokenEqual,
} from './auth.mjs';
import {
  buildMainCallbackPayload,
  buildNeedsContinuePayload,
  formatStartupUnreadSteerWakeText,
  MAX_BODY_BYTES,
  PeerTaskStore,
  protocolError,
  sanitizeWorkerTag,
} from './protocol.mjs';

export const ID = 'peer-stream';
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 7811;
export const DEFAULT_CALLBACK_URL = 'http://127.0.0.1:7801/v1/messages';
export const DEFAULT_CALLBACK_TIMEOUT_MS = 15000;
export const DEFAULT_IDLE_STALL_NOTIFY_MS = 8000;

const BUSY_RUN_PHASES = new Set(['delivering', 'model', 'tools']);
const envPromptPath = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));

export const PEER_REPORT_SPEC = Object.freeze({
  name: 'peer_report',
  description:
    '向主脑回报当前副流任务进展（progress）、请示决策（need_decision）、阻塞原因（blocked）、失败（failed）或完工结果（done）。支持并建议透传当前指令帧中的 (assignmentRev, epoch, hop, reportSeq) 四元组栅栏以防旧 ACK 串台；仅限当前已派发任务使用，禁止闲聊或重复确认。',
  tags: ['speak', 'flow'],
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['taskId', 'status', 'summary'],
    properties: {
      taskId: {
        type: 'string',
        pattern: '^[A-Za-z0-9._-]{3,80}$',
        description: '当前受托任务的 taskId。',
      },
      status: {
        type: 'string',
        enum: ['progress', 'need_decision', 'done', 'blocked', 'failed'],
        description: '汇报状态：progress | need_decision | done | blocked | failed。',
      },
      assignmentRev: {
        type: 'integer',
        minimum: 1,
        description: '可选（strictFence 或 POST /report 必填）：当前派单修订号 assignmentRev（来自主脑指令帧或 <!-- gauge: ... --> 尾注，防旧 hop / 旧派单 ACK 污染）。',
      },
      epoch: {
        type: 'integer',
        minimum: 0,
        description: '可选（strictFence 或 POST /report 必填）：当前任务代次 epoch（防跨任务/跨重派串台校验）。',
      },
      hop: {
        type: 'integer',
        minimum: 1,
        description: '可选（strictFence 或 POST /report 必填）：当前任务跳数 hop（防同 epoch 旧 hop 迟到回执覆盖新 hop）。',
      },
      reportSeq: {
        type: 'integer',
        minimum: 1,
        description: '可选（strictFence 或 POST /report 必填）：单调递增汇报序号 reportSeq；同四元组同摘要保持幂等返回，异摘要返回 REPORT_SEQ_CONFLICT。',
      },
      summary: {
        type: 'string',
        minLength: 1,
        maxLength: 16000,
        description: '结构化摘要，陈述已验证事实、关键结果与偏差。',
      },
      artifacts: {
        type: 'array',
        maxItems: 64,
        items: { type: 'string', minLength: 1, maxLength: 1024 },
        description: '可选：本次产出的关键文件路径或引用标识列表。',
      },
      nextSuggestedAction: {
        type: 'string',
        maxLength: 2000,
        description: '可选：建议主脑或副流下一步采取的动作。',
      },
      awaitingAsync: {
        type: 'boolean',
        description: '可选：当 status 为 progress 且显式传 true 时，标记任务处于后台异步等待中，暂抑制空闲 needs_continue 提醒，直到收到新 steer/dispatch 或后续非异步等待汇报。',
      },
    },
  },
});

const TOOL_SUMMARIES = {
  peer_report: {
    zh: '向主脑回环接口汇报副流任务进展、请示、阻塞、失败或完工结果。',
    en: 'Report worker task progress, decision requests, blockers, failures, or completion back to the main brain.',
  },
};

/**
 * Renders pure static ENV_PROMPT with process-lifetime endpoint only.
 * Strips volatile per-task / per-hop / per-epoch / per-steer variables
 * so system[0] remains byte-identical across task transitions.
 */
export function renderStaticPeerEnvPrompt({ endpoint = 'http://127.0.0.1:0', template = null } = {}) {
  const source = typeof template === 'string' ? template : readFileSync(envPromptPath, 'utf8');
  return source.replaceAll('{{peer.endpoint}}', String(endpoint)).trim();
}

/**
 * Pure helper formatting volatile runtime telemetry into a compact single-line
 * HTML comment for ephemeral tail-only injection (never polluting system[0]).
 */
export function renderPeerGauge(snapshot = {}, { ctxRatio = null, round = null, maxRounds = null, bgJobs = [] } = {}) {
  const parts = [];
  if (Number.isFinite(ctxRatio)) {
    parts.push(`ctx=${Math.round(ctxRatio * 100)}%`);
  }
  if (Number.isInteger(round) && Number.isInteger(maxRounds)) {
    parts.push(`round=${round}/${maxRounds}`);
  }
  const active = snapshot?.activeTask ?? (snapshot?.taskId ? snapshot : null);
  const epoch = snapshot?.epoch ?? active?.epoch ?? 0;
  const steers = snapshot?.unreadSteerCount ?? 0;
  if (active) {
    const rev = active.assignmentRev ?? snapshot?.assignmentRev ?? 0;
    const hop = active.hop ?? 0;
    const maxHops = active.maxHops ?? 10;
    const taskEpoch = active.epoch ?? epoch;
    parts.push(`peer=${active.taskId}(rev=${rev},hop=${hop}/${maxHops},epoch=${taskEpoch},steers=${steers})`);
  } else {
    parts.push(`peer=idle(epoch=${epoch},steers=${steers})`);
  }
  if (Array.isArray(bgJobs) && bgJobs.length > 0) {
    const ids = bgJobs.slice(0, 3).map((j) => (typeof j === 'string' ? j : j.id)).join(',');
    parts.push(`bgJobs=${bgJobs.length}(${ids})`);
  } else {
    parts.push('bgJobs=0');
  }
  return `<!-- gauge: ${parts.join(' ')} -->`;
}

export function defaults() {
  return {
    enabled: false,
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    tokenSecret: 'PEER_STREAM_TOKEN',
    tokenFile: '',
    callbackUrl: DEFAULT_CALLBACK_URL,
    callbackTokenSecret: 'PEER_CALLBACK_TOKEN',
    callbackTokenFile: '',
    callbackTimeoutMs: DEFAULT_CALLBACK_TIMEOUT_MS,
    idleStallNotifyMs: DEFAULT_IDLE_STALL_NOTIFY_MS,
    workerTag: '',
    stateFile: '',
    strictFence: false,
  };
}

function resolveToken(ctx, { directKey, secretKey, fileKey, defaultSecretName, env }) {
  const cfg = ctx?.cfg ?? {};
  const direct = typeof cfg[directKey] === 'string' ? cfg[directKey].trim() : '';
  if (direct) return direct;
  const secretName = typeof cfg[secretKey] === 'string' && cfg[secretKey].trim()
    ? cfg[secretKey].trim()
    : defaultSecretName;
  if (typeof ctx?.secret === 'function') {
    const fromSecret = String(ctx.secret(secretName) ?? '').trim();
    if (fromSecret) return fromSecret;
  }
  const fromEnv = env?.[secretName]?.trim();
  if (fromEnv) return fromEnv;
  const filePath = typeof cfg[fileKey] === 'string' ? cfg[fileKey].trim() : '';
  if (filePath) return readTokenFile(filePath, { requirePrivateMode: true });
  return '';
}

function resolveSettings(ctx) {
  const cfg = { ...defaults(), ...(ctx?.cfg ?? {}) };
  const host = assertLoopbackHost(cfg.host ?? DEFAULT_HOST);
  const port = Number(cfg.port ?? DEFAULT_PORT);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw protocolError('INVALID_PORT', 400, `port must be an integer in 0..65535; got ${cfg.port}`);
  }
  const callbackUrl = assertLoopbackUrl(cfg.callbackUrl ?? DEFAULT_CALLBACK_URL, 'callbackUrl').toString();
  const callbackTimeoutMs = Number(cfg.callbackTimeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS);
  if (!Number.isSafeInteger(callbackTimeoutMs) || callbackTimeoutMs < 100 || callbackTimeoutMs > 120000) {
    throw protocolError('INVALID_CALLBACK_TIMEOUT', 400, 'callbackTimeoutMs must be in 100..120000');
  }
  const idleStallNotifyMs = Number(cfg.idleStallNotifyMs ?? DEFAULT_IDLE_STALL_NOTIFY_MS);
  if (!Number.isSafeInteger(idleStallNotifyMs) || idleStallNotifyMs < 0 || idleStallNotifyMs > 600000) {
    throw protocolError('INVALID_IDLE_STALL_NOTIFY_MS', 400, 'idleStallNotifyMs must be in 0..600000');
  }
  const inboundToken = resolveToken(ctx, {
    directKey: 'token',
    secretKey: 'tokenSecret',
    fileKey: 'tokenFile',
    defaultSecretName: 'PEER_STREAM_TOKEN',
    env: process.env,
  });
  const customSecret = cfg.tokenSecret && cfg.tokenSecret !== 'PEER_STREAM_TOKEN';
  if (inboundToken || cfg.token !== undefined || customSecret || cfg.tokenFile) {
    assertNonEmptyToken(inboundToken, 'peer-stream inbound token');
  }
  const callbackToken = resolveToken(ctx, {
    directKey: 'callbackToken',
    secretKey: 'callbackTokenSecret',
    fileKey: 'callbackTokenFile',
    defaultSecretName: 'PEER_CALLBACK_TOKEN',
  });
  const baseDir = ctx?.dataDir || ctx?.botDir || process.cwd();
  const stateFile = typeof cfg.stateFile === 'string' && cfg.stateFile.trim()
    ? cfg.stateFile.trim()
    : join(baseDir, 'peer-stream-state.json');
  const workerTag = sanitizeWorkerTag(typeof cfg.workerTag === 'string' ? cfg.workerTag : '');
  const strictFence = cfg.strictFence === true;

  return {
    host,
    port,
    inboundToken,
    callbackUrl,
    callbackToken,
    callbackTimeoutMs,
    idleStallNotifyMs,
    workerTag,
    stateFile,
    strictFence,
  };
}

function sendJson(res, status, payload, { close = false } = {}) {
  if (res.writableEnded) return;
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (close) headers.connection = 'close';
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const rawLength = req.headers['content-length'];
  if (rawLength !== undefined) {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      throw protocolError('BODY_TOO_LARGE', 413, `Request body exceeds ${limit} bytes`);
    }
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) {
      req.resume();
      throw protocolError('BODY_TOO_LARGE', 413, `Request body exceeds ${limit} bytes`);
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw protocolError('INVALID_JSON', 400, 'Request body must be valid JSON');
  }
}

async function pushToHost(host, event, opts) {
  if (typeof host?.pushEvent === 'function') {
    return await host.pushEvent(event, opts);
  }
  if (typeof host?.push === 'function') {
    return await host.push(event, opts);
  }
  throw protocolError('HOST_UNAVAILABLE', 503, 'World host push interface is unavailable');
}

async function postCallback({ url, token, timeoutMs, payload, signal, secretsToRedact = [] }) {
  if (!token) {
    return {
      ok: false,
      error: 'CALLBACK_TOKEN_MISSING',
      status: null,
      message: 'Main brain callback token is not configured',
    };
  }
  const target = assertLoopbackUrl(url, 'callbackUrl');
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const res = await fetch(target, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: combinedSignal,
    });
    const rawText = await res.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {}
    if (!res.ok) {
      const code = parsed?.error || `CALLBACK_HTTP_${res.status}`;
      const msg = redactSecrets(parsed?.message || rawText.slice(0, 240) || res.statusText, secretsToRedact);
      return { ok: false, error: String(code), status: res.status, message: msg };
    }
    return { ok: true, status: res.status, body: parsed };
  } catch (error) {
    const isTimeout = error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR';
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: isTimeout ? 'CALLBACK_TIMEOUT' : 'CALLBACK_REQUEST_FAILED',
      status: null,
      message: redactSecrets(rawMsg, secretsToRedact),
    };
  }
}

function peerConfigGroup(zh) {
  const owner = `world:${ID}`;
  const field = (type, title, description, extra = {}) => ({
    type,
    title,
    description,
    'x-hot': false,
    ...extra,
  });
  return {
    id: owner,
    owner,
    schema: {
      type: 'object',
      title: zh ? '主副事件流桥接' : 'Peer Event Stream Bridge',
      description: zh
        ? '仅绑定本地回环地址接收主脑派单/纠偏/取消指令，并向主脑本地回环回调回报状态。'
        : 'Binds exclusively on a loopback address for main-brain dispatch/steer/cancel and callback reporting.',
      properties: {
        'worlds.peer-stream.host': field('string', zh ? '监听地址（仅限回环）' : 'Listen Host (loopback only)',
          zh ? '仅允许 127.0.0.1、::1 或 localhost。' : 'Only 127.0.0.1, ::1, or localhost is permitted.'),
        'worlds.peer-stream.port': field('integer', zh ? '监听端口' : 'Listen Port',
          zh ? '副流回环端口（默认 7811）。' : 'Loopback HTTP port (default 7811).', { minimum: 0, maximum: 65535 }),
        'worlds.peer-stream.tokenSecret': field('string', zh ? '入站鉴权密钥名' : 'Inbound Token Secret Name',
          zh ? '从 .env 读取的入站 Bearer 密钥名（默认 PEER_STREAM_TOKEN）。' : 'Env secret name for inbound Bearer auth.'),
        'worlds.peer-stream.tokenFile': field('string', zh ? '入站密钥文件路径' : 'Inbound Token File',
          zh ? '可选密钥文件路径（POSIX 0600）。' : 'Optional token file path (POSIX 0600).'),
        'worlds.peer-stream.callbackUrl': field('string', zh ? '主脑回调 URL' : 'Main Brain Callback URL',
          zh ? '主脑接收副流回报的回环地址（默认 http://127.0.0.1:7801/v1/messages）。' : 'Loopback callback endpoint on main brain.'),
        'worlds.peer-stream.callbackTokenSecret': field('string', zh ? '回调鉴权密钥名' : 'Callback Token Secret Name',
          zh ? '向主脑回调使用的密钥名（默认 PEER_CALLBACK_TOKEN）。' : 'Env secret name for callback Bearer auth.'),
        'worlds.peer-stream.callbackTokenFile': field('string', zh ? '回调密钥文件路径' : 'Callback Token File',
          zh ? '可选回调密钥文件路径（POSIX 0600）。' : 'Optional callback token file path (POSIX 0600).'),
        'worlds.peer-stream.callbackTimeoutMs': field('integer', zh ? '回调超时（毫秒）' : 'Callback Timeout (ms)',
          zh ? '向主脑回调 HTTP 超时时间（默认 15000）。' : 'HTTP timeout for callback requests.', { minimum: 100, maximum: 120000 }),
        'worlds.peer-stream.idleStallNotifyMs': field('integer', zh ? '空闲停滞提醒防抖（毫秒）' : 'Idle-While-Running Notify Debounce (ms)',
          zh ? '运行中任务退回 idle 超过该时间未结单时自动向主脑发 needs_continue（0 为关闭，默认 8000）。' : 'Debounce ms before emitting needs_continue when running task returns to idle (0 disables, default 8000).', { minimum: 0, maximum: 600000 }),
        'worlds.peer-stream.workerTag': field('string', zh ? '节点标识（回调防碰撞）' : 'Worker Instance Tag',
          zh ? '可选：留空时自动按监听端口生成 p<port>，用于隔离多副流回调消息 ID。' : 'Optional worker tag for callback ID isolation (defaults to p<port>).'),
        'worlds.peer-stream.stateFile': field('string', zh ? '状态文件路径' : 'State File Path',
          zh ? '留空时默认保存在 <dataDir>/peer-stream-state.json。' : 'Defaults to <dataDir>/peer-stream-state.json.'),
        'worlds.peer-stream.strictFence': field('boolean', zh ? '严格四元组栅栏校验' : 'Strict 4-Tuple Fence Mode',
          zh ? '开启后 peer_report 工具也强制要求传齐 assignmentRev/epoch/hop/reportSeq（默认关闭以兼容旧调用方）。' : 'When true, peer_report also requires all 4 fence fields (assignmentRev, epoch, hop, reportSeq).'),
      },
    },
  };
}

export class PeerStreamWorld {
  id = ID;

  constructor(ctx) {
    this.ctx = ctx;
    this.host = null;
    this.server = null;
    this.settings = null;
    this.store = null;
    this.runPhase = null;
    this.boundAddress = null;
    this.lifecycle = Promise.resolve();
    this.sawBusyForCurrentHop = false;
    this.idleWhileRunningSince = null;
    this.idleStallTimer = null;
    this.stallNotifyInFlightKey = null;
    this.stallNotifyAbort = null;
    this.awaitingPostSteerExitFromTools = false;
    this.unsettledSteerIds = new Set();
    this.hostUsesSettledHook = false;
    this.lastTurnEnded = null;
    this.autoNudgeCountForHop = 0;
    this.sawToolsInCurrentTurn = false;
    this.sawReportInCurrentTurn = false;
  }

  enqueue(work) {
    const next = this.lifecycle.then(work);
    this.lifecycle = next.catch(() => {});
    return next;
  }

  address() {
    return this.boundAddress;
  }

  getWorkerTag() {
    if (this.settings?.workerTag) return this.settings.workerTag;
    const port = this.boundAddress?.port ?? this.settings?.port;
    if (Number.isSafeInteger(port) && port > 0) return `p${port}`;
    return '';
  }

  clearIdleStallTimer() {
    if (this.idleStallTimer) {
      clearTimeout(this.idleStallTimer);
      this.idleStallTimer = null;
    }
  }

  clearIdleStallTracking({ resetSawBusy = false } = {}) {
    this.clearIdleStallTimer();
    this.idleWhileRunningSince = null;
    if (resetSawBusy) {
      this.sawBusyForCurrentHop = false;
      this.autoNudgeCountForHop = 0;
      this.sawToolsInCurrentTurn = false;
      this.sawReportInCurrentTurn = false;
    }
  }

  scheduleIdleStallCheck(taskId, expectedAssignmentRev, expectedEpoch, expectedHop) {
    const delayMs = this.settings?.idleStallNotifyMs ?? DEFAULT_IDLE_STALL_NOTIFY_MS;
    if (delayMs <= 0 || this.idleStallTimer) return;
    const timer = setTimeout(() => {
      if (this.idleStallTimer === timer) this.idleStallTimer = null;
      void this.sendNeedsContinueNotification(taskId, expectedAssignmentRev, expectedEpoch, expectedHop);
    }, delayMs);
    timer.unref?.();
    this.idleStallTimer = timer;
  }

  onRunPhase(phase) {
    if (!phase || typeof phase.state !== 'string') return;
    const prevState = this.runPhase?.state ?? null;
    this.runPhase = phase;

    const state = phase.state;
    const activeTask = this.store?.activeTask() ?? null;

    if (BUSY_RUN_PHASES.has(state)) {
      this.sawBusyForCurrentHop = true;
      this.clearIdleStallTracking();
    } else if (state === 'backoff' || state === 'handoff') {
      this.clearIdleStallTracking();
    }

    if (state !== 'tools') {
      this.awaitingPostSteerExitFromTools = false;
    } else {
      this.sawToolsInCurrentTurn = true;
      if (!this.awaitingPostSteerExitFromTools && activeTask) {
        const unsettledIds = this.hostUsesSettledHook ? this.unsettledSteerIds : null;
        this.store.markPendingSteersDelivered(activeTask.taskId, { readBy: 'tools', unsettledIds });
      }
    }

    if (state === 'idle') {
      const isAwaitingAsync = Boolean(activeTask?.awaitingAsync);
      if (
        activeTask
        && !isAwaitingAsync
        && this.sawBusyForCurrentHop
        && activeTask.needsContinueNotifiedHop !== activeTask.hop
      ) {
        if (prevState !== 'idle' || this.idleWhileRunningSince === null) {
          this.idleWhileRunningSince = Date.now();
        }
        this.scheduleIdleStallCheck(
          activeTask.taskId,
          activeTask.assignmentRev,
          activeTask.epoch,
          activeTask.hop,
        );
      }
    }
  }

  onTurnEnded(context) {
    const kind = context?.kind ?? 'normal';
    this.lastTurnEnded = {
      at: new Date().toISOString(),
      kind,
      incompleteReason: context?.incompleteReason ?? null,
    };
    const hadTools = this.sawToolsInCurrentTurn;
    const hadReport = this.sawReportInCurrentTurn;
    this.sawToolsInCurrentTurn = false;
    this.sawReportInCurrentTurn = false;
    const activeTask = this.store?.activeTask() ?? null;
    if (
      this.host
      && activeTask
      && activeTask.status === 'running'
      && !activeTask.awaitingAsync
      && this.sawBusyForCurrentHop
      && !hadTools
      && !hadReport
      && kind === 'normal'
      && this.autoNudgeCountForHop < 1
    ) {
      this.autoNudgeCountForHop += 1;
      const nextReportSeq = (activeTask.reportSeq ?? 0) + 1;
      const wakeText = `[机械层提醒 task=${activeTask.taskId} assignmentRev=${activeTask.assignmentRev} epoch=${activeTask.epoch} hop=${activeTask.hop}/${activeTask.maxHops} nextReportSeq=${nextReportSeq}] 任务尚未结单，刚才的无工具纯文本回合不会对外送达。请直接继续执行未完步骤，或调用 peer_report 汇报进展/结单。`;
      void this.pushTaskWakeEvent(this.host, {
        task: activeTask,
        eventType: 'peer.steer',
        trigger: 'flush',
        wakeText,
        extraMeta: { kind: 'auto_nudge', nudgeCount: this.autoNudgeCountForHop },
      }).catch((err) => {
        this.host?.log?.warn?.('peer-stream.auto_nudge_failed', {
          taskId: activeTask.taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  onHandoffEnded() {}

  onEventsSettled(events, outcome) {
    if (!Array.isArray(events) || events.length === 0) return;
    this.hostUsesSettledHook = true;
    for (const ev of events) {
      const ids = [];
      if (typeof ev?.meta?.steerId === 'string') ids.push(ev.meta.steerId);
      if (Array.isArray(ev?.meta?.recoverySteerIds)) {
        for (const id of ev.meta.recoverySteerIds) {
          if (typeof id === 'string') ids.push(id);
        }
      }
      if (outcome === 'delivered') {
        for (const id of ids) this.unsettledSteerIds.delete(id);
      }
    }
  }

  computeStallStatus(snap) {
    const active = snap?.activeTask;
    if (!active || active.status !== 'running') {
      return { idleWhileRunningMs: 0, needsContinue: false, awaitingAsync: false };
    }
    const awaitingAsync = Boolean(active.awaitingAsync);
    if (awaitingAsync) {
      return { idleWhileRunningMs: 0, needsContinue: false, awaitingAsync: true };
    }
    const isIdle = this.runPhase?.state === 'idle';
    const idleWhileRunningMs = isIdle && this.idleWhileRunningSince !== null
      ? Math.max(0, Date.now() - this.idleWhileRunningSince)
      : 0;
    const threshold = this.settings?.idleStallNotifyMs ?? DEFAULT_IDLE_STALL_NOTIFY_MS;
    const thresholdElapsed = threshold > 0 && isIdle && this.idleWhileRunningSince !== null && idleWhileRunningMs >= threshold;
    const needsContinue = Boolean(active.needsContinueNotifiedAt) || thresholdElapsed;
    return { idleWhileRunningMs, needsContinue, awaitingAsync: false };
  }

  envPromptVars() {
    const addr = this.boundAddress;
    const host = addr?.address ?? this.ctx?.cfg?.host ?? DEFAULT_HOST;
    const port = addr?.port ?? this.ctx?.cfg?.port ?? DEFAULT_PORT;
    return {
      'peer.endpoint': `http://${host.includes(':') ? `[${host}]` : host}:${port}`,
    };
  }

  webUi(language = 'zh') {
    const zh = language === 'zh' || language === 'zh-Hant';
    const snap = this.store?.statusSnapshot();
    const active = snap?.activeTask;
    const running = Boolean(this.server && this.boundAddress);
    return {
      label: zh ? '自我进化 · 反向汇报' : 'Self Evolution · Reverse Report',
      lamps: [{
        label: zh ? '回环桥' : 'Loopback Bridge',
        state: running ? 'online' : 'offline',
        hint: running
          ? `${this.boundAddress.address}:${this.boundAddress.port}`
          : (zh ? '未启动' : 'Offline'),
      }],
      badges: [
        { label: zh ? '活跃任务' : 'Active Task', value: active ? active.taskId : (zh ? '空闲' : 'Idle'), tone: active ? 'on' : 'plain' },
        { label: 'Rev', value: snap?.assignmentRev ?? 0, tone: 'plain' },
        { label: 'Epoch', value: snap?.epoch ?? 0, tone: 'plain' },
        { label: zh ? '未读 Steer' : 'Unread Steers', value: snap?.unreadSteerCount ?? 0, tone: (snap?.unreadSteerCount ?? 0) > 0 ? 'on' : 'plain' },
        { label: zh ? '累计跳数' : 'Total Hops', value: snap?.totalHops ?? 0, tone: 'plain' },
        { label: zh ? '最近回报' : 'Last Report', value: snap?.lastReportAt ?? '-', tone: 'plain' },
      ],
      config: [peerConfigGroup(zh)],
      promptDocs: [{
        key: 'worlds.peer-stream.envPrompt',
        title: zh ? '自我进化 · 反向汇报 · 环境提示词' : 'Self Evolution · Reverse Report · Environment Prompt',
        description: zh
          ? '向副事件流模型注入静态回报纪律与四元组栅栏约束（动态状态由尾帧 gauge 承载）。'
          : 'Injects static peer_report usage and 4-tuple fence rules (volatile state moves to tail gauge).',
        path: envPromptPath,
        role: 'envPrompt',
        vars: [
          { name: 'peer.endpoint', description: zh ? '当前回环监听地址。' : 'Bound loopback endpoint.' },
        ],
      }],
    };
  }

  tools() {
    return [
      {
        ...PEER_REPORT_SPEC,
        handler: async (args, context) => this.handlePeerReport(args, context),
      },
    ];
  }

  async sendNeedsContinueNotification(taskId, expectedAssignmentRev, expectedEpoch, expectedHop) {
    const key = `${taskId}:${expectedAssignmentRev}:${expectedEpoch}:${expectedHop}`;
    if (this.stallNotifyInFlightKey === key) return;
    const settings = this.settings;
    const store = this.store;
    if (!this.host || !this.server || !settings || !store || !settings.callbackToken) return;
    if (this.runPhase?.state !== 'idle') return;
    const task = store.state.tasks[taskId];
    if (
      !task
      || task.status !== 'running'
      || task.assignmentRev !== expectedAssignmentRev
      || task.epoch !== expectedEpoch
      || task.hop !== expectedHop
      || task.awaitingAsync
      || task.needsContinueNotifiedHop === expectedHop
      || task.needsContinueNotifiedAt
    ) {
      return;
    }

    this.stallNotifyInFlightKey = key;
    try {
      const { seq, fence } = store.allocateNeedsContinueFence(
        taskId,
        expectedAssignmentRev,
        expectedEpoch,
        expectedHop,
      );
      const unreadSteerCount = store.unreadSteers(taskId).length;
      const payload = buildNeedsContinuePayload({
        taskId: task.taskId,
        seq,
        assignmentRev: fence.assignmentRev,
        hop: task.hop,
        maxHops: task.maxHops,
        epoch: task.epoch,
        workerTag: this.getWorkerTag(),
        unreadSteerCount,
      });
      const result = await postCallback({
        url: settings.callbackUrl,
        token: settings.callbackToken,
        timeoutMs: settings.callbackTimeoutMs,
        payload,
        signal: this.stallNotifyAbort?.signal,
        secretsToRedact: [settings.inboundToken, settings.callbackToken],
      });
      const outcome = store.recordNeedsContinueNotifyResult(taskId, {
        fence,
        ok: result.ok,
        reportId: payload.id,
        error: result.ok ? null : result.error,
      });
      if (outcome?.rejected) {
        this.host?.log?.warn?.('peer-stream.needs_continue_stale_ack_rejected', {
          taskId,
          code: outcome.code,
          fence,
        });
      } else if (!result.ok) {
        this.host?.log?.warn?.('peer-stream.needs_continue_notify_failed', {
          taskId,
          assignmentRev: expectedAssignmentRev,
          epoch: expectedEpoch,
          hop: expectedHop,
          error: result.error,
        });
      }
    } catch (error) {
      this.host?.log?.warn?.('peer-stream.needs_continue_notify_failed', {
        taskId,
        assignmentRev: expectedAssignmentRev,
        epoch: expectedEpoch,
        hop: expectedHop,
        error: error?.code || (error instanceof Error ? error.message : String(error)),
      });
    } finally {
      if (this.stallNotifyInFlightKey === key) {
        this.stallNotifyInFlightKey = null;
      }
    }
  }

  async sendBlockedNotification(task, attemptedHop) {
    const settings = this.settings;
    const store = this.store;
    if (!settings || !store || !settings.callbackToken) return;
    const { seq, fence } = store.allocateBlockedNotifyFence(task.taskId);
    const payload = buildMainCallbackPayload({
      taskId: task.taskId,
      seq,
      status: 'blocked',
      assignmentRev: fence.assignmentRev,
      hop: task.hop,
      maxHops: task.maxHops,
      epoch: task.epoch,
      workerTag: this.getWorkerTag(),
      summary: `HOP_LIMIT_EXCEEDED: attempted hop ${attemptedHop} exceeded maxHops ${task.maxHops}; worker stopped accepting hops for ${task.taskId}.`,
      nextSuggestedAction: 'Inspect worker state or dispatch a fresh taskId if more work is required.',
    });
    const result = await postCallback({
      url: settings.callbackUrl,
      token: settings.callbackToken,
      timeoutMs: settings.callbackTimeoutMs,
      payload,
      secretsToRedact: [settings.inboundToken, settings.callbackToken],
    });
    const outcome = store.recordBlockedNotifyResult(task.taskId, {
      fence,
      ok: result.ok,
      reportId: payload.id,
      error: result.ok ? null : result.error,
    });
    if (outcome?.rejected) {
      this.host?.log?.warn?.('peer-stream.blocked_notify_stale_ack_rejected', {
        taskId: task.taskId,
        code: outcome.code,
        fence,
      });
    } else if (!result.ok) {
      this.host?.log?.warn?.('peer-stream.blocked_notify_failed', {
        taskId: task.taskId,
        error: result.error,
      });
    }
  }

  async submitReport(rawArgs, { requireFence = false, signal = undefined } = {}) {
    if (!this.host || !this.settings || !this.store) {
      throw protocolError('PEER_STREAM_NOT_STARTED', 503, 'peer-stream world is not running');
    }
    const prepared = this.store.prepareReport(rawArgs, { requireFence });
    if (prepared.idempotent) {
      this.sawReportInCurrentTurn = true;
      return {
        ok: true,
        statusCode: 200,
        payload: {
          ok: true,
          idempotent: true,
          ...prepared.receipt,
        },
      };
    }

    const { input, fence, signature, assignmentRev, epoch, hop, maxHops, seq } = prepared;
    const payload = buildMainCallbackPayload({
      taskId: input.taskId,
      seq,
      status: input.status,
      assignmentRev,
      hop,
      maxHops,
      epoch,
      workerTag: this.getWorkerTag(),
      summary: input.summary,
      artifacts: input.artifacts,
      nextSuggestedAction: input.nextSuggestedAction,
    });

    const result = await postCallback({
      url: this.settings.callbackUrl,
      token: this.settings.callbackToken,
      timeoutMs: this.settings.callbackTimeoutMs,
      payload,
      signal,
      secretsToRedact: [this.settings.inboundToken, this.settings.callbackToken],
    });

    const finalOutcome = this.store.finalizeReport(input.taskId, {
      fence,
      ok: result.ok,
      status: input.status,
      awaitingAsync: input.awaitingAsync,
      reportId: payload.id,
      callbackStatus: result.status,
      serverSeq: result.body?.server_seq ?? null,
      signature,
      error: result.ok ? null : result.error,
    });

    if (finalOutcome.rejected) {
      this.host?.log?.warn?.('peer-stream.report_stale_ack_rejected', {
        taskId: input.taskId,
        code: finalOutcome.code,
        fence,
        expected: finalOutcome.expected,
      });
      return {
        ok: false,
        statusCode: 409,
        payload: {
          ok: false,
          error: finalOutcome.code,
          fenceRejected: true,
          taskId: input.taskId,
          assignmentRev,
          epoch,
          hop,
          seq,
          reportSeq: seq,
          expected: finalOutcome.expected,
          got: finalOutcome.got,
          message: `Report commit rejected by 4-tuple fence (${finalOutcome.code})`,
        },
      };
    }

    if (finalOutcome.accepted) {
      this.sawReportInCurrentTurn = true;
      if (!this.store.activeTask()) {
        this.clearIdleStallTracking({ resetSawBusy: true });
        this.unsettledSteerIds.clear();
      } else if (input.status === 'progress' && input.awaitingAsync) {
        this.clearIdleStallTracking();
      }
      return {
        ok: true,
        statusCode: 200,
        payload: {
          ok: true,
          idempotent: false,
          id: payload.id,
          device_id: payload.device_id,
          taskId: input.taskId,
          assignmentRev,
          epoch,
          hop,
          maxHops,
          seq,
          reportSeq: seq,
          status: input.status,
          callbackStatus: result.status,
          serverSeq: result.body?.server_seq ?? null,
        },
      };
    }

    return {
      ok: false,
      statusCode: result.status || 502,
      payload: {
        ok: false,
        error: result.error,
        status: result.status,
        taskId: input.taskId,
        assignmentRev,
        epoch,
        hop,
        seq,
        reportSeq: seq,
        message: result.message,
      },
    };
  }

  async handlePeerReport(args, context) {
    if (!this.host || !this.settings || !this.store) {
      return {
        text: JSON.stringify({ ok: false, error: 'PEER_STREAM_NOT_STARTED', message: 'peer-stream world is not running' }),
        failed: true,
      };
    }
    try {
      const outcome = await this.submitReport(args, {
        requireFence: Boolean(this.settings.strictFence),
        signal: context?.signal,
      });
      if (!outcome.ok) {
        return {
          text: JSON.stringify(outcome.payload),
          failed: true,
        };
      }
      return JSON.stringify(outcome.payload);
    } catch (error) {
      return {
        text: JSON.stringify({
          ok: false,
          error: error?.code || 'INVALID_REPORT',
          ...(error?.missing ? { missing: error.missing } : {}),
          ...(error?.expected !== undefined ? { expected: error.expected } : {}),
          ...(error?.got !== undefined ? { got: error.got } : {}),
          message: redactSecrets(error?.message || String(error), [this.settings.inboundToken, this.settings.callbackToken]),
        }),
        failed: true,
      };
    }
  }

  async pushTaskWakeEvent(host, { task, eventType, trigger, wakeText, extraMeta = {} }) {
    const snap = this.store?.statusSnapshot() ?? {
      epoch: task.epoch,
      assignmentRev: task.assignmentRev,
      activeTask: task.status === 'running' ? task : null,
      unreadSteerCount: 0,
    };
    const gauge = renderPeerGauge(snap);
    const trimmed = String(wakeText ?? '').trimEnd();
    const textWithGauge = trimmed ? `${trimmed}\n${gauge}` : gauge;

    return await pushToHost(
      host,
      {
        source: this.id,
        type: eventType,
        origin: 'internal',
        ts: new Date().toISOString(),
        senderKey: task.taskId,
        text: textWithGauge,
        meta: {
          taskId: task.taskId,
          kind: extraMeta.kind ?? task.lastKind,
          assignmentRev: task.assignmentRev,
          hop: task.hop,
          maxHops: task.maxHops,
          epoch: task.epoch,
          lastReportSeq: task.lastReportSeq ?? 0,
          nextReportSeq: (task.reportSeq ?? 0) + 1,
          ...extraMeta,
        },
      },
      { trigger },
    );
  }

  async handleHttpRequest(req, res) {
    const secrets = [this.settings.inboundToken, this.settings.callbackToken];
    try {
      const token = extractBearerToken(req.headers.authorization);
      if (!timingSafeTokenEqual(token, this.settings.inboundToken)) {
        sendJson(res, 401, { ok: false, error: 'UNAUTHORIZED', message: 'Valid Bearer token required' });
        return;
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && (url.pathname === '/v1/status' || url.pathname === '/status')) {
        const snap = this.store.statusSnapshot();
        const { idleWhileRunningMs, needsContinue, awaitingAsync } = this.computeStallStatus(snap);
        sendJson(res, 200, {
          ok: true,
          runPhase: this.runPhase ?? null,
          idleWhileRunningMs,
          needsContinue,
          awaitingAsync,
          lastTurnEnded: this.lastTurnEnded,
          address: this.boundAddress
            ? { host: this.boundAddress.address, port: this.boundAddress.port }
            : null,
          ...snap,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/tasks') {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const outcome = this.store.applyTaskAction(body);
        if (outcome.limitExceeded) {
          if (outcome.shouldNotifyBlocked) {
            await this.sendBlockedNotification(outcome.task, outcome.attemptedHop);
          }
          sendJson(res, 409, {
            ok: false,
            error: 'HOP_LIMIT_EXCEEDED',
            message: `Task ${outcome.task.taskId} exceeded maxHops (${outcome.task.maxHops})`,
            task: outcome.task,
          });
          return;
        }
        if (outcome.shouldWake) {
          this.clearIdleStallTracking({ resetSawBusy: true });
          if (outcome.steer?.id) {
            this.unsettledSteerIds.add(outcome.steer.id);
            if (this.runPhase?.state === 'tools') {
              this.awaitingPostSteerExitFromTools = true;
            }
          }
          if (outcome.task.status === 'cancelled') {
            this.unsettledSteerIds.clear();
          }
          await this.pushTaskWakeEvent(this.host, {
            task: outcome.task,
            eventType: outcome.eventType,
            trigger: outcome.trigger,
            wakeText: outcome.wakeText,
            extraMeta: outcome.steer?.id ? { steerId: outcome.steer.id } : {},
          });
        }
        sendJson(res, 200, {
          ok: true,
          trigger: outcome.trigger ?? null,
          alreadyTerminal: Boolean(outcome.alreadyTerminal),
          task: outcome.task,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/cancel') {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const outcome = this.store.cancelTask(body);
        if (outcome.shouldWake) {
          this.clearIdleStallTracking({ resetSawBusy: true });
          this.unsettledSteerIds.clear();
          await this.pushTaskWakeEvent(this.host, {
            task: outcome.task,
            eventType: outcome.eventType,
            trigger: 'interrupt',
            wakeText: outcome.wakeText,
            extraMeta: { kind: 'cancel' },
          });
        }
        sendJson(res, 200, {
          ok: true,
          trigger: outcome.shouldWake ? 'interrupt' : null,
          alreadyTerminal: Boolean(outcome.alreadyTerminal),
          task: outcome.task,
        });
        return;
      }

      if (req.method === 'POST' && (url.pathname === '/v1/report' || url.pathname === '/report')) {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const outcome = await this.submitReport(body, { requireFence: true });
        sendJson(res, outcome.statusCode, outcome.payload);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
        ? error.status
        : 500;
      const code = error?.code || 'INTERNAL_ERROR';
      const message = redactSecrets(error instanceof Error ? error.message : String(error), secrets);
      sendJson(
        res,
        status,
        {
          ok: false,
          error: code,
          ...(error?.missing ? { missing: error.missing } : {}),
          ...(error?.expected !== undefined ? { expected: error.expected } : {}),
          ...(error?.got !== undefined ? { got: error.got } : {}),
          message,
        },
        { close: status === 413 },
      );
    }
  }

  async requeueUnreadSteersOnStart(host, store) {
    const active = store.activeTask();
    if (!active) return;
    const unread = store.unreadSteers(active.taskId);
    if (unread.length === 0) return;

    const recoverySteerIds = unread.map((s) => s.id);
    for (const id of recoverySteerIds) this.unsettledSteerIds.add(id);

    try {
      await this.pushTaskWakeEvent(host, {
        task: active,
        eventType: 'peer.steer',
        trigger: 'flush',
        wakeText: formatStartupUnreadSteerWakeText(active, unread),
        extraMeta: { kind: 'steer', recovery: true, recoverySteerIds },
      });
    } catch (error) {
      host?.log?.warn?.('peer-stream.startup_requeue_failed', {
        taskId: active.taskId,
        error: error?.code || (error instanceof Error ? error.message : String(error)),
      });
    }
  }

  start(host) {
    return this.enqueue(async () => {
      if (this.server && this.host === host) return;
      await this.closeServer();
      const settings = resolveSettings(this.ctx);
      settings.inboundToken ||= loadOrCreateInboundToken(
        this.ctx?.dataDir || this.ctx?.stateDir || this.ctx?.botDir || process.cwd(),
      );
      const store = new PeerTaskStore(settings.stateFile);
      const server = createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      await new Promise((resolveListen, rejectListen) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          rejectListen(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolveListen();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(settings.port, settings.host);
      });
      this.host = host;
      this.settings = settings;
      this.store = store;
      this.server = server;
      this.boundAddress = server.address();
      this.runPhase = null;
      this.lastTurnEnded = null;
      this.clearIdleStallTracking({ resetSawBusy: true });
      this.stallNotifyInFlightKey = null;
      this.stallNotifyAbort = new AbortController();
      this.awaitingPostSteerExitFromTools = false;
      this.unsettledSteerIds.clear();
      this.hostUsesSettledHook = false;
      await this.requeueUnreadSteersOnStart(host, store);
    });
  }

  async closeServer() {
    this.clearIdleStallTracking({ resetSawBusy: true });
    this.stallNotifyAbort?.abort();
    this.stallNotifyAbort = null;
    this.stallNotifyInFlightKey = null;
    const server = this.server;
    this.server = null;
    this.boundAddress = null;
    this.host = null;
    if (!server) return;
    await new Promise((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    });
  }

  stop() {
    return this.enqueue(async () => {
      await this.closeServer();
      this.settings = null;
      this.store = null;
      this.runPhase = null;
      this.lastTurnEnded = null;
      this.unsettledSteerIds.clear();
      this.hostUsesSettledHook = false;
    });
  }
}

export default {
  id: ID,
  label: '自我进化 · 反向汇报',
  defaults,
  preflight(ctx) {
    resolveSettings(ctx);
  },
  create(ctx) {
    return new PeerStreamWorld(ctx);
  },
  describe: {
    tools: [
      {
        ...PEER_REPORT_SPEC,
        summary: TOOL_SUMMARIES.peer_report,
      },
    ],
    events: [
      {
        type: 'peer.dispatch',
        trigger: 'flush',
        description: {
          zh: '主脑通过 peer-stream 派发给副流的新任务指令。',
          en: 'A new task dispatched by the main brain to the worker stream.',
        },
      },
      {
        type: 'peer.steer',
        trigger: 'interrupt',
        description: {
          zh: '主脑中途插话纠偏指令，以 interrupt 模式立即打断并重引副流。',
          en: 'A mid-turn steering directive from the main brain delivered with interrupt.',
        },
      },
      {
        type: 'peer.cancel',
        trigger: 'interrupt',
        description: {
          zh: '主脑取消当前任务指令，以 interrupt 模式立即中止本轮。',
          en: 'A task cancellation directive delivered with interrupt.',
        },
      },
    ],
  },
};
