import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamicWorldError, ERR } from './errors.mjs';
import {
  estimateTokens,
  loadExperienceCardFile,
  loadExperienceCardsFromDir,
  normalizeExperienceCard,
  renderPromptTemplate,
  truncateText,
} from './experience-cards.mjs';
import {
  DEFAULT_PROTECTED_WORLDS,
  DEFAULT_RESERVED_TOOL_NAMES,
  DynamicWorldManager,
} from './manager.mjs';
import { createSubprocessWorldFactory } from './subprocess-host.mjs';

export const ID = 'world-operator';
export const LABEL = 'Self Evolution · Experience Pack';

const ENV_PROMPT_PATH = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
const BUNDLED_EXPERIENCE_CARDS_DIR = fileURLToPath(new URL('../experience-cards', import.meta.url));
const ENV_PROMPT_TEMPLATE = readFileSync(ENV_PROMPT_PATH, 'utf8');
export const MAX_ENV_PROMPT_TOKENS = 260;

export const TOOL_SPECS = Object.freeze([
  {
    name: 'world_operator',
    description: 'On-demand dynamic World operator bridge: discover (catalog), mount, call, one-shot exec, unmount, or inspect status without mutating top-level tools.',
    tags: ['read', 'act'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['catalog', 'mount', 'call', 'exec', 'unmount', 'status'],
          description: 'Operation to run.',
        },
        id: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Target World ID.',
        },
        tool: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Sub-tool name.',
        },
        args: {
          type: 'object',
          description: 'Sub-tool arguments.',
        },
        ttlMs: {
          type: 'integer',
          minimum: 1,
          description: 'Idle TTL override (ms).',
        },
        force: {
          type: 'boolean',
          description: 'Force abort on unmount.',
        },
        config: {
          type: 'object',
          description: 'Per-mount config overrides.',
        },
      },
    },
  },
]);

export const TOOL_SUMMARIES = Object.freeze({
  world_operator: {
    zh: '按需发现、挂载、调用、单次闭环执行与卸载可选动态 World 算子。',
    en: 'Discover, mount, call, one-shot exec, and unmount optional dynamic World operators on demand.',
  },
});

export function defaults() {
  return {
    enabled: false,
    defaultTtlMs: 120_000,
    startTimeoutMs: 10_000,
    stopTimeoutMs: 4_000,
    drainTimeoutMs: 2_000,
    stopGraceMs: 1_500,
    maxReceiptChars: 2_400,
    maxToolOutputChars: 12_000,
    maxCatalogTokens: 110,
    transport: 'ipc',
    protectedIds: [...DEFAULT_PROTECTED_WORLDS],
    reservedToolNames: [...DEFAULT_RESERVED_TOOL_NAMES],
    registryPath: '',
    experienceCardsDir: '',
    registry: [],
  };
}

function assertPositiveInt(value, fieldName) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Config "${fieldName}" must be a positive integer; got ${value}`);
  }
}

function assertStringArray(value, fieldName) {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Config "${fieldName}" must be an array of non-empty strings`);
  }
}

export function resolveSettings(ctx = {}) {
  const base = defaults();
  const cfg = ctx?.cfg && typeof ctx.cfg === 'object' && !Array.isArray(ctx.cfg)
    ? ctx.cfg
    : (ctx && !('cfg' in ctx) && !('botDir' in ctx) && !('dataDir' in ctx) ? ctx : {});
  const raw = { ...base, ...cfg };

  assertPositiveInt(Number(raw.defaultTtlMs), 'defaultTtlMs');
  assertPositiveInt(Number(raw.startTimeoutMs), 'startTimeoutMs');
  assertPositiveInt(Number(raw.stopTimeoutMs), 'stopTimeoutMs');
  assertPositiveInt(Number(raw.drainTimeoutMs), 'drainTimeoutMs');
  assertPositiveInt(Number(raw.stopGraceMs), 'stopGraceMs');
  assertPositiveInt(Number(raw.maxReceiptChars), 'maxReceiptChars');
  assertPositiveInt(Number(raw.maxToolOutputChars), 'maxToolOutputChars');
  assertPositiveInt(Number(raw.maxCatalogTokens), 'maxCatalogTokens');

  if (raw.transport !== 'ipc' && raw.transport !== 'stdio') {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Config "transport" must be "ipc" or "stdio"; got ${raw.transport}`);
  }
  assertStringArray(raw.protectedIds, 'protectedIds');
  assertStringArray(raw.reservedToolNames, 'reservedToolNames');

  if (!Array.isArray(raw.registry)) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, 'Config "registry" must be an array');
  }
  for (const item of raw.registry) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim()) {
      throw new DynamicWorldError(ERR.INVALID_CONFIG, 'Every registry entry requires a non-empty string id');
    }
    if (typeof item.create !== 'function' && (!item.modulePath || typeof item.modulePath !== 'string')) {
      throw new DynamicWorldError(ERR.INVALID_CONFIG, `Registry entry "${item.id}" requires either create() or modulePath`);
    }
  }

  const protectedIds = [...new Set([ID, 'dynamic-operator', ...raw.protectedIds.map((s) => s.trim())])];
  const reservedToolNames = [...new Set([...DEFAULT_RESERVED_TOOL_NAMES, ...raw.reservedToolNames.map((s) => s.trim())])];

  return {
    enabled: raw.enabled !== false,
    defaultTtlMs: Number(raw.defaultTtlMs),
    startTimeoutMs: Number(raw.startTimeoutMs),
    stopTimeoutMs: Number(raw.stopTimeoutMs),
    drainTimeoutMs: Number(raw.drainTimeoutMs),
    stopGraceMs: Number(raw.stopGraceMs),
    maxReceiptChars: Number(raw.maxReceiptChars),
    maxToolOutputChars: Number(raw.maxToolOutputChars),
    maxCatalogTokens: Number(raw.maxCatalogTokens),
    transport: raw.transport,
    protectedIds,
    reservedToolNames,
    registryPath: typeof raw.registryPath === 'string' ? raw.registryPath.trim() : '',
    experienceCardsDir: typeof raw.experienceCardsDir === 'string' ? raw.experienceCardsDir.trim() : '',
    registry: [...raw.registry],
  };
}

function resolveFromBase(baseDir, targetPath) {
  if (!targetPath) return '';
  return isAbsolute(targetPath) ? targetPath : resolve(baseDir, targetPath);
}

function loadRegistryFile(registryPath) {
  const resolved = resolve(registryPath);
  if (!existsSync(resolved)) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Registry file not found: "${resolved}"`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(resolved, 'utf8'));
  } catch (error) {
    throw new DynamicWorldError(
      ERR.INVALID_CONFIG,
      `Invalid JSON in registry file "${resolved}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.worlds;
  if (!Array.isArray(list)) {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Registry file "${resolved}" must be an array or { worlds: [] }`);
  }
  return { baseDir: dirname(resolved), entries: list };
}

function buildWorldUiConfigGroups(zh) {
  return [
    {
      id: `world:${ID}`,
      owner: `world:${ID}`,
      schema: {
        type: 'object',
        title: zh ? '动态算子生命周期与平权预算' : 'Dynamic Operator Lifecycle & Parity Budget',
        description: zh
          ? '配置按需挂载世界默认 TTL、子进程回收宽限期与三段式回执字符上限。'
          : 'Configure default idle TTL, subprocess stop grace window, and 3-part mount receipt limits.',
        properties: {
          [`worlds.${ID}.defaultTtlMs`]: {
            type: 'integer',
            minimum: 1,
            title: zh ? '默认空闲 TTL（毫秒）' : 'Default Idle TTL (ms)',
            description: zh ? '未指定 ttlMs 时的默认自动回收窗口。' : 'Default idle reclamation window in milliseconds.',
          },
          [`worlds.${ID}.startTimeoutMs`]: {
            type: 'integer',
            minimum: 1,
            title: zh ? '挂载启动超时（毫秒）' : 'Start Timeout (ms)',
            description: zh ? '外部 World start() 的最大等待时长。' : 'Maximum wait for mounted World start().',
          },
          [`worlds.${ID}.stopTimeoutMs`]: {
            type: 'integer',
            minimum: 1,
            title: zh ? '卸载停止超时（毫秒）' : 'Stop Timeout (ms)',
            description: zh ? '卸载时等待 stop() 的最大时长。' : 'Maximum wait for stop() during unmount.',
          },
          [`worlds.${ID}.maxReceiptChars`]: {
            type: 'integer',
            minimum: 120,
            title: zh ? '挂载回执字符硬上限' : 'Mount Receipt Max Chars',
            description: zh ? '三段式挂载回执（ENV_PROMPT + 签名 + 经验卡）的字符硬预算。' : 'Hard character cap for 3-part mount receipts.',
          },
          [`worlds.${ID}.maxToolOutputChars`]: {
            type: 'integer',
            minimum: 120,
            title: zh ? '子工具输出字符硬上限' : 'Sub-tool Output Max Chars',
            description: zh ? 'call/exec 返回正文的最大内联字符数。' : 'Maximum inline characters returned by call/exec.',
          },
          [`worlds.${ID}.transport`]: {
            type: 'string',
            enum: ['ipc', 'stdio'],
            title: zh ? '子进程通信协议' : 'Subprocess Transport',
            description: zh ? '子进程 JSON-RPC 2.0 传输通道（ipc 或 stdio）。' : 'JSON-RPC 2.0 child transport (ipc or stdio).',
          },
          [`worlds.${ID}.registryPath`]: {
            type: 'string',
            title: zh ? '外部算子注册表路径' : 'Registry JSON Path',
            description: zh ? '可选：JSON 注册表文件路径。' : 'Optional path to dynamic Worlds registry JSON.',
          },
          [`worlds.${ID}.experienceCardsDir`]: {
            type: 'string',
            title: zh ? '经验卡目录路径' : 'Experience Cards Directory',
            description: zh ? '可选：存放 .json/.md 经验卡的目录路径。' : 'Optional directory containing .json/.md Experience Cards.',
          },
        },
      },
    },
  ];
}

export class DynamicOperatorWorld {
  #bundledExperienceCards = [];

  constructor(ctx = {}, options = {}) {
    this.id = ctx?.id || ID;
    this.ctx = ctx;
    this.settings = resolveSettings(ctx);
    this.defaultHost = options.defaultHost ?? null;
    this.host = null;
    this.started = false;
    this.manager = this.#createManager();
    this.#loadConfiguredCatalog(this.settings, this.manager);
  }

  #createManager() {
    const getHost = () => this.host ?? this.defaultHost;
    return new DynamicWorldManager({
      protectedIds: this.settings.protectedIds,
      reservedToolNames: this.settings.reservedToolNames,
      defaultTtlMs: this.settings.defaultTtlMs,
      startTimeoutMs: this.settings.startTimeoutMs,
      stopTimeoutMs: this.settings.stopTimeoutMs,
      drainTimeoutMs: this.settings.drainTimeoutMs,
      maxReceiptChars: this.settings.maxReceiptChars,
      maxToolOutputChars: this.settings.maxToolOutputChars,
      onEvent: (event, opts) => {
        const activeHost = getHost();
        if (activeHost && typeof activeHost.pushEvent === 'function') {
          void Promise.resolve(activeHost.pushEvent(event, opts)).catch(() => {});
        } else if (activeHost && typeof activeHost.onEvent === 'function') {
          activeHost.onEvent(event, opts);
        }
      },
      onUsage: (payload) => {
        const activeHost = getHost();
        if (activeHost && typeof activeHost.reportUsage === 'function') {
          activeHost.reportUsage(payload.usage, payload.opts);
        } else if (activeHost && typeof activeHost.onUsage === 'function') {
          activeHost.onUsage(payload);
        }
      },
      onLifecycle: (evt) => {
        const activeHost = getHost();
        if (evt.kind === 'log' && activeHost?.log?.[evt.level]) {
          activeHost.log[evt.level](`[${evt.id}] ${evt.message}`);
        }
      },
    });
  }

  #loadConfiguredCatalog(settings, manager) {
    const baseDir = this.ctx?.botDir || this.ctx?.repoRoot || process.cwd();

    if (existsSync(BUNDLED_EXPERIENCE_CARDS_DIR)) {
      const bundledCards = loadExperienceCardsFromDir(BUNDLED_EXPERIENCE_CARDS_DIR);
      manager.setExperienceCards(bundledCards);
      this.#bundledExperienceCards = Array.from(bundledCards, ([id, card]) => ({
        id,
        title: card.title,
        summary: card.whenToUse,
        path: resolve(BUNDLED_EXPERIENCE_CARDS_DIR, `${id}.md`),
      }));
    }

    if (settings.experienceCardsDir) {
      const cardsDir = resolveFromBase(baseDir, settings.experienceCardsDir);
      const cards = loadExperienceCardsFromDir(cardsDir);
      manager.setExperienceCards(cards);
    }

    const entriesToRegister = [];
    if (settings.registryPath) {
      const regFilePath = resolveFromBase(baseDir, settings.registryPath);
      const loaded = loadRegistryFile(regFilePath);
      for (const item of loaded.entries) {
        entriesToRegister.push({ item, itemBaseDir: loaded.baseDir });
      }
    }
    for (const item of settings.registry) {
      entriesToRegister.push({ item, itemBaseDir: baseDir });
    }

    for (const { item, itemBaseDir } of entriesToRegister) {
      let card = item.experienceCard ? normalizeExperienceCard(item.experienceCard, item.id) : null;
      if (!card && item.experienceCardPath) {
        card = loadExperienceCardFile(resolveFromBase(itemBaseDir, item.experienceCardPath), item.id);
      }
      let envPromptTemplate = item.envPromptTemplate ?? '';
      if (!envPromptTemplate && item.envPromptPath) {
        const pPath = resolveFromBase(itemBaseDir, item.envPromptPath);
        if (!existsSync(pPath)) {
          throw new DynamicWorldError(ERR.INVALID_CONFIG, `envPromptPath not found for "${item.id}": "${pPath}"`);
        }
        envPromptTemplate = readFileSync(pPath, 'utf8');
      }
      if (typeof item.create === 'function') {
        manager.register({
          ...item,
          ...(envPromptTemplate ? { envPromptTemplate } : {}),
          ...(card ? { experienceCard: card } : {}),
        });
      } else {
        const modPath = resolveFromBase(itemBaseDir, item.modulePath);
        manager.register(createSubprocessWorldFactory({
          id: item.id,
          label: item.label ?? item.id,
          summary: item.summary ?? '',
          modulePath: modPath,
          envPromptTemplate,
          experienceCard: card,
          toolNames: item.toolNames ?? [],
          protected: item.protected === true,
          transport: item.transport ?? settings.transport,
          stopGraceMs: item.stopGraceMs ?? settings.stopGraceMs,
          cwd: item.cwd ? resolveFromBase(itemBaseDir, item.cwd) : undefined,
          env: item.env,
          dataDir: this.ctx?.dataDir,
          botDir: this.ctx?.botDir,
          repoRoot: this.ctx?.repoRoot,
          timezone: this.ctx?.timezone,
          secrets: item.secrets,
        }));
      }
    }
  }

  envPromptVars() {
    const catalog = this.manager.listCatalog();
    if (catalog.length === 0) {
      const ids = this.#bundledExperienceCards.map(card => card.id).join(', ');
      const guides = ids ? `用 catalog 查看内置经验卡（仅供参考） ${ids}` : '';
      return { 'operator.catalog': `桥已就绪，尚未注册 World。${guides}` };
    }
    const maxBudget = this.settings.maxCatalogTokens;
    const parts = [];
    let usedTokens = 0;
    for (let i = 0; i < catalog.length; i += 1) {
      const item = catalog[i];
      const summary = item.summary ? `:${truncateText(item.summary, 36, '…')}` : '';
      const entryText = `${item.id}${summary}`;
      const cost = estimateTokens(entryText) + 2;
      if (parts.length > 0 && usedTokens + cost > maxBudget) {
        parts.push(`+${catalog.length - i} more`);
        break;
      }
      parts.push(entryText);
      usedTokens += cost;
    }
    return { 'operator.catalog': parts.join('; ') };
  }

  environmentPrompt() {
    const rendered = renderPromptTemplate(ENV_PROMPT_TEMPLATE, this.envPromptVars());
    if (estimateTokens(rendered) <= MAX_ENV_PROMPT_TOKENS) return rendered;
    // Hard safety cap so even exotic char mixtures never exceed 260 tokens
    let trimmed = rendered;
    while (trimmed.length > 32 && estimateTokens(trimmed) > MAX_ENV_PROMPT_TOKENS) {
      trimmed = truncateText(trimmed, Math.floor(trimmed.length * 0.9), '…');
    }
    return trimmed;
  }

  tools() {
    return [this.manager.createOperatorBridgeTool(TOOL_SPECS[0], this.#bundledExperienceCards)];
  }

  webUi(language = 'zh') {
    const zh = language === 'zh' || language === 'zh-Hant';
    const catalogCount = this.manager.listCatalog().length;
    const mountedCount = this.manager.listMounted().length;
    const metrics = this.manager.getMetrics();
    return {
      label: zh ? '自我进化 · 经验包' : LABEL,
      lamps: [
        {
          label: zh ? '算子桥' : 'Operator Bridge',
          state: this.started ? 'online' : 'offline',
          hint: this.started
            ? (zh ? `已就绪 · 已挂载 ${mountedCount} 个` : `Ready · ${mountedCount} mounted`)
            : (zh ? '待机' : 'Standby'),
        },
      ],
      badges: [
        { label: zh ? '已注册算子' : 'Registered', value: catalogCount, tone: catalogCount > 0 ? 'on' : 'plain' },
        { label: zh ? '活跃挂载' : 'Mounted', value: mountedCount, tone: mountedCount > 0 ? 'on' : 'plain' },
        { label: zh ? '拦截回调' : 'Fenced', value: metrics.interceptedCallbacks, tone: 'plain' },
      ],
      config: buildWorldUiConfigGroups(zh),
      promptDocs: [
        {
          key: `worlds.${ID}.envPrompt`,
          title: zh ? '自我进化 · 经验包 · 环境提示词' : 'Self Evolution · Experience Pack · Environment Prompt',
          description: zh
            ? '注入 <=260 tokens 超薄算子桥操作规范与紧凑目录索引。'
            : 'Injects ultra-thin <=260 token bridge rules and compact catalog index.',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            {
              name: 'operator.catalog',
              description: zh ? '已注册动态算子的紧凑单行目录索引。' : 'Compact inline index of registered dynamic Worlds.',
            },
          ],
        },
      ],
    };
  }

  async start(host) {
    this.settings = resolveSettings(this.ctx);
    this.host = host ?? this.defaultHost ?? null;
    if (this.started) return;
    // Recreate manager cleanly if restarted after a previous stop()
    if (this.#wasStopped) {
      this.manager = this.#createManager();
      this.#loadConfiguredCatalog(this.settings, this.manager);
      this.#wasStopped = false;
    }
    this.started = true;
  }

  #wasStopped = false;

  async stop() {
    this.started = false;
    this.#wasStopped = true;
    try {
      await this.manager.dispose({ includeProtected: true });
    } finally {
      this.host = null;
    }
  }
}

/**
 * Standard API 6 createWorld(host, config) factory entry (also accepts Cortico WorldContext).
 */
export function createWorld(hostOrCtx, config = undefined) {
  if (config !== undefined) {
    const ctx = {
      id: config?.id ?? ID,
      cfg: config ?? {},
      dataDir: config?.dataDir,
      botDir: config?.botDir,
      repoRoot: config?.repoRoot,
      timezone: config?.timezone,
    };
    return new DynamicOperatorWorld(ctx, { defaultHost: hostOrCtx ?? null });
  }
  const isWorldCtx = hostOrCtx && typeof hostOrCtx === 'object'
    && ('cfg' in hostOrCtx || 'botDir' in hostOrCtx || 'dataDir' in hostOrCtx || 'secret' in hostOrCtx);
  if (isWorldCtx) {
    return new DynamicOperatorWorld(hostOrCtx);
  }
  return new DynamicOperatorWorld({ id: ID, cfg: {} }, { defaultHost: hostOrCtx ?? null });
}

export default {
  id: ID,
  label: LABEL,
  defaults,
  preflight(ctx) {
    resolveSettings(ctx);
  },
  create(ctx) {
    return new DynamicOperatorWorld(ctx);
  },
  describe: {
    tools: TOOL_SPECS.map((spec) => ({
      ...spec,
      summary: TOOL_SUMMARIES[spec.name],
    })),
    events: [],
  },
};

export {
  DEFAULT_PROTECTED_WORLDS,
  DEFAULT_RESERVED_TOOL_NAMES,
  DynamicWorldError,
  DynamicWorldManager,
  ERR,
  createSubprocessWorldFactory,
};
