import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import worldDef from '../src/world.mjs';
import { parseDotEnv } from '../src/peer-cli.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/peer-cli.mjs', import.meta.url));
const cleanups = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'peer-stream-v02-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function startMockMainBrain() {
  const messages = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    messages.push(body);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: body.id, state: 'accepted', server_seq: messages.length }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/v1/messages`;
  cleanups.push(() => new Promise((r) => {
    server.close(() => r());
    server.closeAllConnections?.();
  }));
  return { url, messages };
}

function createHost() {
  const wakes = [];
  const logs = [];
  return {
    wakes,
    logs,
    async pushEvent(event, opts) {
      const record = { cursor: wakes.length + 1, ...event };
      wakes.push({ event: record, opts });
      return record;
    },
    log: {
      info: (msg, data) => logs.push({ level: 'info', msg, data }),
      warn: (msg, data) => logs.push({ level: 'warn', msg, data }),
      error: (msg, data) => logs.push({ level: 'error', msg, data }),
    },
  };
}

function runCliSubprocess(args, env = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', rejectRun);
    child.on('close', (status) => resolveRun({ status, stdout, stderr }));
  });
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

describe('v0.2.0 evolution: idle-while-running needs_continue', () => {
  it('emits needs_continue once per hop after idleStallNotifyMs, resets on steer, and cancels on handoff/done', async () => {
    const dir = makeTempDir();
    const token = 'stall-inbound-token';
    const receiver = await startMockMainBrain();
    const host = createHost();

    const world = worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token,
        callbackUrl: receiver.url,
        callbackToken: 'stall-cb-token',
        idleStallNotifyMs: 50,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    await world.start(host);
    cleanups.push(() => world.stop());

    const baseUrl = `http://127.0.0.1:${world.address().port}`;
    const getStatus = async () => (await fetch(`${baseUrl}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();
    const postTask = (body) => fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

    // Dispatch hop=1 (epoch=1)
    assert.equal((await postTask({
      taskId: 'stall-task-1',
      kind: 'dispatch',
      maxHops: 5,
      text: 'Run long task',
    })).status, 200);

    // Worker enters busy phases then drops back to idle without peer_report
    world.onRunPhase({ state: 'delivering', running: [], enteredAt: new Date().toISOString() });
    world.onRunPhase({ state: 'model', round: 30, running: [], enteredAt: new Date().toISOString() });
    world.onTurnEnded();
    world.onRunPhase({ state: 'idle', running: [], enteredAt: new Date().toISOString() });

    // Before debounce window expires: not yet notified
    const earlyStatus = await getStatus();
    assert.equal(earlyStatus.needsContinue, false);
    assert.equal(receiver.messages.length, 0);

    // Wait past 50ms debounce
    await sleep(100);
    assert.equal(receiver.messages.length, 1);
    assert.equal(receiver.messages[0].device_id, 'peer-worker-stream');
    assert.match(
      receiver.messages[0].text,
      /^\[副流提醒 task=stall-task-1 status=needs_continue hop=1\/5 epoch=1\]/,
    );

    const stalledStatus = await getStatus();
    assert.equal(stalledStatus.needsContinue, true);
    assert.ok(stalledStatus.idleWhileRunningMs >= 50);
    assert.ok(stalledStatus.activeTask.needsContinueNotifiedAt);

    // Repeated model -> idle on the SAME hop=1 must NOT spam duplicate needs_continue
    world.onRunPhase({ state: 'model', round: 30, running: [], enteredAt: new Date().toISOString() });
    world.onRunPhase({ state: 'idle', running: [], enteredAt: new Date().toISOString() });
    await sleep(90);
    assert.equal(receiver.messages.length, 1);

    // New steer advances hop=2 -> resets needsContinueNotifiedAt and stall counters
    const steerRes = await postTask({
      taskId: 'stall-task-1',
      kind: 'steer',
      text: 'Continue batch 2',
    });
    assert.equal(steerRes.status, 200);
    const resetStatus = await getStatus();
    assert.equal(resetStatus.needsContinue, false);
    assert.equal(resetStatus.idleWhileRunningMs, 0);
    assert.equal(resetStatus.activeTask.hop, 2);
    assert.equal(resetStatus.activeTask.needsContinueNotifiedAt, null);

    // Simulate brief idle interrupted by handoff -> timer restarts cleanly from second idle
    world.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: new Date().toISOString() });
    world.onRunPhase({ state: 'idle', running: [], enteredAt: new Date().toISOString() });
    await sleep(20);
    world.onRunPhase({ state: 'handoff', running: [], enteredAt: new Date().toISOString() });
    assert.equal(receiver.messages.length, 1);
    await sleep(50);
    // Still in handoff, so no notification yet
    assert.equal(receiver.messages.length, 1);

    world.onRunPhase({ state: 'idle', running: [], enteredAt: new Date().toISOString() });
    await sleep(90);
    assert.equal(receiver.messages.length, 2);
    assert.match(
      receiver.messages[1].text,
      /^\[副流提醒 task=stall-task-1 status=needs_continue hop=2\/5 epoch=1\]/,
    );

    // If done arrives before debounce on hop=3, no third needs_continue fires
    assert.equal((await postTask({
      taskId: 'stall-task-1',
      kind: 'steer',
      text: 'Wrap up now',
    })).status, 200);
    world.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: new Date().toISOString() });
    world.onRunPhase({ state: 'idle', running: [], enteredAt: new Date().toISOString() });
    const [peerReportTool] = world.tools();
    const doneRes = JSON.parse(await peerReportTool.handler({
      taskId: 'stall-task-1',
      status: 'done',
      epoch: 1,
      summary: 'Completed cleanly',
    }));
    assert.equal(doneRes.ok, true);
    await sleep(90);
    assert.equal(receiver.messages.length, 3); // 2 needs_continue + 1 done
    assert.match(receiver.messages[2].text, /^\[副流回报 task=stall-task-1 status=done hop=3\/5\]/);

    const finalStatus = await getStatus();
    assert.equal(finalStatus.activeTaskId, null);
    assert.equal(finalStatus.needsContinue, false);
    assert.equal(finalStatus.idleWhileRunningMs, 0);
  });
});

describe('v0.2.0 evolution: epoch anti-staleness, recentTasks, and state reconciliation', () => {
  it('enforces epoch on steer/report, keeps recentTasks capped at 10, and reconciles terminal activeTask on restart', async () => {
    const dir = makeTempDir();
    const stateFile = join(dir, 'peer-stream-state.json');
    const token = 'epoch-token-123';
    const receiver = await startMockMainBrain();
    const host = createHost();

    const makeWorld = () => worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token,
        callbackUrl: receiver.url,
        callbackToken: 'epoch-cb-token',
        stateFile,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });

    const w1 = makeWorld();
    await w1.start(host);
    cleanups.push(() => w1.stop());
    const baseUrl = `http://127.0.0.1:${w1.address().port}`;
    const postTask = (body) => fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const getStatus = async () => (await fetch(`${baseUrl}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();

    // Dispatch task-e1 with expectedEpoch=0 -> succeeds and sets epoch=1
    const d1 = await postTask({
      taskId: 'task-e1',
      kind: 'dispatch',
      expectedEpoch: 0,
      text: 'Epoch 1 task',
    });
    assert.equal(d1.status, 200);
    assert.equal((await d1.json()).task.epoch, 1);

    // Dispatch task-e2 while task-e1 is still running -> supersedes task-e1, bumps epoch=2
    const d2 = await postTask({
      taskId: 'task-e2',
      kind: 'dispatch',
      expectedEpoch: 1,
      text: 'Epoch 2 task',
    });
    assert.equal(d2.status, 200);
    const d2Body = await d2.json();
    assert.equal(d2Body.task.epoch, 2);

    // Late steer on task-e1 -> 409 STALE_EPOCH
    const staleSteer1 = await postTask({
      taskId: 'task-e1',
      kind: 'steer',
      text: 'Late steer for old epoch',
    });
    assert.equal(staleSteer1.status, 409);
    assert.equal((await staleSteer1.json()).error, 'STALE_EPOCH');

    // Steer on task-e2 with stale expectedEpoch=1 -> 409 STALE_EPOCH
    const staleSteer2 = await postTask({
      taskId: 'task-e2',
      kind: 'steer',
      expectedEpoch: 1,
      text: 'Wrong expected epoch',
    });
    assert.equal(staleSteer2.status, 409);
    assert.equal((await staleSteer2.json()).error, 'STALE_EPOCH');

    // Late peer_report for task-e1 (with or without explicit epoch) -> STALE_EPOCH
    const [tool] = w1.tools();
    const staleReport = await tool.handler({
      taskId: 'task-e1',
      status: 'done',
      epoch: 1,
      summary: 'Ghost report from old epoch',
    });
    assert.equal(staleReport.failed, true);
    assert.equal(JSON.parse(staleReport.text).error, 'STALE_EPOCH');
    assert.equal(receiver.messages.length, 0);

    // Valid peer_report for task-e2 with status=failed
    const failedReport = JSON.parse(await tool.handler({
      taskId: 'task-e2',
      status: 'failed',
      epoch: 2,
      summary: 'Upstream check failed cleanly',
    }));
    assert.equal(failedReport.ok, true);
    assert.equal(failedReport.epoch, 2);
    assert.equal(failedReport.status, 'failed');
    assert.match(receiver.messages[0].text, /epoch: 2/);

    // Complete 10 more tasks (total 12 terminal tasks) -> recentTasks caps at 10
    for (let i = 3; i <= 12; i += 1) {
      const tid = `task-e${i}`;
      assert.equal((await postTask({ taskId: tid, kind: 'dispatch', text: `Work ${i}` })).status, 200);
      const rep = JSON.parse(await tool.handler({ taskId: tid, status: 'done', summary: `Done ${i}` }));
      assert.equal(rep.ok, true);
      assert.equal(rep.epoch, i);
    }

    const status = await getStatus();
    assert.equal(status.epoch, 12);
    assert.equal(status.activeTaskId, null);
    assert.equal(status.recentTasks.length, 10);
    assert.equal(status.recentTasks[0].taskId, 'task-e12');
    assert.equal(status.recentTasks[9].taskId, 'task-e3');
    assert.equal(status.stateCounts.failed, 1);
    assert.equal(status.stateCounts.done, 10);
    assert.equal(status.stateCounts.cancelled, 1);
    await w1.stop();

    // Simulate legacy/corrupted stuck activeTaskId pointing to a terminal task on restart
    const rawState = JSON.parse(readFileSync(stateFile, 'utf8'));
    rawState.activeTaskId = 'task-e12';
    rawState.tasks['task-e12'].status = 'running';
    rawState.tasks['task-e12'].lastReportStatus = 'done';
    rawState.tasks['task-e12'].lastReportError = null;
    writeFileSync(stateFile, JSON.stringify(rawState, null, 2), 'utf8');

    const w2 = makeWorld();
    await w2.start(createHost());
    cleanups.push(() => w2.stop());
    const reconciledStatus = await (await fetch(`http://127.0.0.1:${w2.address().port}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();
    assert.equal(reconciledStatus.activeTaskId, null);
    assert.equal(reconciledStatus.tasks['task-e12'].status, 'done');
  });
});

describe('v0.2.0 evolution: pendingSteers retention, tools/report consumption, and restart requeue', () => {
  it('persists unread steers across 30-round stall & restart, auto-requeues on start, and marks read on tools/peer_report', async () => {
    const dir = makeTempDir();
    const stateFile = join(dir, 'peer-stream-state.json');
    const token = 'steer-persist-token';
    const receiver = await startMockMainBrain();

    const makeWorld = () => worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token,
        callbackUrl: receiver.url,
        callbackToken: 'steer-cb-token',
        stateFile,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });

    const host1 = createHost();
    const w1 = makeWorld();
    await w1.start(host1);
    const url1 = `http://127.0.0.1:${w1.address().port}`;

    await fetch(`${url1}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'steer-keep-1', kind: 'dispatch', maxHops: 6, text: 'Start audit' }),
    });
    await fetch(`${url1}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'steer-keep-1', kind: 'steer', text: 'Check line 42 first' }),
    });

    // Hits idle without entering tools or calling peer_report
    w1.onRunPhase({ state: 'model', round: 30, running: [], enteredAt: new Date().toISOString() });
    w1.onRunPhase({ state: 'idle', running: [], enteredAt: new Date().toISOString() });

    const beforeRestart = await (await fetch(`${url1}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();
    assert.equal(beforeRestart.unreadSteerCount, 1);
    assert.equal(beforeRestart.pendingSteers[0].delivered, false);
    assert.equal(beforeRestart.pendingSteers[0].text, 'Check line 42 first');
    await w1.stop();

    // Restart -> automatically requeues unread steer to host2
    const host2 = createHost();
    const w2 = makeWorld();
    await w2.start(host2);
    cleanups.push(() => w2.stop());
    const url2 = `http://127.0.0.1:${w2.address().port}`;

    assert.equal(host2.wakes.length, 1);
    assert.equal(host2.wakes[0].event.type, 'peer.steer');
    assert.equal(host2.wakes[0].opts.trigger, 'flush');
    assert.equal(host2.wakes[0].event.meta.recovery, true);
    assert.ok(host2.wakes[0].event.text.includes('Check line 42 first'));

    // Another steer arrives before first is consumed -> includes prior unread steer in wakeText
    await fetch(`${url2}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'steer-keep-1', kind: 'steer', text: 'Also check line 99' }),
    });
    assert.equal(host2.wakes.length, 2);
    assert.ok(host2.wakes[1].event.text.includes('unreadSteers (1):'));
    assert.ok(host2.wakes[1].event.text.includes('Check line 42 first'));
    assert.ok(host2.wakes[1].event.text.includes('Also check line 99'));

    // Entering tools consumes both pending steers
    w2.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: new Date().toISOString() });
    w2.onRunPhase({ state: 'tools', round: 1, running: ['workspace_read'], enteredAt: new Date().toISOString() });
    const afterTools = await (await fetch(`${url2}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();
    assert.equal(afterTools.unreadSteerCount, 0);
    assert.equal(afterTools.tasks['steer-keep-1'].pendingSteers.every((s) => s.delivered && s.readBy === 'tools'), true);

    // Also test onEventsSettled protection: unsettled steer is NOT prematurely cleared by aborted tools
    w2.onEventsSettled([{ source: 'peer-stream', type: 'peer.dispatch', meta: {} }], 'delivered');
    await fetch(`${url2}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'steer-keep-1', kind: 'steer', text: 'Wait for settle' }),
    });
    const steer3Id = host2.wakes[2].event.meta.steerId;
    assert.ok(steer3Id);

    // Simulated aborted stream tools before steer3 is settled -> must remain unread
    w2.onRunPhase({ state: 'model', round: 2, running: [], enteredAt: new Date().toISOString() });
    w2.onRunPhase({ state: 'tools', round: 2, running: ['aborted_call'], enteredAt: new Date().toISOString() });
    const stillUnread = await (await fetch(`${url2}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();
    assert.equal(stillUnread.unreadSteerCount, 1);

    // Once settled and reported via peer_report(done), marked delivered
    w2.onEventsSettled([host2.wakes[2].event], 'delivered');
    const [tool2] = w2.tools();
    const doneRes = JSON.parse(await tool2.handler({
      taskId: 'steer-keep-1',
      status: 'done',
      summary: 'All steers processed',
    }));
    assert.equal(doneRes.ok, true);
    const doneStatus = await (await fetch(`${url2}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();
    assert.equal(doneStatus.unreadSteerCount, 0);
    assert.equal(doneStatus.tasks['steer-keep-1'].pendingSteers.every((s) => s.delivered), true);
  });
});

describe('v0.2.0 evolution: structured dispatch fields, peer-cli.mjs enhancements, and manifest sync', () => {
  it('supports --env-file, --goal/--acceptance, status --compact, and wait in peer-cli.mjs without secret leaks', async () => {
    const dir = makeTempDir();
    const inboundToken = 'cli-v02-inbound-secret-xyz';
    const callbackToken = 'cli-v02-callback-secret-999';
    const envFile = join(dir, '.env');
    writeFileSync(
      envFile,
      [
        '# comment line',
        `export PEER_STREAM_TOKEN="${inboundToken}" # inline comment`,
        `PEER_CALLBACK_TOKEN=${callbackToken}`,
      ].join('\n'),
      'utf8',
    );

    const parsedEnv = parseDotEnv(readFileSync(envFile, 'utf8'));
    assert.equal(parsedEnv.PEER_STREAM_TOKEN, inboundToken);
    assert.equal(parsedEnv.PEER_CALLBACK_TOKEN, callbackToken);

    const receiver = await startMockMainBrain();
    const host = createHost();
    const world = worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token: inboundToken,
        callbackUrl: receiver.url,
        callbackToken,
        idleStallNotifyMs: 60,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    await world.start(host);
    cleanups.push(() => world.stop());
    const baseUrl = `http://127.0.0.1:${world.address().port}`;

    // Structured dispatch via --env-file
    const dispatchRes = await runCliSubprocess([
      'dispatch',
      '--env-file', envFile,
      '--url', baseUrl,
      '--task-id', 'cli-struct-1',
      '--goal', 'Deliver peer-stream v0.2.0',
      '--acceptance', 'All tests pass',
      '--acceptance', 'Zero external deps',
      '--workdir', '/tmp/work',
      '--ref', 'doc:1',
      '--text', 'Execute verification',
    ]);
    assert.equal(dispatchRes.status, 0, dispatchRes.stderr);
    assert.equal(dispatchRes.stdout.includes(inboundToken), false);
    assert.equal(dispatchRes.stderr.includes(inboundToken), false);

    const wakeText = host.wakes[0].event.text;
    assert.match(wakeText, /^\[主脑指令 kind=dispatch task=cli-struct-1 hop=1\/10\]/);
    assert.ok(wakeText.includes('epoch: 1'));
    assert.ok(wakeText.includes('goal: Deliver peer-stream v0.2.0'));
    assert.ok(wakeText.includes('acceptance:\n- All tests pass\n- Zero external deps'));
    assert.ok(wakeText.includes('workdir: /tmp/work'));
    assert.ok(wakeText.includes('refs: doc:1'));

    // status --compact prints a single line with all required diagnostics
    world.onRunPhase({ state: 'model', round: 3, running: [], enteredAt: new Date().toISOString() });
    const compactRes = await runCliSubprocess([
      'status',
      '--compact',
      '--env-file', envFile,
      '--url', baseUrl,
    ]);
    assert.equal(compactRes.status, 0, compactRes.stderr);
    const lines = compactRes.stdout.trim().split('\n');
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes('task=cli-struct-1'));
    assert.ok(lines[0].includes('phase=model'));
    assert.ok(lines[0].includes('hop=1/10'));
    assert.ok(lines[0].includes('epoch=1'));
    assert.ok(lines[0].includes('unreadSteers=0'));
    assert.ok(lines[0].includes('idleWhileRunningMs=0'));

    // wait exits on needs_continue
    setTimeout(() => {
      world.onRunPhase({ state: 'idle', running: [], enteredAt: new Date().toISOString() });
    }, 25);
    const waitStallRes = await runCliSubprocess([
      'wait',
      'cli-struct-1',
      '--timeout', '2',
      '--poll-ms', '20',
      '--env-file', envFile,
      '--url', baseUrl,
    ]);
    assert.equal(waitStallRes.status, 0, waitStallRes.stderr);
    const waitStallOut = JSON.parse(waitStallRes.stdout);
    assert.equal(waitStallOut.ok, true);
    assert.equal(waitStallOut.reason, 'needs_continue');
    assert.equal(waitStallOut.needsContinue, true);

    // wait exits with WAIT_TIMEOUT when running without stall or completion
    await runCliSubprocess([
      'steer',
      '--env-file', envFile,
      '--url', baseUrl,
      '--task-id', 'cli-struct-1',
      '--text', 'Continue',
    ]);
    world.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: new Date().toISOString() });
    const waitTimeoutRes = await runCliSubprocess([
      'wait',
      'cli-struct-1',
      '--timeout', '0.15',
      '--poll-ms', '20',
      '--env-file', envFile,
      '--url', baseUrl,
    ]);
    assert.equal(waitTimeoutRes.status, 1);
    assert.equal(JSON.parse(waitTimeoutRes.stderr).error, 'WAIT_TIMEOUT');

    // wait exits 0 on terminal done
    const [tool] = world.tools();
    setTimeout(() => {
      void tool.handler({ taskId: 'cli-struct-1', status: 'done', summary: 'Finished' });
    }, 40);
    const waitDoneRes = await runCliSubprocess([
      'wait',
      'cli-struct-1',
      '--timeout', '2',
      '--poll-ms', '20',
      '--env-file', envFile,
      '--url', baseUrl,
    ]);
    assert.equal(waitDoneRes.status, 0, waitDoneRes.stderr);
    const waitDoneOut = JSON.parse(waitDoneRes.stdout);
    assert.equal(waitDoneOut.ok, true);
    assert.equal(waitDoneOut.reason, 'terminal');
    assert.equal(waitDoneOut.status, 'done');
  });

  it('keeps package.json 0.2.4, describe.json, ENV_PROMPT.md, and envPromptVars synchronized', async () => {
    const pkgRoot = new URL('..', import.meta.url);
    const pkgJson = JSON.parse(readFileSync(new URL('./package.json', pkgRoot), 'utf8'));
    const describeJson = JSON.parse(readFileSync(new URL('./describe.json', pkgRoot), 'utf8'));
    const envPromptMd = readFileSync(new URL('./ENV_PROMPT.md', pkgRoot), 'utf8');

    assert.equal(pkgJson.version, '0.2.4');
    assert.equal(pkgJson.dependencies, undefined);
    assert.deepEqual(describeJson.tools[0].parameters, worldDef.describe.tools[0].parameters);
    assert.equal(describeJson.prompts[0].content.trim(), envPromptMd.trim());

    const dir = makeTempDir();
    const world = worldDef.create({ cfg: worldDef.defaults(), dataDir: dir, botDir: dir, secret: () => '' });
    const vars = await world.envPromptVars();
    assert.deepEqual(Object.keys(vars), ['peer.endpoint']);
    for (const declared of world.webUi('zh').promptDocs[0].vars) {
      assert.notEqual(vars[declared.name], undefined, `Missing envPromptVar ${declared.name}`);
      assert.ok(envPromptMd.includes(`{{${declared.name}}}`), `ENV_PROMPT.md should reference {{${declared.name}}}`);
    }
  });
});
