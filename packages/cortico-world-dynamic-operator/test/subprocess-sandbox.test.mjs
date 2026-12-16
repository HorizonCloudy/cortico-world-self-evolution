import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DynamicWorldManager } from '../src/manager.mjs';
import { createSubprocessWorldFactory, killProcessTree } from '../src/subprocess-host.mjs';
import { createWorld } from '../src/world.mjs';
import { ERR } from '../src/errors.mjs';

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

for (const transport of ['ipc', 'stdio']) {
  test(`subprocess sandbox (${transport}): mounts fixture API 6 World, forwards JSON-RPC & auto-discovers ENV_PROMPT.md`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `dw-subproc-${transport}-`));
    const worldFile = join(dir, 'fixture-world.mjs');
    const envPromptFile = join(dir, 'ENV_PROMPT.md');

    writeFileSync(envPromptFile, 'Fixture API 6 World active (env={{envTag}}).', 'utf8');
    writeFileSync(worldFile, `
      import { fileURLToPath } from 'node:url';
      const ENV_PROMPT = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));
      export default {
        id: 'fixture-api6',
        label: 'Fixture API 6',
        defaults: () => ({ enabled: false, envTag: 'sandbox' }),
        create(ctx) {
          return {
            id: 'fixture-api6',
            envPromptVars: () => ({ envTag: ctx.cfg.envTag }),
            webUi: () => ({
              promptDocs: [{ key: 'worlds.fixture-api6.envPrompt', title: 'Fixture', role: 'envPrompt', path: ENV_PROMPT }],
            }),
            tools: () => [
              {
                name: 'fx_echo',
                description: 'Echo message from worker process.',
                tags: ['read'],
                parameters: {
                  type: 'object',
                  required: ['text'],
                  properties: { text: { type: 'string' } },
                  additionalProperties: false,
                },
                handler: async (args, callCtx) => {
                  if (args.consoleNoise) console.log('noisy stdout log inside worker');
                  return JSON.stringify({
                    ok: true,
                    echo: args.text,
                    workerPid: process.pid,
                    hasSignal: Boolean(callCtx?.signal),
                  });
                },
              },
            ],
            async start(host) {
              await host.pushEvent({ type: 'fx.started', text: 'fixture ready' });
              host.reportUsage({ promptTokens: 4, completionTokens: 1 });
            },
            async stop() {},
          };
        },
      };
    `, 'utf8');

    const events = [];
    const usage = [];
    const exits = [];
    const mgr = new DynamicWorldManager({
      onEvent: (e) => events.push(e),
      onUsage: (u) => usage.push(u),
    });

    mgr.register(createSubprocessWorldFactory({
      id: 'fixture-api6',
      label: 'Fixture API 6',
      modulePath: worldFile,
      transport,
      experienceCard: {
        worldId: 'fixture-api6',
        whenToUse: 'Testing subprocess JSON-RPC bridge.',
        antiPatterns: ['Do not leak processes.'],
        exitRule: 'Unmount when done.',
      },
      onProcessExit: (info) => exits.push(info),
    }));

    try {
      const receipt = await mgr.mount('fixture-api6');
      assert.match(receipt.envPrompt, /env=sandbox/);
      assert.match(receipt.receipt.text, /\[World ENV_PROMPT\]/);
      assert.match(receipt.receipt.text, /\[Sub-Tools & 1-Shot Example\]/);
      assert.match(receipt.receipt.text, /\[Experience Card\]/);
      assert.equal(events.some((e) => e.type === 'fx.started'), true);
      assert.equal(usage.length, 1);

      const res = JSON.parse(await mgr.callTool('fx_echo', { text: 'rpc-ok', consoleNoise: true }, { worldId: 'fixture-api6' }));
      assert.equal(res.echo, 'rpc-ok');
      assert.notEqual(res.workerPid, process.pid);
      assert.equal(res.hasSignal, true);

      const unmounted = await mgr.unmount('fixture-api6');
      assert.equal(unmounted.unmounted, true);
      assert.equal(exits.length, 1);
      assert.equal(exits[0].killedByGroup, false);
      if (process.platform !== 'win32') assert.equal(exits[0].code, 0);
      assert.equal(isPidAlive(res.workerPid), false);
    } finally {
      await mgr.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('subprocess stop() timeout kills the worker tree leaving zero orphan grandchildren', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dw-hung-pgid-'));
  const worldFile = join(dir, 'hung-world.mjs');
  const grandchildPidFile = join(dir, 'grandchild.pid');

  writeFileSync(worldFile, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    export default {
      id: 'hung-world',
      label: 'Hung World',
      defaults: () => ({ enabled: false }),
      create() {
        let timer = null;
        return {
          id: 'hung-world',
          envPromptVars: () => ({}),
          tools: () => [
            {
              name: 'hung_ping',
              description: 'Return worker pid.',
              tags: ['read'],
              parameters: { type: 'object', properties: {} },
              handler: async () => JSON.stringify({ workerPid: process.pid }),
            },
          ],
          async start() {
            // Leak an interval AND spawn a detached-like grandchild staying in worker process group
            timer = setInterval(() => {}, 50);
            const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
              stdio: 'ignore',
            });
            writeFileSync(${JSON.stringify(grandchildPidFile)}, String(grandchild.pid), 'utf8');
          },
          async stop() {
            // Simulate hung stop() ignoring timers and grandchildren
            await new Promise(() => {});
          },
        };
      },
    };
  `, 'utf8');

  const exits = [];
  const mgr = new DynamicWorldManager({ stopTimeoutMs: 2000 });
  mgr.register(createSubprocessWorldFactory({
    id: 'hung-world',
    label: 'Hung World',
    modulePath: worldFile,
    stopGraceMs: 120,
    onProcessExit: (info) => exits.push(info),
  }));

  try {
    await mgr.mount('hung-world');
    const out = JSON.parse(await mgr.callTool('hung_ping', {}, { worldId: 'hung-world' }));
    assert.ok(existsSync(grandchildPidFile));
    const grandchildPid = Number(readFileSync(grandchildPidFile, 'utf8').trim());

    assert.equal(isPidAlive(out.workerPid), true);
    assert.equal(isPidAlive(grandchildPid), true);

    const unmountRes = await mgr.unmount('hung-world');
    assert.equal(unmountRes.unmounted, true);
    assert.equal(unmountRes.stopError, undefined);
    assert.equal(exits.length, 1);
    assert.equal(exits[0].killedByGroup, true);
    if (process.platform !== 'win32') assert.equal(exits[0].signal, 'SIGKILL');

    // Allow kernel a brief moment to finalize process group teardown
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(isPidAlive(out.workerPid), false, 'worker process must be dead');
    assert.equal(isPidAlive(grandchildPid), false, 'grandchild in -pid group must also be dead');
  } finally {
    await mgr.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('registryPath + subprocess force unmount aborts in-flight call cleanly via JSON-RPC cancel', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dw-reg-subproc-'));
  const worldFile = join(dir, 'slow-api6.mjs');
  const cardFile = join(dir, 'slow-api6.md');
  const regFile = join(dir, 'registry.json');

  writeFileSync(cardFile, `---
worldId: slow-api6
---
## Anti-Patterns
- Never leave long-polling calls mounted without TTL.

## Exit Rule
Unmount immediately when finished.
`, 'utf8');

  writeFileSync(worldFile, `
    export default {
      id: 'slow-api6',
      label: 'Slow API 6',
      defaults: () => ({ enabled: false }),
      create() {
        return {
          id: 'slow-api6',
          envPromptVars: () => ({}),
          tools: () => [{
            name: 'slow_wait',
            description: 'Wait until aborted or delay elapses.',
            tags: ['read'],
            parameters: { type: 'object', properties: { ms: { type: 'integer' } } },
            handler: async (args, ctx) => {
              await new Promise((resolve, reject) => {
                const timer = setTimeout(resolve, Number(args.ms ?? 2000));
                ctx?.signal?.addEventListener?.('abort', () => {
                  clearTimeout(timer);
                  reject(new Error('ABORTED_IN_WORKER'));
                }, { once: true });
              });
              return JSON.stringify({ done: true });
            },
          }],
          start: async () => {},
          stop: async () => {},
        };
      },
    };
  `, 'utf8');

  writeFileSync(regFile, JSON.stringify({
    worlds: [
      {
        id: 'slow-api6',
        label: 'Slow API 6',
        summary: 'Test registry-loaded subprocess world',
        modulePath: './slow-api6.mjs',
        experienceCardPath: './slow-api6.md',
        toolNames: ['slow_wait'],
        transport: 'ipc',
        stopGraceMs: 300,
      },
    ],
  }), 'utf8');

  const world = createWorld(null, { enabled: true, registryPath: regFile });
  await world.start();
  const [op] = world.tools();

  try {
    const mounted = JSON.parse(await op.handler({ action: 'mount', id: 'slow-api6' }));
    assert.equal(mounted.ok, true);
    assert.match(mounted.receipt, /Never leave long-polling calls mounted/);

    const slowCall = op.handler({ action: 'call', id: 'slow-api6', tool: 'slow_wait', args: { ms: 2000 } });
    await new Promise((r) => setTimeout(r, 40));

    const forced = JSON.parse(await op.handler({ action: 'unmount', id: 'slow-api6', force: true }));
    assert.equal(forced.ok, true);
    assert.equal(forced.unmounted, true);

    const callResult = await slowCall;
    assert.equal(callResult.failed, true);
    assert.equal(JSON.parse(callResult.text).errorCode, ERR.WORLD_UNMOUNTING);
  } finally {
    await world.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows taskkill uses the live root PID, with child.kill fallback on failure', async () => {
  let fallback = 0;
  const proc = { pid: 1234, kill() { fallback++; } };
  for (const error of [null, Error('missing taskkill')]) {
    await killProcessTree(proc, 'win32', (bin, args, options, cb) => {
      assert.equal(bin, 'taskkill');
      assert.deepEqual(args, ['/PID', '1234', '/T', '/F']);
      assert.equal(options.windowsHide, true);
      cb(error);
    });
    assert.equal(fallback, error ? 1 : 0);
  }
});

test('dispose waits for pending mounts and reaps a grandchild even after a graceful stop', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dw-dispose-'));
  const modulePath = join(dir, 'world.mjs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(modulePath, `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    export default { create: () => ({
      id: 'fixture', tools: () => [],
      start() {
        const sub = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
        writeFileSync(new URL('./pid', import.meta.url), String(sub.pid));
      },
      stop() { writeFileSync(new URL('./stopped', import.meta.url), 'ok'); }
    }) };
  `);
  const mgr = new DynamicWorldManager();
  mgr.register(createSubprocessWorldFactory({ id: 'fixture', modulePath, transport: 'stdio' }));
  await Promise.all([mgr.mount('fixture'), mgr.dispose()]);
  assert.equal(readFileSync(join(dir, 'stopped'), 'utf8'), 'ok');
  assert.deepEqual(mgr.listMounted(), []);
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  for (let i = 0; i < 50 && isPidAlive(pid); i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(isPidAlive(pid), false);
});

test('manager stop deadline shorter than worker grace still waits for process exit', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dw-deadline-'));
  const modulePath = join(dir, 'world.mjs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(modulePath, `export default {create: () => ({
    id: 'slow', tools: () => [], start() {}, stop: () => new Promise(() => {})
  })};`);
  const mgr = new DynamicWorldManager({ stopTimeoutMs: 50 });
  let exit;
  mgr.register(createSubprocessWorldFactory({ id: 'slow', modulePath, onProcessExit: e => { exit = e; } }));
  await mgr.mount('slow');
  const result = await mgr.unmount('slow');
  assert.match(result.stopError, /timed out/);
  assert.equal(exit.killedByGroup, true);
  assert.equal(isPidAlive(exit.pid), false);
});
