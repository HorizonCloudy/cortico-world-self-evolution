import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import worldDef, {
  createWorld,
  defaults,
  DynamicOperatorWorld,
  DynamicWorldError,
  ERR,
  ID,
  LABEL,
  MAX_ENV_PROMPT_TOKENS,
  resolveSettings,
  TOOL_SPECS,
} from '../src/world.mjs';
import { estimateTokens } from '../src/experience-cards.mjs';

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('package.json & describe.json satisfy Cortico World API 6 manifest and live tool parity', () => {
  const pkg = JSON.parse(readFileSync(resolve(PKG_DIR, 'package.json'), 'utf8'));
  const describe = JSON.parse(readFileSync(resolve(PKG_DIR, 'describe.json'), 'utf8'));

  assert.equal(pkg.name, 'cortico-world-dynamic-operator');
  assert.equal(pkg.version, '0.1.1');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.cortico.kind, 'world');
  assert.equal(pkg.cortico.api, 6);
  assert.equal(pkg.cortico.describe, 'describe.json');
  assert.ok(pkg.keywords.includes('cortico-world'));
  assert.equal(typeof pkg.cortico.locales?.zh?.displayName, 'string');
  assert.equal(typeof pkg.cortico.locales?.en?.displayName, 'string');

  // WorldDefinition contract
  assert.equal(worldDef.id, ID);
  assert.equal(worldDef.label, LABEL);
  assert.equal(typeof worldDef.defaults, 'function');
  assert.equal(typeof worldDef.create, 'function');
  assert.equal(worldDef.defaults().enabled, false);

  const ctx = {
    id: worldDef.id,
    cfg: worldDef.defaults(),
    dataDir: PKG_DIR,
    botDir: PKG_DIR,
    repoRoot: PKG_DIR,
    secret: () => '',
  };
  worldDef.preflight(ctx);
  const instance = worldDef.create(ctx);
  assert.ok(instance instanceof DynamicOperatorWorld);
  assert.equal(instance.id, ID);

  // Describe parity with live tools() and ENV_PROMPT.md
  const liveTools = instance.tools();
  assert.equal(liveTools.length, 1);
  assert.equal(liveTools[0].name, 'world_operator');
  assert.equal(describe.tools.length, 1);
  assert.equal(describe.tools[0].name, liveTools[0].name);
  assert.equal(describe.tools[0].description, liveTools[0].description);
  assert.ok(isDeepStrictEqual(describe.tools[0].parameters, liveTools[0].parameters));
  assert.ok(isDeepStrictEqual(describe.tools[0].tags, liveTools[0].tags));

  const envRaw = readFileSync(resolve(PKG_DIR, 'ENV_PROMPT.md'), 'utf8');
  assert.equal(describe.prompts?.[0]?.key, `worlds.${ID}.envPrompt`);
  assert.equal(describe.prompts?.[0]?.role, 'envPrompt');
  assert.equal(describe.prompts?.[0]?.content, envRaw);

  // Verify webUi config paths exist in defaults()
  const uiZh = instance.webUi('zh');
  const uiEn = instance.webUi('en');
  assert.ok(uiZh.lamps.length > 0 && uiEn.lamps.length > 0);
  const defaultObj = defaults();
  for (const grp of uiZh.config) {
    assert.equal(grp.owner, `world:${ID}`);
    for (const key of Object.keys(grp.schema.properties)) {
      assert.ok(key.startsWith(`worlds.${ID}.`));
      const prop = key.slice(`worlds.${ID}.`.length);
      assert.notEqual(defaultObj[prop], undefined, `Missing default for config key ${prop}`);
    }
  }
});

test('empty registry reports a ready bridge and lists the six bundled guides separately', async t => {
  const world = createWorld(null, { enabled: true });
  t.after(() => world.stop());
  await world.start();
  const [op] = world.tools();
  const result = JSON.parse(await op.handler({ action: 'catalog' }));
  assert.equal(result.ok, true);
  assert.deepEqual(result.catalog, []);
  assert.match(result.hint, /ready.*no worlds registered.*registryPath/i);

  const dir = resolve(PKG_DIR, 'experience-cards');
  const index = JSON.parse(readFileSync(resolve(dir, 'index.json'), 'utf8'));
  assert.equal(result.bundledExperienceCards.length, 6);
  const prompt = world.environmentPrompt();
  assert.ok(estimateTokens(prompt) <= MAX_ENV_PROMPT_TOKENS);
  for (const { id, title, file } of index.cards) {
    const card = result.bundledExperienceCards.find(item => item.id === id);
    assert.equal(card.title, title);
    assert.ok(card.summary);
    assert.equal(card.path, resolve(dir, file));
    assert.ok(prompt.includes(id));
  }
});

test('ENV_PROMPT.md stays strictly <= 260 tokens raw and with large catalog', async () => {
  const rawEnv = readFileSync(resolve(PKG_DIR, 'ENV_PROMPT.md'), 'utf8');
  const rawTokens = estimateTokens(rawEnv);
  assert.ok(rawTokens <= MAX_ENV_PROMPT_TOKENS, `raw ENV_PROMPT.md tokens ${rawTokens} > ${MAX_ENV_PROMPT_TOKENS}`);

  // Register 12 verbose worlds and verify rendered environmentPrompt() stays <= 260 tokens
  const registry = Array.from({ length: 12 }, (_, i) => ({
    id: `optional-world-${i + 1}`,
    label: `Optional World ${i + 1}`,
    summary: `Long descriptive summary for optional dynamic operator world number ${i + 1}`,
    create: () => ({
      id: `optional-world-${i + 1}`,
      envPromptVars: () => ({}),
      tools: () => [],
      start: async () => {},
      stop: async () => {},
    }),
  }));

  const world = createWorld(null, { enabled: true, registry });
  const rendered = world.environmentPrompt();
  const renderedTokens = estimateTokens(rendered);
  assert.ok(
    renderedTokens <= MAX_ENV_PROMPT_TOKENS,
    `rendered ENV_PROMPT tokens ${renderedTokens} exceeded ${MAX_ENV_PROMPT_TOKENS}`,
  );
  assert.match(rendered, /\+\d+ more/);
  await world.stop();
});

test('createWorld(host, config) validates config, manages lifecycle, and cleans up resources on stop', async () => {
  // Invalid configurations rejected cleanly
  assert.throws(
    () => resolveSettings({ cfg: { defaultTtlMs: 0 } }),
    (err) => err instanceof DynamicWorldError && err.code === ERR.INVALID_CONFIG,
  );
  assert.throws(
    () => resolveSettings({ cfg: { transport: 'websocket' } }),
    (err) => err instanceof DynamicWorldError && err.code === ERR.INVALID_CONFIG,
  );
  assert.throws(
    () => createWorld(null, { registry: [{ id: 'bad' }] }),
    (err) => err instanceof DynamicWorldError && err.code === ERR.INVALID_CONFIG,
  );

  const events = [];
  const usageRecords = [];
  let childStops = 0;

  const host = {
    pushEvent: async (evt) => { events.push(evt); return evt; },
    reportUsage: (usage) => { usageRecords.push(usage); },
  };

  const world = createWorld(host, {
    enabled: true,
    defaultTtlMs: 5000,
    protectedIds: ['core-channel'],
    registry: [
      {
        id: 'calc-world',
        label: 'Calculator',
        summary: 'Arithmetic helper',
        create: () => ({
          id: 'calc-world',
          envPromptVars: () => ({}),
          tools: () => [
            {
              name: 'calc_add',
              description: 'Add two numbers.',
              parameters: {
                type: 'object',
                required: ['a', 'b'],
                properties: { a: { type: 'number' }, b: { type: 'number' } },
              },
              handler: async (args) => JSON.stringify({ sum: Number(args.a) + Number(args.b) }),
            },
          ],
          async start(childHost) {
            await childHost.pushEvent({ type: 'calc.ready', text: 'ready' });
            childHost.reportUsage({ promptTokens: 10, completionTokens: 2 });
          },
          async stop() {
            childStops += 1;
          },
        }),
      },
    ],
  });

  await world.start();
  assert.equal(world.started, true);
  const [opTool] = world.tools();
  assert.equal(opTool.name, TOOL_SPECS[0].name);

  // Mount and call via operator tool
  const mountOut = JSON.parse(await opTool.handler({ action: 'mount', id: 'calc-world' }));
  assert.equal(mountOut.ok, true);
  assert.equal(events.length, 1);
  assert.equal(usageRecords.length, 1);

  const callOut = JSON.parse(await opTool.handler({
    action: 'call',
    id: 'calc-world',
    tool: 'calc_add',
    args: { a: 7, b: 35 },
  }));
  assert.equal(callOut.ok, true);
  assert.equal(JSON.parse(callOut.output).sum, 42);

  // Protected whitelist enforced including self-unmount guard
  const selfUnmount = await opTool.handler({ action: 'unmount', id: ID });
  assert.equal(selfUnmount.failed, true);
  assert.equal(JSON.parse(selfUnmount.text).errorCode, ERR.PROTECTED_WORLD);

  const coreUnmount = await opTool.handler({ action: 'unmount', id: 'core-channel' });
  assert.equal(coreUnmount.failed, true);
  assert.equal(JSON.parse(coreUnmount.text).errorCode, ERR.PROTECTED_WORLD);

  // stop() tears down still-mounted child worlds cleanly
  await world.stop();
  assert.equal(world.started, false);
  assert.equal(childStops, 1);
  assert.equal(world.manager.listMounted().length, 0);

  // Restart works cleanly after stop()
  await world.start(host);
  assert.equal(world.started, true);
  const [opAfterRestart] = world.tools();
  const execOut = JSON.parse(await opAfterRestart.handler({
    action: 'exec',
    id: 'calc-world',
    tool: 'calc_add',
    args: { a: 1, b: 2 },
  }));
  assert.equal(execOut.ok, true);
  assert.equal(execOut.autoUnmounted, true);
  assert.equal(JSON.parse(execOut.output).sum, 3);
  assert.equal(childStops, 2);
  await world.stop();
});
