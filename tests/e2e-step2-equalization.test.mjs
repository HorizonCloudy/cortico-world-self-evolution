import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import operatorWorldDef, {
  createWorld as createOperatorWorld,
  DynamicWorldManager,
  ERR,
  createSubprocessWorldFactory,
} from '../packages/cortico-world-dynamic-operator/src/world.mjs';
import {
  assembleMountReceipt,
  estimateTokens,
  formatExperienceCard,
  loadExperienceCardsFromDir,
  parseExperienceCardMarkdown,
} from '../packages/cortico-world-dynamic-operator/src/experience-cards.mjs';
import selfEvoWorldDef from '../packages/cortico-world-self-evolution/src/world.mjs';
import peerStreamWorldDef from '../packages/cortico-world-peer-stream/src/world.mjs';
import {
  aggregateCache,
  aggregateEpisodes,
  assertPrivacyClean,
  distillFromFiles,
  findPrivacyViolations,
  sanitizeText,
} from '../toolkit/experience-distiller/distill_experience.mjs';

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const BUNDLE_DIR = resolve(TESTS_DIR, '..');
const OPERATOR_DIR = resolve(BUNDLE_DIR, 'packages', 'cortico-world-dynamic-operator');
const CARDS_DIR = resolve(OPERATOR_DIR, 'experience-cards');
const DOCS_DIR = resolve(BUNDLE_DIR, 'docs');

const EXPECTED_CARD_IDS = [
  'workspace-shell',
  'workspace-edit',
  'delegation-peer',
  'intentions-and-state',
  'browser-and-network',
  'ops-verification',
];

function joinParts(...parts) {
  return parts.join('');
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

test('Step 2 cards: cortico-world-dynamic-operator loads all 6 official cards <= 350 tokens (raw & formatted)', () => {
  const loaded = loadExperienceCardsFromDir(CARDS_DIR);
  const indexObj = JSON.parse(readFileSync(resolve(CARDS_DIR, 'index.json'), 'utf8'));

  assert.equal(loaded.size, 6, 'index.json must not pollute loaded card map');
  assert.equal(indexObj.cards.length, 6);
  assert.equal(indexObj.tokenBudgetMax, 350);

  for (const id of EXPECTED_CARD_IDS) {
    assert.equal(loaded.has(id), true, `Missing official card "${id}"`);
    const rawMd = readFileSync(resolve(CARDS_DIR, `${id}.md`), 'utf8');
    const parsed = parseExperienceCardMarkdown(rawMd, id);
    const formatted = formatExperienceCard(parsed);

    const rawTokens = estimateTokens(rawMd);
    const fmtTokens = estimateTokens(formatted);

    assert.ok(rawTokens <= 350, `Card "${id}" rawTokens=${rawTokens} > 350`);
    assert.ok(fmtTokens <= 350, `Card "${id}" formattedTokens=${fmtTokens} > 350`);

    const idxEntry = indexObj.cards.find((c) => c.id === id);
    assert.ok(idxEntry, `Missing index.json entry for "${id}"`);
    assert.equal(idxEntry.rawChars, rawMd.length);
    assert.equal(idxEntry.rawTokens, rawTokens);
    assert.equal(idxEntry.formattedChars, formatted.length);
    assert.equal(idxEntry.formattedTokens, fmtTokens);
    assert.equal(idxEntry.withinBudget, true);

    const receipt = assembleMountReceipt({
      worldId: id,
      label: parsed.title,
      envPrompt: `${parsed.title} ready.`,
      tools: [
        {
          name: `${id.replace(/-/g, '_')}_exec`,
          description: `Execute ${id} operation safely.`,
          parameters: {
            type: 'object',
            required: ['action'],
            properties: { action: { type: 'string' } },
          },
        },
      ],
      experienceCard: parsed,
      maxChars: 2400,
    });
    assert.equal(receipt.truncated, false);
    assert.ok(receipt.chars <= 2400);
    assert.match(receipt.text, /\[World ENV_PROMPT\]/);
    assert.match(receipt.text, /\[Sub-Tools & 1-Shot Example\]/);
    assert.match(receipt.text, /\[Experience Card\]/);
  }
});

test('Step 1 + Step 2 E2E: default preloaded cards, catalog -> mount -> call/exec -> unmount, and SIGKILL zero-orphan reap', async () => {
  // Confirm Step 1 & Step 2 Worlds satisfy API 6 definitions
  assert.equal(selfEvoWorldDef.id, 'workspace');
  assert.equal(peerStreamWorldDef.id, 'peer-stream');
  assert.equal(operatorWorldDef.id, 'world-operator');

  const workDir = mkdtempSync(join(tmpdir(), 'step2-e2e-'));
  const shellFixturePath = join(workDir, 'shell-world.mjs');
  const hungFixturePath = join(workDir, 'hung-world.mjs');
  const grandchildPidFile = join(workDir, 'grandchild.pid');

  writeFileSync(shellFixturePath, `
    export default {
      id: 'workspace-shell',
      label: 'Workspace Shell',
      defaults: () => ({ enabled: false }),
      create() {
        return {
          id: 'workspace-shell',
          envPromptVars: () => ({}),
          tools: () => [
            {
              name: 'sub_shell_run',
              description: 'Execute bounded shell command in isolated worker.',
              tags: ['act'],
              parameters: {
                type: 'object',
                required: ['script'],
                properties: { script: { type: 'string' } },
                additionalProperties: false,
              },
              handler: async (args) => JSON.stringify({
                ok: true,
                echo: args.script,
                workerPid: process.pid,
              }),
            },
          ],
          start: async () => {},
          stop: async () => {},
        };
      },
    };
  `, 'utf8');

  writeFileSync(hungFixturePath, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    export default {
      id: 'hung-orphan-world',
      label: 'Hung Orphan World',
      defaults: () => ({ enabled: false }),
      create() {
        let timer = null;
        return {
          id: 'hung-orphan-world',
          envPromptVars: () => ({}),
          tools: () => [
            {
              name: 'hung_probe',
              description: 'Return worker pid for orphan verification.',
              tags: ['read'],
              parameters: { type: 'object', properties: {} },
              handler: async () => JSON.stringify({ workerPid: process.pid }),
            },
          ],
          async start() {
            timer = setInterval(() => {}, 50);
            const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
              stdio: 'ignore',
            });
            writeFileSync(${JSON.stringify(grandchildPidFile)}, String(grandchild.pid), 'utf8');
          },
          async stop() {
            await new Promise(() => {});
          },
        };
      },
    };
  `, 'utf8');

  const exits = [];
  // Use default configuration (omit experienceCardsDir) so bundled experience-cards/ must auto-load
  const world = createOperatorWorld(null, {
    enabled: true,
    stopTimeoutMs: 2500,
    stopGraceMs: 120,
    registry: [
      {
        id: 'workspace-shell',
        label: 'Workspace Shell',
        summary: 'Isolated shell execution worker.',
        modulePath: shellFixturePath,
        toolNames: ['sub_shell_run'],
        transport: 'ipc',
      },
    ],
  });

  // Also test SIGKILL zero-orphan reap via DynamicWorldManager + createSubprocessWorldFactory
  const orphanMgr = new DynamicWorldManager({ stopTimeoutMs: 2500 });
  orphanMgr.register(createSubprocessWorldFactory({
    id: 'hung-orphan-world',
    label: 'Hung Orphan World',
    modulePath: hungFixturePath,
    stopGraceMs: 120,
    onProcessExit: (info) => exits.push(info),
  }));

  try {
    await world.start();
    const [op] = world.tools();

    // 1. catalog
    const cat = JSON.parse(await op.handler({ action: 'catalog' }));
    assert.equal(cat.ok, true);
    const shellEntry = cat.catalog.find((item) => item.id === 'workspace-shell');
    assert.ok(shellEntry);
    assert.equal(shellEntry.mounted, false);
    assert.equal(shellEntry.hasExperienceCard, true, 'bundled Experience Card must preload under default config');

    // 2. mount -> 3-part receipt contains real workspace-shell Experience Card
    const mounted = JSON.parse(await op.handler({ action: 'mount', id: 'workspace-shell' }));
    assert.equal(mounted.ok, true);
    assert.equal(mounted.refCount, 1);
    assert.ok(mounted.receipt.length <= 2400);
    assert.match(mounted.receipt, /\[World ENV_PROMPT\]/);
    assert.match(mounted.receipt, /\[Sub-Tools & 1-Shot Example\]/);
    assert.match(mounted.receipt, /\[Experience Card\]/);
    assert.match(mounted.receipt, /workspace_continue/);
    assert.match(mounted.receipt, /action="wait"/);

    // 3. call -> executes in isolated subprocess (distinct PID)
    const callRes = JSON.parse(await op.handler({
      action: 'call',
      id: 'workspace-shell',
      tool: 'sub_shell_run',
      args: { script: 'echo step2-ok' },
    }));
    assert.equal(callRes.ok, true);
    const callPayload = JSON.parse(callRes.output);
    assert.equal(callPayload.echo, 'echo step2-ok');
    assert.notEqual(callPayload.workerPid, process.pid);
    assert.equal(isPidAlive(callPayload.workerPid), true);

    // Protected world guard refuses unmounting core worlds
    for (const protId of ['world-operator', 'workspace', 'peer-stream', 'channel-gateway']) {
      const denied = await op.handler({ action: 'unmount', id: protId });
      assert.equal(denied.failed, true);
      assert.equal(JSON.parse(denied.text).errorCode, ERR.PROTECTED_WORLD);
    }

    // 4. unmount -> reaps worker cleanly
    const unmounted = JSON.parse(await op.handler({ action: 'unmount', id: 'workspace-shell' }));
    assert.equal(unmounted.ok, true);
    assert.equal(unmounted.unmounted, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(isPidAlive(callPayload.workerPid), false);

    // 5. one-shot exec -> mount + call + auto-unmount closed loop
    const execRes = JSON.parse(await op.handler({
      action: 'exec',
      id: 'workspace-shell',
      tool: 'sub_shell_run',
      args: { script: 'echo oneshot' },
    }));
    assert.equal(execRes.ok, true);
    assert.equal(execRes.autoUnmounted, true);
    assert.match(execRes.receipt, /\[Experience Card\]/);
    const execPayload = JSON.parse(execRes.output);
    assert.equal(execPayload.echo, 'echo oneshot');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(isPidAlive(execPayload.workerPid), false);

    const status = JSON.parse(await op.handler({ action: 'status' }));
    assert.equal(status.mounted.length, 0);

    // 6. Subprocess hang -> SIGKILL (-pid) zero orphan grandchildren
    await orphanMgr.mount('hung-orphan-world');
    const hungOut = JSON.parse(await orphanMgr.callTool('hung_probe', {}, { worldId: 'hung-orphan-world' }));
    const grandchildPid = Number(readFileSync(grandchildPidFile, 'utf8').trim());
    assert.equal(isPidAlive(hungOut.workerPid), true);
    assert.equal(isPidAlive(grandchildPid), true);

    const forceReap = await orphanMgr.unmount('hung-orphan-world');
    assert.equal(forceReap.unmounted, true);
    assert.equal(exits.length, 1);
    assert.equal(exits[0].signal, 'SIGKILL');

    await new Promise((r) => setTimeout(r, 50));
    assert.equal(isPidAlive(hungOut.workerPid), false, 'hung worker PID must be reaped');
    assert.equal(isPidAlive(grandchildPid), false, 'grandchild PID must be reaped with zero orphans');
  } finally {
    await orphanMgr.dispose();
    await world.stop();
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('Experience distiller: deterministic aggregation + PII redaction on synthetic telemetry and official 44k baseline integrity', () => {
  const workDir = mkdtempSync(join(tmpdir(), 'step2-distill-e2e-'));
  try {
    const cachePath = join(workDir, 'cache.json');
    const episodesPath = join(workDir, 'episodes.jsonl');
    const outDirA = join(workDir, 'out-a');
    const outDirB = join(workDir, 'out-b');

    const synHome = `${joinParts('/', 'home', '/')}devuser/secret-repo`;
    const synMnt = `${joinParts('/', 'mnt', '/')}data9/private-drop`;
    const synEmail = joinParts('devuser', '@', 'example.org');
    const synAcct = joinParts('acct_', 'cafebabe9988');
    const synKey = `${joinParts('sk-', 'proj-')}AbCdEfGhIjKlMnOpQrStUvWx`;
    const synIp = joinParts('192', '.', '168', '.', '42', '.', '7');
    const synPort = joinParts('92', '41');
    const synWorkerA = joinParts('ne', 'on');
    const synWorkerB = joinParts('car', 'bon');
    const synToolGateway = joinParts('coo', 'dock_use');
    const synToolIntentions = joinParts('ti', 'na_intentions');
    const synTaskId = joinParts('w', '999', '-e2e-syn');

    const mockCache = {
      schemaVersion: 1,
      updatedAt: '2026-12-14T00:00:00Z',
      files: {
        runA: {
          minTs: 1797100000,
          maxTs: 1797140000,
          kitHits: [[1797120000, 'dispatch'], [1797120300, joinParts('apk-', 'audit')]],
          full: {
            totalCalls: 120,
            uniqueRounds: 70,
            failedCalls: 12,
            totalReceiptChars: 64000,
            durs: [20, 40, 80, 200],
            syntaxGateHits: 1,
            dollarGlueHits: 3,
            escapedPercentHits: 2,
            suspiciousCalls: 4,
            rewriteReworkEst: 2,
            emptyTail0bCount: 2,
            maxEmptyTailStreak: 2,
            duplicateCalls: 5,
            bgJobsStarted: 4,
            autoWakeSignals: 4,
            bgWaitCalls: 3,
            bgTailCalls: 3,
            toolCounts: {
              workspace_run: 70,
              [synToolIntentions]: 30,
              [synToolGateway]: 20,
            },
            failedByTool: {
              workspace_run: 2,
              [synToolIntentions]: 9,
              [synToolGateway]: 1,
            },
          },
        },
      },
    };

    const mockEpisodes = [
      JSON.stringify({
        event: 'dispatch',
        taskId: synTaskId,
        target: synWorkerB,
        ts: '2026-12-13T10:00:00Z',
        briefPath: synHome,
        goal: `Audit ${synMnt} ${synEmail} ${synAcct} ${synIp}:${synPort} ${synKey}`,
      }),
      JSON.stringify({
        event: 'cancel',
        taskId: synTaskId,
        target: synWorkerB,
        ts: '2026-12-13T10:04:00Z',
        reason: `502 gateway timeout at ${synIp}:${synPort} (${synKey})`,
      }),
      JSON.stringify({
        event: 'dispatch',
        taskId: synTaskId,
        target: synWorkerA,
        ts: '2026-12-13T10:05:00Z',
      }),
      JSON.stringify({
        event: 'finish',
        taskId: synTaskId,
        target: synWorkerA,
        outcome: 'done',
        wallSec: 95.2,
        kitUsed: ['dispatch', joinParts('win', 'build')],
        ts: '2026-12-13T10:06:35Z',
        note: `Delivered cleanly for ${synEmail}`,
      }),
    ].join('\n');

    writeFileSync(cachePath, JSON.stringify(mockCache), 'utf8');
    writeFileSync(episodesPath, mockEpisodes, 'utf8');

    const resA = distillFromFiles({
      cachePath,
      episodesPath,
      outDir: outDirA,
      nowIso: '2026-12-14T00:00:00Z',
    });
    const resB = distillFromFiles({
      cachePath,
      episodesPath,
      outDir: outDirB,
      nowIso: '2026-12-14T00:00:00Z',
    });

    // Deterministic aggregation across repeated runs
    const norm = (s) => ({ ...s, generatedAt: 'FIXED' });
    assert.deepEqual(norm(resA.stats), norm(resB.stats));

    assert.equal(resA.stats.summary.totalCalls, 120);
    assert.equal(resA.stats.summary.failedCalls, 12);
    assert.equal(resA.stats.episodes.totalTasks, 1);
    assert.equal(resA.stats.episodes.retryTasks, 1);
    assert.equal(resA.stats.episodes.cancelledAttempts, 1);
    assert.deepEqual(resA.stats.episodes.byTarget, { 'worker-a': 1 });
    assert.equal(resA.stats.kitUsage['package-audit-skill'], 1);

    const toolNames = new Set(resA.stats.toolBreakdown.map((t) => t.tool));
    assert.equal(toolNames.has('channel_gateway_use'), true);
    assert.equal(toolNames.has('state_intentions'), true);
    assert.equal(toolNames.has(synToolGateway), false);
    assert.equal(toolNames.has(synToolIntentions), false);

    assertPrivacyClean(resA.stats, 'e2e synthetic stats');
    assertPrivacyClean(resA.summaryMd, 'e2e synthetic summary');

    // Negative privacy gate check on unsanitized inputs
    assert.equal(findPrivacyViolations(sanitizeText(`${synHome} ${synMnt} ${synEmail} ${synKey} ${synIp}`)).length, 0);
    assert.throws(() => assertPrivacyClean(synHome), /Privacy gate failed/);
    assert.throws(() => assertPrivacyClean(synToolIntentions), /Privacy gate failed/);

    // Verify official 44k baseline docs in bundle/docs/
    const officialStats = JSON.parse(readFileSync(resolve(DOCS_DIR, 'distillation_stats.json'), 'utf8'));
    const officialReport = readFileSync(resolve(DOCS_DIR, 'DISTILLATION-44K-REPORT.md'), 'utf8');
    assert.equal(officialStats.summary.totalCalls, 44581);
    assert.equal(officialStats.summary.totalRounds, 27102);
    assert.equal(officialStats.summary.failedCalls, 765);
    assert.equal(officialStats.empiricalFindings.length, 6);
    assert.deepEqual(findPrivacyViolations(officialStats), []);
    assert.deepEqual(findPrivacyViolations(officialReport), []);

    // Confirm aggregateCache / aggregateEpisodes handle empty windows cleanly
    assert.equal(aggregateCache({ files: {} }).summary.totalCalls, 0);
    assert.equal(aggregateEpisodes('').totalTasks, 0);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
