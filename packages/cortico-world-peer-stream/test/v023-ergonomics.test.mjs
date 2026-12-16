import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import worldDef from '../src/world.mjs';
import { formatCompactStatus, isDirectCliExecution } from '../src/peer-cli.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/peer-cli.mjs', import.meta.url));
const cleanups = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'peer-stream-v023-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeTokenFile(dir, name, token) {
  const p = join(dir, name);
  writeFileSync(p, `${token}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(p, 0o600);
  return p;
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
    log: { info() {}, warn() {}, error() {} },
  };
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

describe('peer-stream v0.2.3 ergonomics', () => {
  it('resolves symlinked CLI entry cleanly with non-empty output and exit code', async () => {
    const dir = makeTempDir();
    const token = 'symlink-cli-token-001';
    const tokFile = makeTokenFile(dir, 'tok.token', token);
    const link = join(dir, 'linked-src');
    symlinkSync(dirname(CLI_PATH), link, process.platform === 'win32' ? 'junction' : 'dir');
    const linkPath = join(link, basename(CLI_PATH));

    assert.equal(isDirectCliExecution(linkPath, import.meta.url), false);
    assert.equal(isDirectCliExecution(linkPath, new URL('../src/peer-cli.mjs', import.meta.url).href), true);

    const child = spawn(
      process.execPath,
      [linkPath, 'status', '--url', 'http://127.0.0.1:1', '--token-file', tokFile, '--timeout-ms', '200'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const status = await new Promise((resolveRun, rejectRun) => {
      child.on('error', rejectRun);
      child.on('close', resolveRun);
    });

    assert.equal(status, 1);
    assert.ok(stderr.trim().length > 0, 'symlinked CLI must not exit silently');
    assert.ok(stderr.includes('REQUEST_TIMEOUT') || stderr.includes('CLI_ERROR') || stderr.includes('ECONNREFUSED') || stderr.includes('TypeError'));
  });

  it('formats round, phaseAge, running tools, lastReport=progress, and awaiting_async in compact status', () => {
    const line = formatCompactStatus({
      epoch: 18,
      activeTaskId: 'status-demo',
      activeTask: {
        taskId: 'status-demo',
        status: 'running',
        hop: 2,
        maxHops: 8,
        awaitingAsync: true,
        lastReportStatus: 'progress',
      },
      runPhase: {
        state: 'tools',
        round: 7,
        running: ['workspace_run', 'workspace_read'],
        enteredAt: new Date(Date.now() - 4200).toISOString(),
      },
      unreadSteerCount: 1,
      idleWhileRunningMs: 0,
      needsContinue: false,
      awaitingAsync: true,
    });

    assert.ok(line.includes('task=status-demo'));
    assert.ok(line.includes('status=running(awaiting_async)'));
    assert.ok(line.includes('phase=tools'));
    assert.ok(line.includes('hop=2/8'));
    assert.ok(line.includes('epoch=18'));
    assert.ok(line.includes('unreadSteers=1'));
    assert.ok(line.includes('idleWhileRunningMs=0'));
    assert.ok(line.includes('round=7'));
    assert.match(line, /phaseAge=\d+s/);
    assert.ok(line.includes('running=workspace_run,workspace_read'));
    assert.ok(line.includes('lastReport=progress'));
  });

  it('suppresses false needs_continue on progress with awaitingAsync=true and clears on steer/non-async report', async () => {
    const dir = makeTempDir();
    const token = 'async-wait-token';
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
        callbackToken: 'async-cb-token',
        idleStallNotifyMs: 40,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    await world.start(host);
    cleanups.push(() => world.stop());

    const baseUrl = `http://127.0.0.1:${world.address().port}`;
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const getStatus = async () => (await fetch(`${baseUrl}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();

    assert.equal((await fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'async-job-1', kind: 'dispatch', text: 'Render long job' }),
    })).status, 200);

    const [peerReportTool] = world.tools();
    const repRes = JSON.parse(await peerReportTool.handler({
      taskId: 'async-job-1',
      status: 'progress',
      awaitingAsync: true,
      summary: 'Started background job, waiting for wake',
    }));
    assert.equal(repRes.ok, true);

    world.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: new Date().toISOString() });
    world.onTurnEnded();
    world.onRunPhase({ state: 'idle', running: [], enteredAt: new Date().toISOString() });

    await sleep(90);
    assert.equal(receiver.messages.length, 1); // only the progress callback, no needs_continue
    const stAwaiting = await getStatus();
    assert.equal(stAwaiting.awaitingAsync, true);
    assert.equal(stAwaiting.needsContinue, false);
    assert.ok(formatCompactStatus(stAwaiting).includes('status=running(awaiting_async)'));

    // Steer clears awaitingAsync; subsequent idle without progress/awaitingAsync triggers needs_continue
    assert.equal((await fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'async-job-1', kind: 'steer', text: 'Check job now' }),
    })).status, 200);
    const stAfterSteer = await getStatus();
    assert.equal(stAfterSteer.awaitingAsync, false);

    world.onRunPhase({ state: 'model', round: 2, running: [], enteredAt: new Date().toISOString() });
    world.onTurnEnded();
    world.onRunPhase({ state: 'idle', running: [], enteredAt: new Date().toISOString() });

    await sleep(90);
    assert.equal(receiver.messages.length, 2);
    assert.equal(receiver.messages[1].device_id, 'peer-worker-stream');
    assert.match(receiver.messages[1].text, /^\[副流提醒 task=async-job-1 status=needs_continue /);
  });

  it('FLU-01 (G3): auto-nudges once per hop on normal onTurnEnded while task is running, and suppresses on awaitingAsync/incomplete', async () => {
    const dir = makeTempDir();
    const token = 'nudge-token';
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
        callbackToken: 'nudge-cb-token',
        idleStallNotifyMs: 60000,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    await world.start(host);
    cleanups.push(() => world.stop());

    const baseUrl = `http://127.0.0.1:${world.address().port}`;
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    assert.equal((await fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'nudge-task-1', kind: 'dispatch', text: 'Do work' }),
    })).status, 200);
    assert.equal(host.wakes.length, 1); // dispatch wake

    // Normal turn ended while task is still running -> auto-nudge fires once
    world.onRunPhase({ state: 'model', round: 7, running: [], enteredAt: new Date().toISOString() });
    world.onTurnEnded();
    assert.equal(host.wakes.length, 2);
    assert.equal(host.wakes[1].event.meta.kind, 'auto_nudge');
    assert.equal(host.wakes[1].opts.trigger, 'flush');
    assert.match(host.wakes[1].event.text, /任务尚未结单/);

    // Second normal onTurnEnded on the same hop -> capped at 1, no loop
    world.onTurnEnded();
    assert.equal(host.wakes.length, 2);

    // Incomplete turn ended after steer -> does NOT fire auto-nudge
    assert.equal((await fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'nudge-task-1', kind: 'steer', text: 'Continue' }),
    })).status, 200);
    assert.equal(host.wakes.length, 3);
    world.onRunPhase({ state: 'model', round: 1, running: [], enteredAt: new Date().toISOString() });
    world.onTurnEnded({ kind: 'response-incomplete', responseId: 'r1', incompleteReason: 'deadline' });
    assert.equal(host.wakes.length, 3);
  });
});
