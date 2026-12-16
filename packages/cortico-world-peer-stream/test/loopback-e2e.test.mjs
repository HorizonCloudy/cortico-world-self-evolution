import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractBearerToken, timingSafeTokenEqual } from '../src/auth.mjs';
import worldDef from '../src/world.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/peer-cli.mjs', import.meta.url));
const cleanupCallbacks = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'peer-stream-e2e-'));
  cleanupCallbacks.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startMockMainBrain({ expectedToken, responder } = {}) {
  const received = [];
  const server = createServer(async (req, res) => {
    const auth = extractBearerToken(req.headers.authorization);
    if (!timingSafeTokenEqual(auth, expectedToken)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'UNAUTHORIZED' }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    received.push({ method: req.method, url: req.url, body });

    if (responder) {
      await responder(req, res, body, received.length);
      return;
    }
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: body.id, state: 'accepted', server_seq: received.length }));
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}/v1/messages`;
  cleanupCallbacks.push(
    () => new Promise((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    }),
  );
  return { server, url, received };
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
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', rejectRun);
    child.on('close', (status) => resolveRun({ status, stdout, stderr }));
  });
}

afterEach(async () => {
  while (cleanupCallbacks.length) {
    const fn = cleanupCallbacks.pop();
    await fn();
  }
});

describe('dual-stream closed loop E2E', () => {
  it('runs dispatch -> steer -> peer_report -> status -> cancel via peer-cli.mjs with zero token leaks', async () => {
    const dir = makeTempDir();
    const inboundToken = 'worker-secret-token-xyz-999';
    const callbackToken = 'main-callback-secret-888';

    const tokenFile = join(dir, 'peer.token');
    writeFileSync(tokenFile, `${inboundToken}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(tokenFile, 0o600);

    if (process.platform !== 'win32') {
      // Reject insecure 0644 token file in peer-cli
      const insecureFile = join(dir, 'insecure.token');
      writeFileSync(insecureFile, `${inboundToken}\n`, { encoding: 'utf8', mode: 0o644 });
      chmodSync(insecureFile, 0o644);
      const insecureRun = await runCliSubprocess(['status', '--url', 'http://127.0.0.1:7811', '--token-file', insecureFile]);
      assert.notEqual(insecureRun.status, 0);
      assert.ok(insecureRun.stderr.includes('INSECURE_TOKEN_FILE'));
      assert.equal(insecureRun.stdout.includes(inboundToken), false);
      assert.equal(insecureRun.stderr.includes(inboundToken), false);
    }

    const mainBrain = await startMockMainBrain({ expectedToken: callbackToken });
    const pushedEvents = [];
    const mockHost = {
      async push(event, opts) {
        const record = { cursor: pushedEvents.length + 1, ...event };
        pushedEvents.push({ event: record, opts });
        return record;
      },
      log: { info() {}, warn() {}, error() {} },
    };

    const world = worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token: inboundToken,
        callbackUrl: mainBrain.url,
        callbackToken,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    await world.start(mockHost);
    cleanupCallbacks.push(() => world.stop());
    world.onRunPhase({ state: 'idle', running: [], enteredAt: new Date().toISOString() });

    const baseUrl = `http://127.0.0.1:${world.address().port}`;
    const taskId = 'loopback-e2e-task';

    // 1. dispatch via peer-cli.mjs using 0600 token file -> trigger: 'flush'
    const dispatchRes = await runCliSubprocess([
      'dispatch',
      '--url', baseUrl,
      '--token-file', tokenFile,
      '--task-id', taskId,
      '--max-hops', '5',
      '--workdir', '/tmp/demo-workspace',
      '--ref', 'src:1001',
      '--ref', 'note:2002',
      '--text', 'Audit peer stream package structure',
    ]);
    assert.equal(dispatchRes.status, 0, dispatchRes.stderr);
    const dispatchOut = JSON.parse(dispatchRes.stdout);
    assert.equal(dispatchOut.ok, true);
    assert.equal(dispatchOut.trigger, 'flush');
    assert.equal(dispatchOut.task.status, 'running');
    assert.equal(dispatchOut.task.hop, 1);
    assert.equal(pushedEvents.length, 1);
    assert.equal(pushedEvents[0].opts.trigger, 'flush');
    assert.equal(pushedEvents[0].event.type, 'peer.dispatch');
    assert.match(pushedEvents[0].event.text, /^\[主脑指令 kind=dispatch task=loopback-e2e-task hop=1\/5\]/);
    assert.equal(dispatchRes.stdout.includes(inboundToken), false);
    assert.equal(dispatchRes.stderr.includes(inboundToken), false);

    // 2. steer via peer-cli.mjs using env var -> trigger: 'interrupt'
    const steerRes = await runCliSubprocess([
      'steer',
      '--url', baseUrl,
      '--task-id', taskId,
      '--text', 'Focus on fail-closed loopback checks first',
    ], { PEER_STREAM_TOKEN: inboundToken });
    assert.equal(steerRes.status, 0, steerRes.stderr);
    const steerOut = JSON.parse(steerRes.stdout);
    assert.equal(steerOut.ok, true);
    assert.equal(steerOut.trigger, 'interrupt');
    assert.equal(steerOut.task.hop, 2);
    assert.equal(pushedEvents.length, 2);
    assert.equal(pushedEvents[1].opts.trigger, 'interrupt');
    assert.equal(pushedEvents[1].event.type, 'peer.steer');
    assert.match(pushedEvents[1].event.text, /^\[主脑指令 kind=steer task=loopback-e2e-task hop=2\/5\]/);

    // 3. Call peer_report tool -> verify main brain receives device_id & structured header, zero token leak
    const [peerReportTool] = world.tools();
    const receiptRaw = await peerReportTool.handler({
      taskId,
      status: 'progress',
      summary: 'Completed auth and boundary review',
      artifacts: ['pkg/src/auth.mjs', 'pkg/src/protocol.mjs'],
      nextSuggestedAction: 'Proceed to circuit-breaker tests',
    });
    assert.equal(typeof receiptRaw, 'string');
    assert.equal(receiptRaw.includes(callbackToken), false);
    assert.equal(receiptRaw.includes(inboundToken), false);
    const receipt = JSON.parse(receiptRaw);
    const expectedReportId = `peer-worker-p${world.address().port}-e1-loopback-e2e-task-r1`;
    assert.equal(receipt.ok, true);
    assert.equal(receipt.id, expectedReportId);
    assert.equal(receipt.device_id, 'peer-worker-stream');
    assert.equal(receipt.seq, 1);

    assert.equal(mainBrain.received.length, 1);
    const msg = mainBrain.received[0].body;
    assert.equal(msg.device_id, 'peer-worker-stream');
    assert.equal(msg.id, expectedReportId);
    assert.ok(Number.isFinite(Date.parse(msg.created_at)));
    assert.equal(
      msg.text.split('\n')[0],
      '[副流回报 task=loopback-e2e-task status=progress hop=2/5]',
    );
    assert.ok(msg.text.includes('Completed auth and boundary review'));
    assert.ok(msg.text.includes('artifacts: pkg/src/auth.mjs, pkg/src/protocol.mjs'));

    // 4. status via peer-cli.mjs
    const statusRes = await runCliSubprocess(['status', '--url', baseUrl, '--token-file', tokenFile]);
    assert.equal(statusRes.status, 0, statusRes.stderr);
    const statusOut = JSON.parse(statusRes.stdout);
    assert.equal(statusOut.activeTaskId, taskId);
    assert.equal(statusOut.totalHops, 2);
    assert.equal(statusOut.runPhase.state, 'idle');
    assert.ok(statusOut.lastReportAt);

    // 5. cancel via peer-cli.mjs -> trigger: 'interrupt'
    const cancelRes = await runCliSubprocess([
      'cancel',
      '--url', baseUrl,
      '--token-file', tokenFile,
      '--task-id', taskId,
      '--text', 'Superseded by newer priority',
    ]);
    assert.equal(cancelRes.status, 0, cancelRes.stderr);
    const cancelOut = JSON.parse(cancelRes.stdout);
    assert.equal(cancelOut.ok, true);
    assert.equal(cancelOut.trigger, 'interrupt');
    assert.equal(cancelOut.task.status, 'cancelled');
    assert.equal(pushedEvents.length, 3);
    assert.equal(pushedEvents[2].opts.trigger, 'interrupt');
    assert.equal(pushedEvents[2].event.type, 'peer.cancel');

    // Anti-chatter: peer_report must reject after task is cancelled
    const afterCancelReport = await peerReportTool.handler({
      taskId,
      status: 'progress',
      summary: 'Trying to chat after cancel',
    });
    assert.equal(afterCancelReport.failed, true);
    assert.equal(JSON.parse(afterCancelReport.text).error, 'TASK_TERMINAL_CANCELLED');
  });

  it('reports callback errors honestly without leaking callback tokens and allows retry', async () => {
    const dir = makeTempDir();
    const inboundToken = 'inbound-err-token-123';
    const callbackToken = 'callback-secret-must-never-leak';
    let attempt = 0;

    const mainBrain = await startMockMainBrain({
      expectedToken: callbackToken,
      responder(_req, res, body, n) {
        attempt = n;
        if (n === 1) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            error: 'MAIN_BUSY',
            message: `Upstream rejected with token ${callbackToken}`,
          }));
          return;
        }
        res.writeHead(201, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: body.id, state: 'accepted', server_seq: n }));
      },
    });

    const world = worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token: inboundToken,
        callbackUrl: mainBrain.url,
        callbackToken,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    await world.start({ async pushEvent(e) { return { cursor: 1, ...e }; } });
    cleanupCallbacks.push(() => world.stop());

    const baseUrl = `http://127.0.0.1:${world.address().port}`;
    const dispatch = await fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${inboundToken}` },
      body: JSON.stringify({ taskId: 'retry-task-1', kind: 'dispatch', text: 'Run work' }),
    });
    assert.equal(dispatch.status, 200);

    const [peerReportTool] = world.tools();
    const failOutcome = await peerReportTool.handler({
      taskId: 'retry-task-1',
      status: 'done',
      summary: 'Finished work',
    });
    assert.equal(failOutcome.failed, true);
    assert.equal(failOutcome.text.includes(callbackToken), false);
    const parsedFail = JSON.parse(failOutcome.text);
    assert.equal(parsedFail.error, 'MAIN_BUSY');
    assert.equal(parsedFail.status, 503);
    assert.ok(parsedFail.message.includes('[REDACTED]'));

    // Task must remain running so the worker can retry peer_report
    const retryRaw = await peerReportTool.handler({
      taskId: 'retry-task-1',
      status: 'done',
      summary: 'Finished work (retry)',
    });
    assert.equal(typeof retryRaw, 'string');
    const retryOk = JSON.parse(retryRaw);
    assert.equal(retryOk.ok, true);
    assert.equal(retryOk.id, `peer-worker-p${world.address().port}-e1-retry-task-1-r2`);
    assert.equal(attempt, 2);

    // Anti-chatter: cannot report again after status=done, nor for unknown taskId
    const afterDone = await peerReportTool.handler({
      taskId: 'retry-task-1',
      status: 'progress',
      summary: 'idle chatter after done',
    });
    assert.equal(afterDone.failed, true);
    assert.equal(JSON.parse(afterDone.text).error, 'TASK_TERMINAL_DONE');

    const unknownTask = await peerReportTool.handler({
      taskId: 'never-dispatched',
      status: 'progress',
      summary: 'hello main brain',
    });
    assert.equal(unknownTask.failed, true);
    assert.equal(JSON.parse(unknownTask.text).error, 'TASK_NOT_FOUND');
  });

  it('returns CALLBACK_TIMEOUT cleanly when main brain callback hangs past callbackTimeoutMs', async () => {
    const dir = makeTempDir();
    const inboundToken = 'timeout-inbound-123';
    const callbackToken = 'timeout-cb-secret';
    let hangTimer;
    const hangingServer = createServer((_req, res) => {
      hangTimer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end('{}');
        }
      }, 2000);
      hangTimer.unref?.();
    });
    await new Promise((r) => hangingServer.listen(0, '127.0.0.1', r));
    cleanupCallbacks.push(() => {
      clearTimeout(hangTimer);
      return new Promise((r) => {
        hangingServer.close(() => r());
        hangingServer.closeAllConnections?.();
      });
    });

    const world = worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token: inboundToken,
        callbackUrl: `http://127.0.0.1:${hangingServer.address().port}/v1/messages`,
        callbackToken,
        callbackTimeoutMs: 150,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    await world.start({ async pushEvent(e) { return { cursor: 1, ...e }; } });
    cleanupCallbacks.push(() => world.stop());

    const baseUrl = `http://127.0.0.1:${world.address().port}`;
    await fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${inboundToken}` },
      body: JSON.stringify({ taskId: 'timeout-task-1', kind: 'dispatch', text: 'Run slow check' }),
    });

    const [peerReportTool] = world.tools();
    const res = await peerReportTool.handler({
      taskId: 'timeout-task-1',
      status: 'progress',
      summary: 'progress ping',
    });
    assert.equal(res.failed, true);
    assert.equal(res.text.includes(callbackToken), false);
    assert.equal(JSON.parse(res.text).error, 'CALLBACK_TIMEOUT');
  });
});
