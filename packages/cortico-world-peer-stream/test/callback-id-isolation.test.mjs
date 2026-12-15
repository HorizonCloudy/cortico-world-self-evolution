import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worldDef from '../src/world.mjs';
import {
  buildCallbackId,
  buildMainCallbackPayload,
  buildNeedsContinuePayload,
  sanitizeWorkerTag,
} from '../src/protocol.mjs';

const cleanups = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'peer-stream-v022-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function createHost() {
  return {
    async pushEvent(event) { return { cursor: 1, ...event }; },
    log: { info() {}, warn() {}, error() {} },
  };
}

async function startDeduplicatingMainBrain({ failFirstAttempt = false } = {}) {
  const seenById = new Map();
  const messages = [];
  let attempts = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    attempts += 1;
    if (failFirstAttempt && attempts === 1) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'MAIN_BUSY', message: 'try again' }));
      return;
    }
    const prev = seenById.get(body.id);
    if (prev !== undefined) {
      if (prev !== body.text) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'ID_PAYLOAD_CONFLICT' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: body.id, state: 'duplicate', server_seq: messages.length }));
      return;
    }
    seenById.set(body.id, body.text);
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
  return { url, messages, seenById, getAttempts: () => attempts };
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

describe('v0.2.2 callback ID isolation & retry idempotency', () => {
  it('formats callback IDs with sanitized workerTag, epoch, and kind while remaining backward-compatible when omitted', () => {
    assert.equal(sanitizeWorkerTag('  worker/7811/alpha! '), 'worker-7811-alpha');
    assert.equal(
      buildMainCallbackPayload({ taskId: 'callback-task', seq: 1, status: 'done', hop: 1, maxHops: 10, epoch: 13, workerTag: 'p7811', summary: 'ok' }).id,
      'peer-worker-p7811-e13-callback-task-r1',
    );
    assert.equal(
      buildNeedsContinuePayload({ taskId: 'callback-task', seq: 1, hop: 1, maxHops: 10, epoch: 13, workerTag: 'p7812' }).id,
      'peer-worker-p7812-e13-callback-task-nc1',
    );
    // Without workerTag -> degrades cleanly to peer-worker-e<epoch>-<taskId>-<kind><seq>
    assert.equal(
      buildCallbackId({ epoch: 4, taskId: 'callback-task', seq: 2, kind: 'r' }),
      'peer-worker-e4-callback-task-r2',
    );
    assert.equal(
      buildCallbackId({ epoch: 4, taskId: 'callback-task', seq: 2, kind: 'nc' }),
      'peer-worker-e4-callback-task-nc2',
    );
    // Without workerTag and without epoch -> preserves legacy format for report
    assert.equal(
      buildCallbackId({ taskId: 'legacy-task', seq: 1, kind: 'r' }),
      'peer-worker-legacy-task-1',
    );
  });

  it('isolates callback IDs across two worker ports handling the same taskId (0 ID_PAYLOAD_CONFLICT)', async () => {
    const mainBrain = await startDeduplicatingMainBrain();
    const dir1 = makeTempDir();
    const dir2 = makeTempDir();
    const token = 'iso-token-001';
    const cbToken = 'iso-cb-001';

    const w1 = worldDef.create({
      cfg: { ...worldDef.defaults(), enabled: true, host: '127.0.0.1', port: 0, token, callbackUrl: mainBrain.url, callbackToken: cbToken, idleStallNotifyMs: 40 },
      dataDir: dir1, botDir: dir1, secret: () => '',
    });
    const w2 = worldDef.create({
      cfg: { ...worldDef.defaults(), enabled: true, host: '127.0.0.1', port: 0, token, callbackUrl: mainBrain.url, callbackToken: cbToken, idleStallNotifyMs: 40 },
      dataDir: dir2, botDir: dir2, secret: () => '',
    });
    await w1.start(createHost());
    await w2.start(createHost());
    cleanups.push(() => w1.stop(), () => w2.stop());

    const port1 = w1.address().port;
    const port2 = w2.address().port;
    assert.notEqual(port1, port2);

    // Worker 1 (simulating 7812) gets dispatched, stalls and emits needs_continue
    const d1 = await fetch(`http://127.0.0.1:${port1}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'shared-callback-task', kind: 'dispatch', text: 'Run on worker 1' }),
    });
    assert.equal(d1.status, 200);
    w1.onRunPhase({ state: 'model', round: 1 });
    w1.onRunPhase({ state: 'idle' });
    await sleep(90);
    assert.equal(mainBrain.messages.length, 1);
    const idFromW1 = mainBrain.messages[0].id;
    assert.equal(idFromW1, `peer-worker-p${port1}-e1-shared-callback-task-nc1`);

    // Main brain reassigns the exact same taskId to Worker 2 (simulating 7811) -> reports done with seq=1
    const d2 = await fetch(`http://127.0.0.1:${port2}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'shared-callback-task', kind: 'dispatch', text: 'Reassigned to worker 2' }),
    });
    assert.equal(d2.status, 200);
    const [tool2] = w2.tools();
    const rep2 = JSON.parse(await tool2.handler({
      taskId: 'shared-callback-task',
      status: 'done',
      summary: 'Completed on worker 2',
    }));
    assert.equal(rep2.ok, true);
    assert.equal(rep2.id, `peer-worker-p${port2}-e1-shared-callback-task-r1`);
    assert.notEqual(rep2.id, idFromW1);
    assert.equal(mainBrain.messages.length, 2);
  });

  it('isolates needs_continue vs peer_report and distinct epochs for the same taskId on the same worker', async () => {
    const mainBrain = await startDeduplicatingMainBrain();
    const dir = makeTempDir();
    const token = 'iso-token-002';
    const cbToken = 'iso-cb-002';

    const w = worldDef.create({
      cfg: { ...worldDef.defaults(), enabled: true, host: '127.0.0.1', port: 0, token, callbackUrl: mainBrain.url, callbackToken: cbToken, idleStallNotifyMs: 40 },
      dataDir: dir, botDir: dir, secret: () => '',
    });
    await w.start(createHost());
    cleanups.push(() => w.stop());

    const port = w.address().port;
    const postTask = (body) => fetch(`http://127.0.0.1:${port}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

    // Epoch 1: dispatch -> needs_continue -> peer_report(progress) -> cancel
    assert.equal((await postTask({ taskId: 'same-task-multi', kind: 'dispatch', text: 'Run epoch 1' })).status, 200);
    w.onRunPhase({ state: 'model', round: 1 });
    w.onRunPhase({ state: 'idle' });
    await sleep(90);
    assert.equal(mainBrain.messages.length, 1);
    const ncId = mainBrain.messages[0].id;
    assert.equal(ncId, `peer-worker-p${port}-e1-same-task-multi-nc1`);

    const [tool] = w.tools();
    const rep1 = JSON.parse(await tool.handler({
      taskId: 'same-task-multi',
      status: 'progress',
      summary: 'Progress in epoch 1',
    }));
    assert.equal(rep1.ok, true);
    assert.equal(rep1.id, `peer-worker-p${port}-e1-same-task-multi-r2`);
    assert.notEqual(rep1.id, ncId);

    // Cancel and re-dispatch same taskId -> bumps to epoch 2
    assert.equal((await fetch(`http://127.0.0.1:${port}/v1/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'same-task-multi', text: 'Cancel before rerun' }),
    })).status, 200);

    const d2 = await postTask({ taskId: 'same-task-multi', kind: 'dispatch', text: 'Run epoch 2' });
    assert.equal(d2.status, 200);
    assert.equal((await d2.json()).task.epoch, 2);

    const repEpoch2 = JSON.parse(await tool.handler({
      taskId: 'same-task-multi',
      status: 'done',
      epoch: 2,
      summary: 'Done in epoch 2',
    }));
    assert.equal(repEpoch2.ok, true);
    assert.equal(repEpoch2.id, `peer-worker-p${port}-e2-same-task-multi-r1`);
    assert.notEqual(repEpoch2.id, rep1.id);
    assert.notEqual(repEpoch2.id, ncId);
  });

  it('reuses the exact same deterministic callback ID when retrying an identical failed peer_report', async () => {
    const mainBrain = await startDeduplicatingMainBrain({ failFirstAttempt: true });
    const dir = makeTempDir();
    const token = 'iso-token-003';
    const cbToken = 'iso-cb-003';

    const w = worldDef.create({
      cfg: { ...worldDef.defaults(), enabled: true, host: '127.0.0.1', port: 0, token, callbackUrl: mainBrain.url, callbackToken: cbToken },
      dataDir: dir, botDir: dir, secret: () => '',
    });
    await w.start(createHost());
    cleanups.push(() => w.stop());

    const port = w.address().port;
    await fetch(`http://127.0.0.1:${port}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'idempotent-retry', kind: 'dispatch', text: 'Do work' }),
    });

    const [tool] = w.tools();
    const reportArgs = { taskId: 'idempotent-retry', status: 'done', summary: 'Exact same summary payload' };

    // First attempt fails with 503
    const failRes = await tool.handler(reportArgs);
    assert.equal(failRes.failed, true);
    const failObj = JSON.parse(failRes.text);
    assert.equal(failObj.seq, 1);

    // Retry with identical args -> reuses seq=1 and exact same deterministic ID
    const okRaw = await tool.handler(reportArgs);
    assert.equal(typeof okRaw, 'string');
    const okObj = JSON.parse(okRaw);
    assert.equal(okObj.ok, true);
    assert.equal(okObj.seq, 1);
    assert.equal(okObj.id, `peer-worker-p${port}-e1-idempotent-retry-r1`);
    assert.equal(mainBrain.getAttempts(), 2);
  });
});
