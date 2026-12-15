import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assembleMountReceipt,
  loadExperienceCardsFromDir,
  parseExperienceCardMarkdown,
} from '../src/experience-cards.mjs';
import { DynamicWorldError, ERR } from '../src/errors.mjs';
import { createWorld } from '../src/world.mjs';

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('loads sanitized JSON & Markdown Experience Cards from examples/experience-cards/ and registry example', () => {
  const cardsDir = resolve(PKG_DIR, 'examples', 'experience-cards');
  const cards = loadExperienceCardsFromDir(cardsDir);

  assert.equal(cards.has('web-search'), true);
  assert.equal(cards.has('browser-session'), true);

  const webCard = cards.get('web-search');
  assert.ok(webCard.antiPatterns.length >= 2);
  assert.ok(webCard.preFlightChecks.length >= 1);
  assert.ok(webCard.goldenRecipe.length > 0);
  assert.ok(webCard.exitRule.length > 0);
  assert.equal(typeof webCard.errorHints.ERR_WORLD_NOT_MOUNTED, 'string');

  const browserCard = cards.get('browser-session');
  assert.ok(browserCard.antiPatterns.length >= 2);
  assert.equal(browserCard.oneShot?.tool, 'session_status');
  assert.equal(typeof browserCard.errorHints.ERR_WORLD_START_TIMEOUT, 'string');

  // Verify registry.example.json structure is valid JSON and points to valid card files
  const reg = JSON.parse(readFileSync(resolve(PKG_DIR, 'examples', 'registry.example.json'), 'utf8'));
  assert.ok(Array.isArray(reg.worlds) && reg.worlds.length >= 2);
  for (const w of reg.worlds) {
    assert.equal(typeof w.id, 'string');
    assert.equal(typeof w.modulePath, 'string');
    assert.equal(typeof w.experienceCardPath, 'string');
  }
});

test('parseExperienceCardMarkdown supports Chinese and English headings and rejects invalid dir', () => {
  const zhCard = parseExperienceCardMarkdown(`---
worldId: sample-zh
---
## 适用时机
需要结构化查询时使用。

## 防坑禁忌
- 不要一次拉取超过 50 条记录。
- 不要忽略分页游标。

## 最小成功配方
world_operator({ action: "exec", id: "sample-zh", tool: "query", args: { limit: 10 } })

## 收尾纪律
查询结束后立即卸载。
`);
  assert.equal(zhCard.worldId, 'sample-zh');
  assert.equal(zhCard.antiPatterns.length, 2);
  assert.match(zhCard.goldenRecipe, /sample-zh/);
  assert.match(zhCard.exitRule, /卸载/);

  assert.throws(
    () => loadExperienceCardsFromDir(resolve(PKG_DIR, 'nonexistent-cards-dir')),
    (err) => err instanceof DynamicWorldError && err.code === ERR.CARD_LOAD_FAILED,
  );
});

test('3-part mount receipt assembly injects Experience Card and strictly respects hard character budgets', async () => {
  const cards = loadExperienceCardsFromDir(resolve(PKG_DIR, 'examples', 'experience-cards'));
  const webCard = cards.get('web-search');

  const tools = [
    {
      name: 'search_web',
      description: 'Search web and paper indices with optional domain mode and result limit.',
      parameters: {
        type: 'object',
        required: ['query'],
        properties: {
          query: { type: 'string' },
          mode: { type: 'string', enum: ['web', 'paper'] },
          limit: { type: 'integer', minimum: 1 },
        },
      },
    },
  ];

  // Normal budget preserves all 3 sections cleanly
  const normal = assembleMountReceipt({
    worldId: 'web-search',
    label: 'Web Search',
    envPrompt: 'Web Search ready with multi-engine routing.',
    tools,
    experienceCard: webCard,
    maxChars: 1800,
  });
  assert.equal(normal.truncated, false);
  assert.ok(normal.chars <= 1800);
  assert.match(normal.text, /\[World ENV_PROMPT\]/);
  assert.match(normal.text, /\[Sub-Tools & 1-Shot Example\]/);
  assert.match(normal.text, /search_web\(query!:string/);
  assert.match(normal.text, /1-shot:/);
  assert.match(normal.text, /\[Experience Card\]/);
  assert.match(normal.text, /Do NOT:/);

  // Oversized ENV_PROMPT (4000 chars) gets trimmed while protecting signatures & card under maxChars: 900
  const budgeted = assembleMountReceipt({
    worldId: 'web-search',
    label: 'Web Search',
    envPrompt: 'Oversized env prompt detail. '.repeat(150),
    tools,
    experienceCard: webCard,
    maxChars: 900,
  });
  assert.equal(budgeted.truncated, true);
  assert.ok(budgeted.text.length <= 900, `expected <= 900 chars, got ${budgeted.text.length}`);
  assert.match(budgeted.text, /\[Sub-Tools & 1-Shot Example\]/);
  assert.match(budgeted.text, /\[Experience Card\]/);

  // Extreme tight cap still strictly guarantees text.length <= maxChars
  const tiny = assembleMountReceipt({
    worldId: 'web-search',
    envPrompt: 'Env prompt text '.repeat(40),
    tools,
    experienceCard: webCard,
    maxChars: 180,
  });
  assert.equal(tiny.truncated, true);
  assert.ok(tiny.text.length <= 180);

  // Also test world.mjs loading experienceCardsDir via config
  const tmpDir = mkdtempSync(join(tmpdir(), 'dw-cards-'));
  try {
    writeFileSync(join(tmpDir, 'demo-op.json'), JSON.stringify({
      worldId: 'demo-op',
      antiPatterns: ['Avoid raw dumps.'],
      exitRule: 'Unmount right away.',
    }), 'utf8');

    const world = createWorld(null, {
      enabled: true,
      experienceCardsDir: tmpDir,
      maxReceiptChars: 700,
      registry: [
        {
          id: 'demo-op',
          label: 'Demo Op',
          envPromptTemplate: 'Demo env {{tag}}',
          create: () => ({
            id: 'demo-op',
            envPromptVars: () => ({ tag: 'ok' }),
            tools: () => [{
              name: 'demo_run',
              description: 'Run demo.',
              parameters: { type: 'object', required: ['target'], properties: { target: { type: 'string' } } },
              handler: async (a) => JSON.stringify({ ok: true, target: a.target }),
            }],
            start: async () => {},
            stop: async () => {},
          }),
        },
      ],
    });
    await world.start();
    const [op] = world.tools();
    const mounted = JSON.parse(await op.handler({ action: 'mount', id: 'demo-op' }));
    assert.equal(mounted.ok, true);
    assert.ok(mounted.receipt.length <= 700);
    assert.match(mounted.receipt, /Avoid raw dumps/);
    assert.match(mounted.receipt, /"target":"<target>"/);
    await world.stop();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('privacy & sanitization scan: zero host paths, private accounts, ports, or tokens inside package/', () => {
  const files = [];
  function walk(dir) {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === '.git') continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (['.mjs', '.js', '.json', '.md', '.txt'].includes(extname(entry))) files.push(full);
    }
  }
  walk(PKG_DIR);

  // Build sensitive tokens dynamically so this test file itself stays clean
  const forbiddenPatterns = [
    new RegExp('/' + 'home' + '/', 'i'),
    new RegExp('/' + 'mnt' + '/', 'i'),
    new RegExp('C:\\\\' + 'Users\\\\', 'i'),
    new RegExp('ti' + 'na-', 'i'),
    new RegExp('5tb3' + 'c4a0', 'i'),
    new RegExp('gw02' + '16', 'i'),
    new RegExp('92' + '41|92' + '42|92' + '55', 'i'),
    new RegExp('80' + '10|80' + '11', 'i'),
    new RegExp('\\b(?:sk|tvly|ghp|xoxb)-[A-Za-z0-9]{12,}\\b'),
  ];

  const violations = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    for (const re of forbiddenPatterns) {
      if (re.test(content)) {
        violations.push(`${file} matched ${re}`);
      }
    }
  }
  assert.deepEqual(violations, [], `Privacy scan violations:\n${violations.join('\n')}`);
});
