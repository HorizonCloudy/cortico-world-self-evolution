import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createWorkerDefinition, WORKER_ROUNDS } from '../deploy/worker-persona.mjs';

const FIXTURE_TOOLS_SRC = fileURLToPath(new URL('./fixtures/self-mem/src/tools.mjs', import.meta.url));
const FIXTURE_BOT_SRC = fileURLToPath(new URL('./fixtures/self-mem/src/persona-bot.mjs', import.meta.url));
const PATCH_FILE = new URL('../deploy/allow-self-patch.patch', import.meta.url);

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'peer-stream-gate-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('allowSelfPatch=false gate & worker-persona.mjs', () => {
  it('worker-persona strips self_memory_patch while preserving memory read/ledger/note tools and { soft: 24, hard: 30 }', () => {
    const fakeMemTools = [
      'self_memory_patch',
      'mem_ledger',
      'mem_note',
      'mem_search',
      'mem_read',
      'mem_bookmark',
      'mem_timeline',
      'mem_recall_unpromoted',
    ].map((name) => ({
      name,
      description: name,
      tags: ['memory'],
      parameters: { type: 'object', properties: {} },
      handler: async () => `${name}:ok`,
    }));

    const seenOptions = [];
    const mockCreateBaseDefinition = (opts) => {
      seenOptions.push(opts);
      return {
        id: 'self-mem',
        memoryName: 'Self-Mem',
        declares: [],
        defaults: () => ({
          displayName: 'Main',
          loop: { softCap: 44, hardCap: 52 },
          selfMem: { agentId: 'main', rounds: { soft: 44, hard: 52 } },
        }),
        describe: { tools: fakeMemTools },
        build(loaded, worlds = []) {
          const persona = {
            allowSelfPatch: loaded.config.selfMem?.allowSelfPatch ?? true,
            tools: () => fakeMemTools,
            ownToolNames: () => [...fakeMemTools.map((t) => t.name), 'end_turn'],
            declareSessions: () => [{
              id: 'main',
              persistent: true,
              receivesEvents: true,
              rounds: () => ({ soft: loaded.config.selfMem.rounds.soft, hard: loaded.config.selfMem.rounds.hard }),
              tools: () => [...fakeMemTools, ...worlds.flatMap((w) => w.tools())],
            }],
          };
          return { persona };
        },
      };
    };

    const workerDef = createWorkerDefinition(mockCreateBaseDefinition);
    assert.equal(seenOptions[0].allowSelfPatch, false);
    assert.equal(seenOptions[0].intentions, true);

    const defaults = workerDef.defaults();
    assert.equal(defaults.selfMem.agentId, 'peer-worker');
    assert.equal(defaults.selfMem.allowSelfPatch, false);
    assert.deepEqual(defaults.selfMem.rounds, WORKER_ROUNDS);
    assert.deepEqual(defaults.selfMem.rounds, { soft: 24, hard: 30 });
    assert.equal(defaults.describe, undefined);
    assert.equal(workerDef.describe.tools.some((t) => t.name === 'self_memory_patch'), false);

    const peerWorld = {
      id: 'peer-stream',
      tools: () => [{ name: 'peer_report', handler: async () => 'ok' }],
    };
    const parts = workerDef.build({ rootDir: '/tmp/fake-worker', config: defaults }, [peerWorld]);
    const session = parts.persona.declareSessions()[0];
    const toolNames = session.tools().map((t) => t.name);

    assert.equal(toolNames.includes('self_memory_patch'), false);
    assert.equal(parts.persona.tools().some((t) => t.name === 'self_memory_patch'), false);
    assert.equal(parts.persona.ownToolNames().includes('self_memory_patch'), false);
    for (const required of ['mem_ledger', 'mem_note', 'mem_search', 'mem_read', 'peer_report']) {
      assert.ok(toolNames.includes(required), `missing required tool: ${required}`);
    }
    assert.deepEqual(session.rounds(), { soft: 24, hard: 30 });
  });

  it('applies allow-self-patch.patch cleanly with zero fuzz and enforces allowSelfPatch=false in tools.mjs', async () => {
    assert.equal(existsSync(FIXTURE_TOOLS_SRC), true);
    assert.equal(existsSync(FIXTURE_BOT_SRC), true);

    const dir = makeTempDir();
    const targetDir = join(dir, 'src', 'self-mem', 'src');
    mkdirSync(targetDir, { recursive: true });
    const toolsCopy = join(targetDir, 'tools.mjs');
    const botCopy = join(targetDir, 'persona-bot.mjs');
    copyFileSync(FIXTURE_TOOLS_SRC, toolsCopy);
    copyFileSync(FIXTURE_BOT_SRC, botCopy);

    // Apply each hunk with exact context, including on hosts without GNU patch.
    const patchText = readFileSync(PATCH_FILE, 'utf8').replaceAll('\r\n', '\n');
    for (const file of patchText.split(/^--- a\//m).slice(1)) {
      const [header, ...hunks] = file.split(/^@@ /m);
      const [name, dest] = header.split('\n');
      assert.equal(dest, '+++ b/' + name);
      const target = join(dir, name);
      const lines = readFileSync(target, 'utf8').split(/\r?\n/);
      for (const hunk of hunks) {
        const [info, ...rows] = hunk.slice(0, -1).split('\n');
        const [, count, start, size] = info.match(/^-\d+,(\d+) \+(\d+),(\d+) @@/);
        const before = rows.filter(r => r[0] !== '+').map(r => r.slice(1));
        const after = rows.filter(r => r[0] !== '-').map(r => r.slice(1));
        assert.equal(before.length, Number(count));
        assert.equal(after.length, Number(size));
        assert.deepEqual(lines.splice(Number(start) - 1, before.length, ...after), before);
      }
      writeFileSync(target, lines.join('\n'));
    }

    // Syntax check patched persona-bot.mjs
    const syntaxRes = spawnSync(process.execPath, ['--check', botCopy], { encoding: 'utf8' });
    assert.equal(syntaxRes.status, 0, syntaxRes.stderr);

    // Verify persona-bot.mjs patch enforces allowSelfPatch gate
    const botPatched = readFileSync(botCopy, 'utf8');
    assert.ok(botPatched.includes('this.allowSelfPatch = allowSelfPatch !== false && cfg.allowSelfPatch !== false;'));
    assert.ok(botPatched.includes("this.facet.tools.filter((decl) => decl.name !== 'self_memory_patch')"));

    // Import patched tools.mjs directly and mechanically test allowSelfPatch true vs false
    const { createSelfMemToolkit } = await import(`${pathToFileURL(toolsCopy).href}?v=${Date.now()}`);
    const calls = [];
    const mockMem = {
      patchSelf: async (args) => { calls.push(['patchSelf', args]); return { ok: true }; },
      search: async (args) => { calls.push(['search', args]); return { hits: [] }; },
      readLedger: async (args) => { calls.push(['readLedger', args]); return { content: '' }; },
      patchLedger: async (args) => { calls.push(['patchLedger', args]); return { agentId: args.agentId }; },
      readRef: async (ref) => { calls.push(['readRef', ref]); return 'ok'; },
      addNote: async (args) => { calls.push(['addNote', args]); return { ok: true }; },
      recallUnpromoted: async () => ({ items: [] }),
      addBookmark: async () => ({ ok: true }),
      timeline: async () => ({ items: [] }),
    };

    // Main stream default (allowSelfPatch = true): keeps self_memory_patch
    const mainToolkit = createSelfMemToolkit(mockMem, { agentId: 'main' });
    const mainNames = mainToolkit.declarations.map((t) => t.name);
    assert.ok(mainNames.includes('self_memory_patch'));
    await mainToolkit.call('self_memory_patch', { action: 'promote', newText: 'x', reason: 'test' });
    assert.equal(calls.length, 1);

    // Worker stream (allowSelfPatch = false): removes self_memory_patch, keeps ledger/note/search/read
    const workerToolkit = createSelfMemToolkit(mockMem, { agentId: 'peer-worker', allowSelfPatch: false });
    const workerNames = workerToolkit.declarations.map((t) => t.name);
    assert.equal(workerNames.includes('self_memory_patch'), false);
    for (const retained of ['mem_ledger', 'mem_note', 'mem_search', 'mem_read']) {
      assert.ok(workerNames.includes(retained), `worker toolkit must keep ${retained}`);
    }
    await assert.rejects(
      () => workerToolkit.call('self_memory_patch', { action: 'promote', newText: 'x', reason: 'test' }),
      { code: 'UNKNOWN_TOOL' },
    );
    await workerToolkit.call('mem_ledger', { action: 'read' });
    await workerToolkit.call('mem_note', { title: 't', content: 'c' });
    await workerToolkit.call('mem_search', { query: 'q' });
    await workerToolkit.call('mem_read', { ref: 'ref:guide' });
    assert.equal(calls.length, 5);
  });
});
