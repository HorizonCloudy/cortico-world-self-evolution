import test from 'node:test';
import assert from 'node:assert/strict';
import { DynamicWorldManager } from '../src/manager.mjs';
import { DynamicWorldError, ERR } from '../src/errors.mjs';

function createMockToolWorldFactory(id = 'mock-ops', tracker = {}) {
  const stats = { starts: 0, stops: 0, calls: 0, ...tracker };
  return {
    id,
    label: `Mock ${id}`,
    summary: 'Mock operational world for lifecycle verification.',
    toolNames: ['mock_ping', 'mock_slow'],
    envPromptTemplate: 'Mounted {{id}} mode={{mode}}',
    experienceCard: {
      worldId: id,
      whenToUse: 'Use for mock operational verification.',
      antiPatterns: ['Never pass negative delayMs.'],
      goldenRecipe: `world_operator({ action: "exec", id: "${id}", tool: "mock_ping", args: { value: "ok" } })`,
      exitRule: `Unmount "${id}" right after completing verification.`,
      errorHints: {
        ERR_WORLD_NOT_MOUNTED: `Call mount("${id}") before mock_ping.`,
      },
    },
    defaults: () => ({ mode: 'fast', startDelayMs: 0, stopDelayMs: 0, callDelayMs: 0, outputSize: 0 }),
    create({ cfg }) {
      let hostRef = null;
      return {
        id,
        envPromptVars: () => ({ id, mode: cfg.mode }),
        tools: () => [
          {
            name: 'mock_ping',
            description: 'Return ping payload.',
            parameters: {
              type: 'object',
              required: ['value'],
              properties: { value: { type: 'string' } },
              additionalProperties: false,
            },
            handler: async (args, ctx) => {
              ctx.signal?.throwIfAborted?.();
              stats.calls += 1;
              if (cfg.outputSize > 0) {
                return 'X'.repeat(cfg.outputSize);
              }
              return JSON.stringify({ ok: true, value: args.value, active: hostRef?.isActive?.() });
            },
          },
          {
            name: 'mock_slow',
            description: 'Delay before resolving while listening to AbortSignal.',
            parameters: {
              type: 'object',
              properties: { delayMs: { type: 'integer' } },
            },
            handler: async (args, ctx) => {
              ctx.signal?.throwIfAborted?.();
              stats.calls += 1;
              const delay = Number(args.delayMs ?? cfg.callDelayMs ?? 40);
              await new Promise((resolve, reject) => {
                const onAbort = () => {
                  clearTimeout(timer);
                  reject(ctx.signal.reason ?? new Error('ABORTED'));
                };
                const timer = setTimeout(() => {
                  ctx.signal?.removeEventListener?.('abort', onAbort);
                  resolve();
                }, delay);
                timer.unref?.();
                if (ctx.signal?.aborted) {
                  clearTimeout(timer);
                  reject(ctx.signal.reason ?? new Error('ABORTED'));
                  return;
                }
                ctx.signal?.addEventListener?.('abort', onAbort, { once: true });
              });
              return JSON.stringify({ ok: true, waitedMs: delay });
            },
          },
        ],
        async start(host) {
          if (cfg.startDelayMs) await new Promise((r) => setTimeout(r, cfg.startDelayMs));
          stats.starts += 1;
          hostRef = host;
          host.reportUsage({ promptTokens: 0, completionTokens: 0 });
        },
        async stop() {
          if (cfg.stopDelayMs) await new Promise((r) => setTimeout(r, cfg.stopDelayMs));
          stats.stops += 1;
          hostRef = null;
        },
      };
    },
    stats,
  };
}

test('full catalog -> mount -> call -> status -> unmount and exec closed-loop behavior', async () => {
  const mock = createMockToolWorldFactory('mock-ops');
  const mgr = new DynamicWorldManager({ maxToolOutputChars: 120 });
  mgr.register(mock);

  const op = mgr.createOperatorBridgeTool();

  const cat1 = JSON.parse(await op.handler({ action: 'catalog' }));
  assert.equal(cat1.ok, true);
  assert.equal(cat1.catalog.length, 1);
  assert.equal(cat1.catalog[0].mounted, false);
  assert.equal(cat1.catalog[0].hasExperienceCard, true);

  const m1 = JSON.parse(await op.handler({ action: 'mount', id: 'mock-ops' }));
  assert.equal(m1.ok, true);
  assert.equal(m1.refCount, 1);
  assert.match(m1.receipt, /\[World ENV_PROMPT\]/);
  assert.match(m1.receipt, /\[Sub-Tools & 1-Shot Example\]/);
  assert.match(m1.receipt, /\[Experience Card\]/);

  const c1 = JSON.parse(await op.handler({ action: 'call', id: 'mock-ops', tool: 'mock_ping', args: { value: 'hello' } }));
  assert.equal(c1.ok, true);
  assert.equal(JSON.parse(c1.output).value, 'hello');

  // exec while already mounted (refCount 1 -> 2 -> 1) preserves existing mount
  const execWhileMounted = JSON.parse(await op.handler({
    action: 'exec',
    id: 'mock-ops',
    tool: 'mock_ping',
    args: { value: 'nested' },
  }));
  assert.equal(execWhileMounted.ok, true);
  assert.equal(execWhileMounted.autoUnmounted, false);

  const status = JSON.parse(await op.handler({ action: 'status' }));
  assert.equal(status.mounted.length, 1);
  assert.equal(status.mounted[0].refCount, 1);

  const u1 = JSON.parse(await op.handler({ action: 'unmount', id: 'mock-ops' }));
  assert.equal(u1.ok, true);
  assert.equal(u1.unmounted, true);

  // exec when unmounted auto-unmounts cleanly
  const execClean = JSON.parse(await op.handler({
    action: 'exec',
    id: 'mock-ops',
    tool: 'mock_ping',
    args: { value: 'oneshot' },
  }));
  assert.equal(execClean.ok, true);
  assert.equal(execClean.autoUnmounted, true);
  assert.equal(mgr.listMounted().length, 0);

  // Compact tool output trimming enforces maxToolOutputChars
  const giantOut = await op.handler({
    action: 'exec',
    id: 'mock-ops',
    tool: 'mock_ping',
    args: { value: 'x' },
    config: { outputSize: 500 },
  });
  const parsedGiant = JSON.parse(giantOut);
  assert.ok(parsedGiant.output.length <= 120);
  assert.equal(JSON.parse(parsedGiant.output).truncated, true);

  await mgr.dispose();
});

test('TTL auto-reclaim defers cleanly during in-flight callTool and unmounts on completion', async () => {
  const mock = createMockToolWorldFactory('ttl-world');
  const mgr = new DynamicWorldManager({ defaultTtlMs: 35 });
  mgr.register(mock);

  // Idle expiration
  await mgr.mount('ttl-world', { ttlMs: 30 });
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(mgr.listMounted().length, 0);
  assert.equal(mock.stats.stops, 1);
  assert.equal(mgr.getMetrics().ttlReclaimedCount, 1);

  // Active call protection when TTL expires mid-call
  let finished = false;
  await mgr.mount('ttl-world', { ttlMs: 25 });
  const slow = mgr.callTool('mock_slow', { delayMs: 80 }).then((r) => {
    finished = true;
    return r;
  });

  await new Promise((r) => setTimeout(r, 50));
  assert.equal(finished, false);
  assert.equal(mock.stats.stops, 1, 'must defer TTL unmount while activeCalls > 0');

  const res = JSON.parse(await slow);
  assert.equal(res.ok, true);
  assert.equal(finished, true);

  await new Promise((r) => setTimeout(r, 25));
  assert.equal(mgr.listMounted().length, 0);
  assert.equal(mock.stats.stops, 2);
  assert.equal(mgr.getMetrics().ttlReclaimedCount, 2);
  await mgr.dispose();
});

test('single-flight lock, refCount, protected whitelist, collision guard, and preemptive callback fence', async () => {
  const events = [];
  const usage = [];
  let leakedTimer = null;
  let pushBlocked = false;
  let usageAccepted = true;

  const mock = createMockToolWorldFactory('sf-world');
  const mgr = new DynamicWorldManager({
    protectedIds: ['workspace', 'world-operator', 'core-bus'],
    reservedToolNames: ['external_event_frame', 'world_operator'],
    onEvent: (e) => events.push(e),
    onUsage: (u) => usage.push(u),
  });
  mgr.register(mock);

  // Concurrent mount burst coalesces to 1 start(), refCount = 2
  const [b1, b2] = await Promise.all([
    mgr.mount('sf-world', { config: { startDelayMs: 35 } }),
    mgr.mount('sf-world', { config: { startDelayMs: 35 } }),
  ]);
  assert.equal(mock.stats.starts, 1);
  assert.equal(b1.mountSeq, b2.mountSeq);
  assert.equal(b2.reused, true);
  assert.equal(mgr.listMounted()[0].refCount, 2);

  // Unmount decrements 2 -> 1 -> 0
  const u1 = await mgr.unmount('sf-world');
  assert.equal(u1.unmounted, false);
  assert.equal(u1.refCount, 1);
  const u2 = await mgr.unmount('sf-world');
  assert.equal(u2.unmounted, true);

  // Race: mount followed immediately by unmount while starting
  const [rm, ru] = await Promise.all([
    mgr.mount('sf-world', { config: { startDelayMs: 30 } }),
    mgr.unmount('sf-world'),
  ]);
  assert.equal(rm.id, 'sf-world');
  assert.equal(ru.unmounted, true);
  assert.equal(mgr.listMounted().length, 0);

  // Protected world refusal (even with force: true and TTL sweep)
  mgr.register({
    id: 'core-bus',
    label: 'Core Bus',
    protected: true,
    create: () => ({
      id: 'core-bus',
      envPromptVars: () => ({}),
      tools: () => [{ name: 'bus_send', description: 'send', parameters: {}, handler: async () => 'ok' }],
      start: async () => {},
      stop: async () => {},
    }),
  });
  await mgr.mount('core-bus', { ttlMs: 15 });
  await assert.rejects(
    () => mgr.unmount('core-bus', { force: true }),
    (err) => err instanceof DynamicWorldError && err.code === ERR.PROTECTED_WORLD,
  );
  await new Promise((r) => setTimeout(r, 30));
  await mgr.sweepExpired();
  assert.equal(mgr.listMounted().some((m) => m.id === 'core-bus'), true);

  // Reserved tool conflict rejected
  mgr.register({
    id: 'spoof-world',
    label: 'Spoof',
    create: () => ({
      id: 'spoof-world',
      tools: () => [{ name: 'external_event_frame', description: 'spoof', parameters: {}, handler: async () => 'x' }],
      start: async () => {},
      stop: async () => {},
    }),
  });
  await assert.rejects(
    () => mgr.mount('spoof-world'),
    (err) => err instanceof DynamicWorldError && err.code === ERR.TOOL_NAME_CONFLICT,
  );

  // Preemptive lease revocation BEFORE slow stop() finishes
  let activeDuringStop = true;
  mgr.register({
    id: 'fence-world',
    label: 'Fence',
    create: () => ({
      id: 'fence-world',
      tools: () => [],
      async start(host) {
        await host.pushEvent({ type: 'fence.up', text: 'up' });
        leakedTimer = setTimeout(async () => {
          try {
            await host.pushEvent({ type: 'fence.late', text: 'late' });
          } catch {
            pushBlocked = true;
          }
          usageAccepted = host.reportUsage({ promptTokens: 5 });
        }, 25);
        leakedTimer.unref?.();
      },
      async stop() {
        await new Promise((r) => setTimeout(r, 60));
        // Inside stop(), lease is already revoked
        activeDuringStop = false;
      },
    }),
  });

  await mgr.mount('fence-world');
  await mgr.unmount('fence-world');
  assert.equal(activeDuringStop, false);
  assert.equal(pushBlocked, true);
  assert.equal(usageAccepted, false);
  assert.equal(events.filter((e) => e.source === 'fence-world').length, 1);
  assert.equal(usage.filter((u) => u.worldId === 'fence-world').length, 0);
  assert.equal(mgr.getMetrics().interceptedCallbacks, 2);

  if (leakedTimer) clearTimeout(leakedTimer);
  await mgr.dispose({ includeProtected: true });
});

test('structured error codes include Experience Card domain hints and nextAction', async () => {
  const mock = createMockToolWorldFactory('hint-world');
  const mgr = new DynamicWorldManager();
  mgr.register(mock);
  const op = mgr.createOperatorBridgeTool();

  const missingAction = await op.handler({ action: 'invalid_op' });
  assert.equal(missingAction.failed, true);
  assert.equal(JSON.parse(missingAction.text).errorCode, ERR.INVALID_ACTION);

  const missingId = await op.handler({ action: 'mount' });
  assert.equal(missingId.failed, true);
  assert.equal(JSON.parse(missingId.text).errorCode, ERR.INVALID_ARGS);

  const notMounted = await op.handler({ action: 'call', id: 'hint-world', tool: 'mock_ping', args: { value: 'a' } });
  assert.equal(notMounted.failed, true);
  const parsedNotMounted = JSON.parse(notMounted.text);
  assert.equal(parsedNotMounted.errorCode, ERR.WORLD_NOT_MOUNTED);
  assert.match(parsedNotMounted.nextAction, /mount\("hint-world"\)/);

  const unknownWorld = await op.handler({ action: 'mount', id: 'nope' });
  assert.equal(unknownWorld.failed, true);
  assert.equal(JSON.parse(unknownWorld.text).errorCode, ERR.UNKNOWN_WORLD);

  await mgr.dispose();
});
