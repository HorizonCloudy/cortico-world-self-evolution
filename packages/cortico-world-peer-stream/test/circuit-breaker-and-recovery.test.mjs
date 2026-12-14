import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worldDef from '../src/world.mjs';

const cleanups = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'peer-stream-cb-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startMainReceiver() {
  const messages = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    messages.push(body);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: body.id, state: 'accepted', server_seq: messages.length }));
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const url = `http://127.0.0.1:${server.address().port}/v1/messages`;
  cleanups.push(
    () => new Promise((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    }),
  );
  return { url, messages };
}

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()();
  }
});

describe('hop circuit breaker and state persistence', () => {
  it('trips 409 HOP_LIMIT_EXCEEDED once maxHops is exceeded, sends only one blocked notification, and stops waking', async () => {
    const dir = makeTempDir();
    const token = 'circuit-token-123';
    const receiver = await startMainReceiver();
    const wakes = [];
    const host = {
      async pushEvent(event, opts) {
        wakes.push({ event, opts });
        return { cursor: wakes.length, ...event };
      },
      log: { warn() {}, info() {}, error() {} },
    };

    const world = worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token,
        callbackUrl: receiver.url,
        callbackToken: 'cb-token-123',
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    await world.start(host);
    cleanups.push(() => world.stop());

    const baseUrl = `http://127.0.0.1:${world.address().port}`;
    const postTask = (payload) => fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(payload),
    });

    // maxHops = 3 -> hops 1, 2, 3 succeed
    for (const [hop, kind] of [[1, 'dispatch'], [2, 'steer'], [3, 'steer']]) {
      const res = await postTask({
        taskId: 'loop-guard-1',
        kind,
        hop,
        maxHops: 3,
        text: `step ${hop}`,
      });
      assert.equal(res.status, 200);
    }
    assert.equal(wakes.length, 3);
    assert.equal(receiver.messages.length, 0);

    // hop 4 -> exceeds maxHops (3) -> 409 HOP_LIMIT_EXCEEDED, 0 extra wakes, 1 terminal blocked notification
    const over1 = await postTask({
      taskId: 'loop-guard-1',
      kind: 'steer',
      hop: 4,
      maxHops: 3,
      text: 'step 4 should trip circuit breaker',
    });
    assert.equal(over1.status, 409);
    const over1Body = await over1.json();
    assert.equal(over1Body.error, 'HOP_LIMIT_EXCEEDED');
    assert.equal(over1Body.task.status, 'blocked');
    assert.equal(wakes.length, 3);
    assert.equal(receiver.messages.length, 1);
    assert.equal(receiver.messages[0].device_id, 'peer-worker-stream');
    assert.match(receiver.messages[0].text, /^\[副流回报 task=loop-guard-1 status=blocked hop=3\/3\]/);

    // hop 5 -> still 409 HOP_LIMIT_EXCEEDED, still 0 extra wakes, still only 1 blocked notification
    const over2 = await postTask({
      taskId: 'loop-guard-1',
      kind: 'steer',
      hop: 5,
      text: 'step 5 must remain blocked without duplicate notice',
    });
    assert.equal(over2.status, 409);
    assert.equal((await over2.json()).error, 'HOP_LIMIT_EXCEEDED');
    assert.equal(wakes.length, 3);
    assert.equal(receiver.messages.length, 1);
  });

  it('persists state atomically with 0600 permissions and restores task history across restart', async () => {
    const dir = makeTempDir();
    const stateFile = join(dir, 'peer-stream-state.json');
    const token = 'restart-token-123';
    const receiver = await startMainReceiver();

    const makeWorld = () => worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token,
        callbackUrl: receiver.url,
        callbackToken: 'cb-restart-token',
        stateFile,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });

    const host1 = { async pushEvent(e) { return { cursor: 1, ...e }; }, log: { warn() {} } };
    const w1 = makeWorld();
    await w1.start(host1);
    const url1 = `http://127.0.0.1:${w1.address().port}`;

    await fetch(`${url1}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'persist-task-1', kind: 'dispatch', hop: 1, maxHops: 4, text: 'phase 1' }),
    });
    await fetch(`${url1}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'persist-task-1', kind: 'steer', hop: 2, text: 'phase 2' }),
    });
    const [tool1] = w1.tools();
    const rep1 = JSON.parse(await tool1.handler({
      taskId: 'persist-task-1',
      status: 'progress',
      summary: 'before restart checkpoint',
    }));
    assert.equal(rep1.seq, 1);
    await w1.stop();

    // Check 0600 file permission on POSIX
    if (process.platform !== 'win32') {
      const mode = statSync(stateFile).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Restart with a fresh world instance pointing to the same stateFile
    const wakes2 = [];
    const host2 = {
      async pushEvent(e, opts) { wakes2.push({ e, opts }); return { cursor: 1, ...e }; },
      log: { warn() {} },
    };
    const w2 = makeWorld();
    await w2.start(host2);
    cleanups.push(() => w2.stop());
    const url2 = `http://127.0.0.1:${w2.address().port}`;

    const statusRes = await fetch(`${url2}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.activeTaskId, 'persist-task-1');
    assert.equal(status.totalHops, 2);
    assert.ok(status.lastReportAt);
    assert.equal(status.tasks['persist-task-1'].hop, 2);
    assert.equal(status.tasks['persist-task-1'].reportSeq, 1);

    // Continue steering and reporting after restart; hop and seq must stay monotonic
    const steerAfterRestart = await fetch(`${url2}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'persist-task-1', kind: 'steer', text: 'phase 3 after restart' }),
    });
    assert.equal(steerAfterRestart.status, 200);
    assert.equal((await steerAfterRestart.json()).task.hop, 3);
    assert.equal(wakes2.length, 1);

    const [tool2] = w2.tools();
    const rep2 = JSON.parse(await tool2.handler({
      taskId: 'persist-task-1',
      status: 'done',
      summary: 'completed after restart',
    }));
    assert.equal(rep2.seq, 2);
    assert.equal(rep2.id, `peer-worker-p${w2.address().port}-e1-persist-task-1-r2`);

    const finalStatus = await (await fetch(`${url2}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();
    assert.equal(finalStatus.activeTaskId, null);
    assert.equal(finalStatus.totalHops, 3);
    assert.equal(finalStatus.tasks['persist-task-1'].status, 'done');

    // Also verify a blocked task stays blocked across restart without sending a duplicate notification
    await fetch(`${url2}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'blocked-persist', kind: 'dispatch', hop: 1, maxHops: 1, text: 'once' }),
    });
    const trip = await fetch(`${url2}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'blocked-persist', kind: 'steer', hop: 2, text: 'twice' }),
    });
    assert.equal(trip.status, 409);
    const notifyCountBeforeRestart = receiver.messages.length;
    await w2.stop();

    const wakes3 = [];
    const w3 = makeWorld();
    await w3.start({ async pushEvent(e) { wakes3.push(e); return { cursor: 1, ...e }; }, log: { warn() {} } });
    cleanups.push(() => w3.stop());
    const afterRestartBlocked = await fetch(`http://127.0.0.1:${w3.address().port}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId: 'blocked-persist', kind: 'steer', hop: 3, text: 'thrice' }),
    });
    assert.equal(afterRestartBlocked.status, 409);
    assert.equal((await afterRestartBlocked.json()).error, 'HOP_LIMIT_EXCEEDED');
    assert.equal(wakes3.length, 0);
    assert.equal(receiver.messages.length, notifyCountBeforeRestart);
  });
});
