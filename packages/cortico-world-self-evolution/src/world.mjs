import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaults, ID, legacyConfigKeys, parseConfig } from './config.mjs';
import { JobManager } from './io/jobs.mjs';
import { posixShell, privateMode, windows } from './io/platform.mjs';
import { readLogView } from './io/proc.mjs';
import { collectEnvSecretValues, redactSecrets } from './io/redact.mjs';
import { SessionManager } from './io/sessions.mjs';
import { describeWorkspaceTools, getWorkspaceSpecs, WORKSPACE_EVENTS } from './specs.mjs';
import { workspaceJob } from './tools/job.mjs';
import { workspaceRun } from './tools/run.mjs';
const ENV_PROMPT_PATH = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
const ENV_PROMPT_TEMPLATE = readFileSync(ENV_PROMPT_PATH, 'utf8');
const TOOL_CAMEL = Object.freeze({
  workspace_read: 'workspaceRead', workspace_write: 'workspaceWrite', workspace_edit: 'workspaceEdit',
  workspace_search: 'workspaceSearch', workspace_run: 'workspaceRun', workspace_job: 'workspaceJob',
});

async function loadDefaultImpl(name) {
  if (name === 'workspace_read') return (await import('./tools/read.mjs')).workspaceRead;
  if (name === 'workspace_write') return (await import('./tools/edit.mjs')).workspaceWrite;
  if (name === 'workspace_edit') return (await import('./tools/edit.mjs')).workspaceEdit;
  if (name === 'workspace_search') return (await import('./tools/search.mjs')).workspaceSearch;
  if (name === 'workspace_run') return workspaceRun;
  if (name === 'workspace_job') return workspaceJob;
  throw new Error(`WORKSPACE_UNKNOWN_TOOL: ${name}`);
}

const fmtDur = ms => (ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`);
const fmtSize = b => (b < 1024 ? `${b}B` : b < 1048576 ? `${(b / 1024).toFixed(1).replace(/\.0$/, '')}KB` : `${(b / 1048576).toFixed(1).replace(/\.0$/, '')}MB`);
const NATIVE_MODEL_RE = /^(?:claude|gpt|o[134](?:-|$)|deepseek|qwen|kimi|glm|minimax|mistral|llama)/i;

function detectRobinProvider(ctx, hostRef) {
  const wire = ctx?.wireFormat ?? ctx?.cfg?.wireFormat;
  if (typeof wire === 'string' && wire.trim()) {
    if (/native/i.test(wire)) return false;
    if (/robin/i.test(wire)) return true;
  }
  const explicit = ctx?.provider ?? ctx?.cfg?.provider ?? process.env.WSE_PROVIDER ?? process.env.CORTICO_ACTIVE_PROVIDER;
  if (typeof explicit === 'string' && explicit.trim()) return /robin/i.test(explicit);
  try {
    const model = hostRef?.modelFacts?.model?.();
    if (typeof model === 'string' && model.trim()) {
      if (/robin/i.test(model)) return true;
      if (NATIVE_MODEL_RE.test(model)) return false;
    }
  } catch { /* fallback to default Robin */ }
  return true;
}

function renderPromptWithVars(template, vars) {
  return template.replace(/\{\{\s*([\w.]+)\s*(?:\|([^}]*))?\}\}/g, (whole, name, fallback) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) return whole;
    const value = vars[name] ?? '';
    if (value !== '') return value;
    return fallback === undefined ? '' : fallback.trim();
  }).trim();
}

async function deliverCompletion(host, rec, secretValues) {
  if (typeof host?.pushEvent !== 'function') return;
  const exitLabel = rec.code ?? rec.signal ?? 'null';
  const sessPart = rec.session ? `session=${rec.session} ` : '';
  const extras = [
    Number.isFinite(rec.durationMs) ? fmtDur(rec.durationMs) : null,
    Number.isFinite(rec.logBytes) ? fmtSize(rec.logBytes) : null,
    rec.reason,
  ].filter(Boolean).join(', ');
  const head = `JOB ${rec.id} ${sessPart}${rec.status} exit=${exitLabel}${extras ? ` (${extras})` : ''}`;
  const view = rec.logPath ? await readLogView(rec.logPath, 2048, { headRatio: 0.2 }).catch(() => null) : null;
  const body = view?.text ? view.text.replace(/\r?\n$/, '') : '';
  const text = redactSecrets([head, rec.logPath ? `log: ${rec.logPath}` : '', body].filter(Boolean).join('\n'), secretValues);
  return Promise.resolve(host.pushEvent({
    source: ID, type: 'workspace.job', senderKey: `workspace.job:${rec.id}`, origin: 'external',
    ts: new Date(rec.endedAt ?? Date.now()).toISOString(), text,
    meta: { jobId: rec.id, state: rec.status, ...(Number.isInteger(rec.code) && { code: rec.code }), ...(rec.session && { session: rec.session }) },
  }, { trigger: 'flush' })).catch(() => {});
}

const warnedWithoutFlag = new Set();

async function warnMigration(stateDir, keys) {
  await mkdir(stateDir, { recursive: true }).catch(() => {});
  try {
    await writeFile(join(stateDir, 'v3-migration-warned.flag'), '', { flag: 'wx', mode: privateMode });
    if (warnedWithoutFlag.delete(stateDir)) return;
  } catch (err) {
    if (err.code === 'EEXIST' || warnedWithoutFlag.has(stateDir)) return;
    warnedWithoutFlag.add(stateDir);
  }
  const shared = keys.includes('allowWrite') ? '，allowWrite 仍有效' : '';
  console.warn(`[workspace] 检测到 2.x 配置键 ${keys.join(', ')}。3.x 顺手优先，默认开放宿主机工作区与命令执行${shared}。2.x 默认沙箱版已迁至 cortico-world-super-agent。`);
}

/** Create a lightweight World instance: startup-only config/secrets, tool handlers, single-point redaction. */
export function createWorld(ctx = {}, deps = {}) {
  const config = parseConfig(ctx);
  const shell = windows ? 'PowerShell' : basename(posixShell);
  const legacyKeys = legacyConfigKeys(ctx);
  const secretValues = collectEnvSecretValues({
    ...(config.envDir && { botDir: config.envDir }),
    ...(config.dataDir && { dataDir: config.dataDir }),
  });
  const overrides = deps?.toolImpls ?? ctx?.toolImpls ?? {};
  const implCache = new Map();
  const pending = new Set();
  let hostRef = null;
  let jobManager = null;
  let sessionManager = null;
  let shutdown = new AbortController();

  const ensureJobs = () => {
    if (!jobManager || jobManager.closed) {
      jobManager = new JobManager({ stateDir: config.stateDir, onEvent: rec => deliverCompletion(hostRef, rec, secretValues) });
    }
    return jobManager;
  };
  const ensureSessions = () => {
    if (!sessionManager || sessionManager.closed) {
      sessionManager = new SessionManager({ stateDir: config.stateDir, onEvent: rec => deliverCompletion(hostRef, rec, secretValues) });
    }
    return sessionManager;
  };
  async function resolveImpl(name) {
    if (implCache.has(name)) return implCache.get(name);
    const impl = overrides[name] ?? overrides[TOOL_CAMEL[name]] ?? await loadDefaultImpl(name);
    if (typeof impl !== 'function') throw new Error(`WORKSPACE_TOOL_UNAVAILABLE: ${name}`);
    implCache.set(name, impl);
    return impl;
  }

  const specs = getWorkspaceSpecs(config);
  const handlers = new Map(specs.map(spec => [spec.name, async (args = {}, context = {}) => {
    if (shutdown.signal.aborted) throw new Error('WORKSPACE_CLOSED');
    const signal = context?.signal ? AbortSignal.any([shutdown.signal, context.signal]) : shutdown.signal;
    signal.throwIfAborted();
    const impl = await resolveImpl(spec.name);
    const toolCtx = {
      rootDir: config.rootDir, stateDir: config.stateDir, withHash: config.withHash, strictCritical: config.strictCritical,
      deploymentDir: ctx.deploymentDir ?? ctx.botDir, criticalPaths: ctx.criticalPaths,
      maxLogBytes: config.maxLogBytes, defaultWaitSec: config.defaultWaitSec, defaultTimeoutSec: config.defaultTimeoutSec,
      loginShell: config.loginShell, useScope: config.useScope,
      ...(config.permissions.has('execute') && { jobManager: ensureJobs(), sessionManager: ensureSessions() }), signal,
      ...(context?.integrity !== undefined && { integrity: context.integrity }),
    };
    const op = impl(args, toolCtx);
    pending.add(op);
    try {
      const out = await op;
      if (out && typeof out === 'object' && typeof out.text === 'string') {
        return { ...out, text: redactSecrets(out.text, secretValues) };
      }
      return redactSecrets(typeof out === 'string' ? out : String(out ?? ''), secretValues);
    } catch (err) {
      const rawMsg = err?.message ?? String(err);
      const safeMsg = redactSecrets(rawMsg, secretValues);
      if (safeMsg === rawMsg) throw err;
      throw new Error(safeMsg);
    } finally {
      pending.delete(op);
    }
  }]));

  return {
    id: ID,
    config,
    envPromptVars() {
      if (!config.permissions.size) return null;
      const isRobin = detectRobinProvider(ctx, hostRef);
      return {
        'workspace.root': config.rootDir, 'workspace.shell': shell,
        'workspace.syntaxHint': isRobin ? '' : '- 写入回执若报 `syntax` 错，立即按行号修复，不要整文件重写。',
      };
    },
    renderEnvPrompt() {
      const vars = this.envPromptVars() ?? { 'workspace.root': config.rootDir, 'workspace.shell': shell, 'workspace.syntaxHint': '' };
      return renderPromptWithVars(ENV_PROMPT_TEMPLATE, vars);
    },
    tools() { return specs.map(spec => ({ ...spec, handler: handlers.get(spec.name) })); },
    handlers,
    webUi(language = 'zh') {
      const zh = language === 'zh' || language === 'zh-Hant';
      return {
        label: zh ? '自我进化 · 工具' : 'Self Evolution · Tools',
        lamps: [{ label: zh ? '工作区' : 'Workspace', state: shutdown.signal.aborted ? 'offline' : 'online', hint: `${specs.length} tools` }],
        promptDocs: [{
          key: 'worlds.workspace.envPrompt', role: 'envPrompt', path: ENV_PROMPT_PATH,
          title: zh ? '自我进化 · 工具 · 环境提示词' : 'Self Evolution · Tools · Environment Prompt',
          description: zh ? '向模型说明工作区默认目录与核心操作规范。' : 'Describes default workspace root and core tool rules.',
          vars: [
            { name: 'workspace.root', description: zh ? '默认工作区根目录。' : 'Default workspace root directory.' },
            { name: 'workspace.shell', description: zh ? '脚本解释器。' : 'Script interpreter.' },
            { name: 'workspace.syntaxHint', description: zh ? '按模型通道渲染的语法检查提示（原生非 Robin 通道省略传输损坏归因）。' : 'Provider-aware syntax check hint.' },
          ],
        }],
      };
    },
    async start(host) {
      if (config.dataDir && config.rootDir === join(config.dataDir, 'workspace')) {
        await mkdir(config.rootDir, { recursive: true });
      }
      hostRef = host ?? null;
      if (shutdown.signal.aborted) shutdown = new AbortController();
      if (config.permissions.has('execute')) { ensureJobs(); ensureSessions(); }
      if (legacyKeys.length) {
        const notice = warnMigration(config.stateDir, legacyKeys).catch(() => {});
        pending.add(notice);
        notice.finally(() => pending.delete(notice));
      }
    },
    async stop(opts) {
      shutdown.abort();
      hostRef = null;
      const jm = jobManager;
      const sm = sessionManager;
      jobManager = null;
      sessionManager = null;
      await Promise.allSettled([
        jm?.dispose(opts?.cancelAll ? { cancelAll: true } : undefined),
        sm?.dispose(),
        ...pending,
      ]);
    },
  };
}

export default {
  id: ID, label: '自我进化 · 工具', defaults,
  preflight(ctx) { parseConfig(ctx); },
  create: createWorld,
  describe: { tools: describeWorkspaceTools(), events: WORKSPACE_EVENTS },
};
