import { join, resolve } from 'node:path';

const MAIN = 'main';

function normalizeMemoryGuidance(guidance) {
  return guidance ?? { mode: 'full' };
}

function roundCaps(rounds, fallback) {
  return rounds ?? fallback;
}

export class SelfMemPersona {
  constructor(loaded, worlds = [], { mem = null, extraTools = [], extraSessions = [], promptPanelFactory = null } = {}) {
    if (!Array.isArray(extraSessions)) throw new TypeError('extraSessions must be an array');
    const sessionIds = new Set([MAIN]);
    for (const session of extraSessions) {
      sessionIds.add(session.id);
    }
    const cfg = loaded?.config?.selfMem ?? {};
    normalizeMemoryGuidance(cfg.memoryGuidance);
    this.config = cfg;
    this.agentId = cfg.agentId || cfg.botId || 'cortico-main';
    this.memoryDir = resolve(loaded.memoryDir || join(loaded.dataDir, 'self-mem'));
    this.facet = { tools: mem?.tools ?? [] };
    void worlds;
    void extraTools;
    void promptPanelFactory;
    roundCaps(cfg.rounds, { soft: 4, hard: 8 });
  }

  tools() {
    return this.facet.tools.map((decl) => ({
      ...decl,
      handler: async (args, ctx) => {
        ctx?.signal?.throwIfAborted?.();
        return decl.handler(args, ctx);
      },
    }));
  }
}

export function createSelfMemBot({ extraTools = [], extraSessions = [], mem = null, getCoreDefaults = () => ({}), promptPanelFactory = null } = {}) {
  const toolNames = [
    'self_memory_patch',
    'mem_ledger',
    'mem_search',
    'mem_read',
  ];
  return {
    id: 'self-mem',
    toolNames,
    defaults() {
      return {
        ...getCoreDefaults(),
        selfMem: {
          captureReasoning: true,
          memoryGuidance: normalizeMemoryGuidance(),
          memoryIngress: { enabled: false, host: '127.0.0.1', port: 8895, instance: 'main', ownerId: 'local-owner' },
          rounds: { soft: 4, hard: 8 },
        },
      };
    },
    build(loaded, worlds = []) {
      const persona = new SelfMemPersona(loaded, worlds, { mem, extraTools, extraSessions, promptPanelFactory });
      return {
        persona,
        onStart: (context) => persona.start?.(context),
      };
    },
  };
}
