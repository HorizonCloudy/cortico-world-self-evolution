import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const WORKER_ROUNDS = Object.freeze({ soft: 24, hard: 30 });

function stripSelfPatchTools(tools) {
  return (tools ?? []).filter((tool) => tool?.name !== 'self_memory_patch');
}

function wrapWorkerPersona(persona, rounds) {
  if (!persona || typeof persona !== 'object') return persona;
  if (typeof persona.allowSelfPatch === 'boolean') {
    persona.allowSelfPatch = false;
  }
  const origTools = typeof persona.tools === 'function' ? persona.tools.bind(persona) : null;
  const origOwnToolNames = typeof persona.ownToolNames === 'function' ? persona.ownToolNames.bind(persona) : null;
  const origDeclareSessions = typeof persona.declareSessions === 'function'
    ? persona.declareSessions.bind(persona)
    : null;

  const descriptors = {
    ...(origTools ? {
      tools: {
        configurable: true,
        enumerable: true,
        value: () => stripSelfPatchTools(origTools()),
      },
    } : {}),
    ...(origOwnToolNames ? {
      ownToolNames: {
        configurable: true,
        enumerable: true,
        value: () => origOwnToolNames().filter((name) => name !== 'self_memory_patch'),
      },
    } : {}),
    ...(origDeclareSessions ? {
      declareSessions: {
        configurable: true,
        enumerable: true,
        value: () => origDeclareSessions().map((session) => {
          const sessionDesc = Object.getOwnPropertyDescriptors(session);
          if (typeof session.tools === 'function') {
            const boundTools = session.tools.bind(session);
            sessionDesc.tools = {
              configurable: true,
              enumerable: true,
              value: () => stripSelfPatchTools(boundTools()),
            };
          }
          const origRounds = typeof session.rounds === 'function' ? session.rounds.bind(session) : null;
          sessionDesc.rounds = {
            configurable: true,
            enumerable: true,
            value: () => {
              const current = origRounds ? origRounds() : {};
              return { ...current, soft: rounds.soft, hard: rounds.hard };
            },
          };
          return Object.create(Object.getPrototypeOf(session), sessionDesc);
        }),
      },
    } : {}),
  };

  return Object.create(Object.getPrototypeOf(persona), {
    ...Object.getOwnPropertyDescriptors(persona),
    ...descriptors,
  });
}

/**
 * 构造副事件流（peer-worker）的 BotDefinition：
 * - 传入 allowSelfPatch: false，机械移除 self_memory_patch（禁止修改主脑核心规则画布）
 * - 固定单次唤醒软/硬回合上限 { soft: 24, hard: 30 }
 */
export function createWorkerDefinition(
  createBaseDefinition,
  { intentions = true, rounds = WORKER_ROUNDS } = {},
) {
  if (typeof createBaseDefinition !== 'function') {
    throw new TypeError('createBaseDefinition must be a function');
  }
  const base = createBaseDefinition({ intentions, allowSelfPatch: false });
  return {
    ...base,
    defaults() {
      const baseDefaults = base.defaults();
      return {
        ...baseDefaults,
        displayName: 'Cortico · 副事件流',
        loop: {
          ...(baseDefaults.loop || {}),
          softCap: rounds.soft,
          hardCap: rounds.hard,
        },
        selfMem: {
          ...(baseDefaults.selfMem || {}),
          agentId: 'peer-worker',
          allowSelfPatch: false,
          rounds: { soft: rounds.soft, hard: rounds.hard },
        },
      };
    },
    describe: {
      ...(base.describe || {}),
      tools: stripSelfPatchTools(base.describe?.tools),
    },
    build(loaded, worlds = []) {
      const nextLoaded = {
        ...loaded,
        config: {
          ...(loaded?.config || {}),
          loop: {
            ...(loaded?.config?.loop || {}),
            softCap: rounds.soft,
            hardCap: rounds.hard,
          },
          selfMem: {
            ...(loaded?.config?.selfMem || {}),
            allowSelfPatch: false,
            rounds: { soft: rounds.soft, hard: rounds.hard },
          },
        },
      };
      const parts = base.build(nextLoaded, worlds);
      return {
        ...parts,
        persona: wrapWorkerPersona(parts.persona, rounds),
        async onStart(context) {
          if (process.env.WORKER_PAUSE_ON_START === '1' && existsSync(resolve(nextLoaded.rootDir, '../cutover-hold'))) {
            context.core?.bus?.setPaused?.(true);
          }
          await parts.onStart?.(context);
        },
      };
    },
  };
}

let defaultDefinition = null;
for (const candidateUrl of [
  new URL('./src/persona.mjs', import.meta.url),
  pathToFileURL(resolve(process.cwd(), 'src/persona.mjs')),
]) {
  if (existsSync(candidateUrl)) {
    const mod = await import(candidateUrl.href);
    const factory = mod.createPersonaDefinition ?? mod.createBaseDefinition ?? mod.default;
    if (typeof factory === 'function') {
      defaultDefinition = createWorkerDefinition(factory);
    }
    break;
  }
}

export default defaultDefinition;
