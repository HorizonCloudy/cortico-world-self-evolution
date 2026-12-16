import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import worldDef, { renderPeerGauge, renderStaticPeerEnvPrompt } from '../src/world.mjs';
import { PeerTaskStore } from '../src/protocol.mjs';
import { formatCompactStatus } from '../src/peer-cli.mjs';

const CLI_PATH = fileURLToPath(new URL('../src/peer-cli.mjs', import.meta.url));
const DISPATCH_SCRIPT = fileURLToPath(new URL('../../../toolkit/kit/scripts/dispatch', import.meta.url));
const cleanups = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'peer-stream-v024-'));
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

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function renderTemplateLikeCortico(template, vars) {
  return template.replace(/\{\{\s*([\w.]+)\s*(?:\|([^}]*))?\}\}/g, (whole, name, fallback) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) return whole;
    const val = vars[name] ?? '';
    if (val !== '') return val;
    return fallback === undefined ? '' : fallback.trim();
  }).trim();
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

async function startMockMainBrain({ gateCallback = null } = {}) {
  const messages = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (gateCallback) {
      await gateCallback(body, messages.length);
    }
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

function runSubprocess(cmd, args, env = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(cmd, args, {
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

describe('v0.2.4 4-tuple commit fence (assignmentRev, epoch, hop, reportSeq)', () => {
  it('blocks both probe.mjs interleavings (sameEpoch new hop & cancel+redispatch newEpoch) 100%', () => {
    // 1) sameEpoch new hop (dispatch -> prepareReport -> dispatch/steer advancing hop -> late old ACK)
    const s1 = new PeerTaskStore('');
    s1.applyTaskAction({ taskId: 'synthetic', kind: 'dispatch', text: 'hop1' });
    const oldHop1 = s1.prepareReport({ taskId: 'synthetic', status: 'done', summary: 'completed hop 1' });
    assert.deepEqual(
      [oldHop1.assignmentRev, oldHop1.epoch, oldHop1.hop, oldHop1.reportSeq],
      [1, 1, 1, 1],
    );

    // Same-taskId dispatch/steer advances hop to 2 and bumps assignmentRev to 2
    s1.applyTaskAction({ taskId: 'synthetic', kind: 'dispatch', text: 'hop2' });
    s1.applyTaskAction({ taskId: 'synthetic', kind: 'steer', text: 'steer hop3' });
    const active1 = s1.activeTask();
    assert.deepEqual([active1.assignmentRev, active1.epoch, active1.hop, active1.status], [3, 1, 3, 'running']);

    // Unfenced probe.mjs style finalizeReport MUST be rejected with FENCE_REQUIRED
    const unfenced = s1.finalizeReport('synthetic', { ok: true, status: 'done', reportId: 'old-unfenced' });
    assert.equal(unfenced.accepted, false);
    assert.equal(unfenced.rejected, true);
    assert.equal(unfenced.code, 'FENCE_REQUIRED');
    assert.equal(s1.activeTask().status, 'running');

    // Fenced late ACK from hop 1 MUST be rejected with STALE_ASSIGNMENT_REV without clearing unread steer
    const staleHopAck = s1.finalizeReport('synthetic', {
      fence: oldHop1.fence,
      ok: true,
      status: 'done',
      reportId: 'old-hop1',
    });
    assert.equal(staleHopAck.accepted, false);
    assert.equal(staleHopAck.rejected, true);
    assert.equal(staleHopAck.code, 'STALE_ASSIGNMENT_REV');
    assert.equal(s1.activeTask().status, 'running');
    assert.equal(s1.activeTask().hop, 3);
    assert.equal(s1.activeTask().lastReportSeq, 0);
    assert.equal(s1.unreadSteers('synthetic').length, 1);

    // 2) cancel + re-dispatch same taskId into newEpoch -> late epoch1 ACK rejected
    const s2 = new PeerTaskStore('');
    s2.applyTaskAction({ taskId: 'synthetic', kind: 'dispatch', text: 'epoch1' });
    const oldEpoch1 = s2.prepareReport({ taskId: 'synthetic', status: 'done', summary: 'old epoch1' });
    s2.applyTaskAction({ taskId: 'synthetic', kind: 'cancel', text: 'abort epoch1' });

    const afterCancelAck = s2.finalizeReport('synthetic', {
      fence: oldEpoch1.fence,
      ok: true,
      status: 'done',
      reportId: 'late-after-cancel',
    });
    assert.equal(afterCancelAck.rejected, true);
    assert.equal(afterCancelAck.code, 'STALE_ASSIGNMENT_REV');
    assert.equal(s2.state.tasks.synthetic.status, 'cancelled');

    s2.applyTaskAction({ taskId: 'synthetic', kind: 'dispatch', text: 'epoch2' });
    const active2 = s2.activeTask();
    assert.deepEqual([active2.assignmentRev, active2.epoch, active2.hop, active2.status], [3, 2, 1, 'running']);

    const afterRedispatchAck = s2.finalizeReport('synthetic', {
      fence: oldEpoch1.fence,
      ok: true,
      status: 'done',
      reportId: 'late-after-redispatch',
    });
    assert.equal(afterRedispatchAck.accepted, false);
    assert.equal(afterRedispatchAck.rejected, true);
    assert.equal(afterRedispatchAck.code, 'STALE_ASSIGNMENT_REV');
    assert.equal(s2.activeTask().epoch, 2);
    assert.equal(s2.activeTask().status, 'running');

    // Fresh fenced report in epoch 2 commits cleanly
    const fresh = s2.prepareReport({
      taskId: 'synthetic',
      assignmentRev: 3,
      epoch: 2,
      hop: 1,
      reportSeq: 1,
      status: 'done',
      summary: 'epoch2 completed',
    });
    const committed = s2.finalizeReport('synthetic', {
      fence: fresh.fence,
      ok: true,
      status: 'done',
      reportId: 'ok-e2',
      signature: fresh.signature,
    });
    assert.equal(committed.accepted, true);
    assert.equal(s2.activeTask(), null);
    assert.equal(s2.state.tasks.synthetic.status, 'done');
    assert.equal(s2.state.tasks.synthetic.lastReportSeq, 1);
  });

  it('rejects in-flight peer_report & needs_continue callback ACKs if superseded by steer or redispatch', async () => {
    const dir = makeTempDir();
    const token = 'race-inbound-token';
    let releaseFirstCallback;
    let cbCount = 0;
    const receiver = await startMockMainBrain({
      gateCallback: async () => {
        cbCount += 1;
        if (cbCount === 1) {
          await new Promise((resolveGate) => {
            releaseFirstCallback = resolveGate;
          });
        }
      },
    });
    const host = createHost();
    const world = worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token,
        callbackUrl: receiver.url,
        callbackToken: 'race-cb-token',
        idleStallNotifyMs: 30,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    await world.start(host);
    cleanups.push(() => world.stop());

    const baseUrl = `http://127.0.0.1:${world.address().port}`;
    const postTask = (body) => fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

    assert.equal((await postTask({ taskId: 'race-task', kind: 'dispatch', text: 'hop 1 work' })).status, 200);
    const [peerReportTool] = world.tools();

    // Start peer_report(done) on hop 1 (blocks on main brain callback)
    const inflightReportPromise = peerReportTool.handler({
      taskId: 'race-task',
      assignmentRev: 1,
      epoch: 1,
      hop: 1,
      reportSeq: 1,
      status: 'done',
      summary: 'stale hop 1 done',
    });
    await sleep(20);

    // Coordinator steers to hop 2 while hop 1 callback is still in flight
    assert.equal((await postTask({ taskId: 'race-task', kind: 'steer', text: 'hop 2 new work' })).status, 200);

    // Release delayed callback response from hop 1
    releaseFirstCallback();
    const raceResult = await inflightReportPromise;
    assert.equal(raceResult.failed, true);
    const raceBody = JSON.parse(raceResult.text);
    assert.equal(raceBody.error, 'STALE_ASSIGNMENT_REV');
    assert.equal(raceBody.fenceRejected, true);

    // Hop 2 must STILL be running with its unread steer intact
    const st = await (await fetch(`${baseUrl}/status`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();
    assert.equal(st.activeTaskId, 'race-task');
    assert.equal(st.activeTask.status, 'running');
    assert.equal(st.activeTask.hop, 2);
    assert.equal(st.assignmentRev, 2);
    assert.equal(st.lastReportSeq, 0);
    assert.equal(st.unreadSteerCount, 1);
    assert.equal(st.rejectedAckCount, 1);

    // Also test internal needs_continue stale ACK rejection
    const ncRes = world.store.recordNeedsContinueNotifyResult('race-task', {
      fence: { taskId: 'race-task', assignmentRev: 1, epoch: 1, hop: 1, reportSeq: 1 },
      ok: true,
      reportId: 'late-nc',
    });
    assert.equal(ncRes.rejected, true);
    assert.equal(ncRes.code, 'STALE_ASSIGNMENT_REV');
    assert.equal(world.store.activeTask().needsContinueNotifiedAt, null);
  });

  it('enforces POST /report strict 4-tuple fence, idempotent replay, payload conflict, and out-of-order rejection', async () => {
    const dir = makeTempDir();
    const token = 'report-fence-token';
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
        callbackToken: 'report-cb-token',
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    await world.start(host);
    cleanups.push(() => world.stop());

    const baseUrl = `http://127.0.0.1:${world.address().port}`;
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const postReport = (body) => fetch(`${baseUrl}/report`, { method: 'POST', headers, body: JSON.stringify(body) });

    assert.equal((await fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'http-rep-1', kind: 'dispatch', text: 'Step 1' }),
    })).status, 200);

    // 1. Missing fence fields on POST /report -> 400 FENCE_REQUIRED
    const missingFence = await postReport({ taskId: 'http-rep-1', status: 'progress', summary: 'no fence' });
    assert.equal(missingFence.status, 400);
    const missingJson = await missingFence.json();
    assert.equal(missingJson.error, 'FENCE_REQUIRED');
    assert.deepEqual(missingJson.missing, ['assignmentRev', 'epoch', 'hop', 'reportSeq']);

    // 2. Out-of-order future reportSeq (3 when next is 1) -> 409 OUT_OF_ORDER_REPORT_SEQ
    const ooo = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 1,
      epoch: 1,
      hop: 1,
      reportSeq: 3,
      status: 'progress',
      summary: 'skipped seq',
    });
    assert.equal(ooo.status, 409);
    assert.equal((await ooo.json()).error, 'OUT_OF_ORDER_REPORT_SEQ');

    // 3. Stale hop / assignmentRev / epoch rejections
    const staleRev = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 2,
      epoch: 1,
      hop: 1,
      reportSeq: 1,
      status: 'progress',
      summary: 'wrong rev',
    });
    assert.equal(staleRev.status, 409);
    assert.equal((await staleRev.json()).error, 'STALE_ASSIGNMENT_REV');

    const staleEpoch = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 1,
      epoch: 0,
      hop: 1,
      reportSeq: 1,
      status: 'progress',
      summary: 'wrong epoch',
    });
    assert.equal(staleEpoch.status, 409);
    assert.equal((await staleEpoch.json()).error, 'STALE_EPOCH');

    const staleHop = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 1,
      epoch: 1,
      hop: 2,
      reportSeq: 1,
      status: 'progress',
      summary: 'wrong hop',
    });
    assert.equal(staleHop.status, 409);
    assert.equal((await staleHop.json()).error, 'STALE_HOP');

    // 4. Valid progress commit with seq=1
    const ok1 = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 1,
      epoch: 1,
      hop: 1,
      reportSeq: 1,
      status: 'progress',
      summary: 'milestone 1 complete',
      artifacts: ['a.txt'],
    });
    assert.equal(ok1.status, 200);
    const ok1Json = await ok1.json();
    assert.equal(ok1Json.ok, true);
    assert.equal(ok1Json.idempotent, false);
    assert.equal(ok1Json.reportSeq, 1);
    assert.equal(receiver.messages.length, 1);

    // 5. Idempotent replay of exact (1, 1, 1, 1) with identical payload -> 200 idempotent, NO duplicate callback
    const replay1 = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 1,
      epoch: 1,
      hop: 1,
      reportSeq: 1,
      status: 'progress',
      summary: 'milestone 1 complete',
      artifacts: ['a.txt'],
    });
    assert.equal(replay1.status, 200);
    const replay1Json = await replay1.json();
    assert.equal(replay1Json.ok, true);
    assert.equal(replay1Json.idempotent, true);
    assert.equal(replay1Json.id, ok1Json.id);
    assert.equal(receiver.messages.length, 1);

    // 6. Same (1, 1, 1, 1) with altered payload -> 409 REPORT_SEQ_CONFLICT
    const conflict1 = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 1,
      epoch: 1,
      hop: 1,
      reportSeq: 1,
      status: 'progress',
      summary: 'TAMPERED summary',
      artifacts: ['a.txt'],
    });
    assert.equal(conflict1.status, 409);
    assert.equal((await conflict1.json()).error, 'REPORT_SEQ_CONFLICT');

    // 7. Advance to hop 2 (steer -> assignmentRev=2) and reject reused reportSeq=1 as DUPLICATE_REPORT_SEQ
    assert.equal((await fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'http-rep-1', kind: 'steer', text: 'Step 2' }),
    })).status, 200);

    const dupSeqOnHop2 = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 2,
      epoch: 1,
      hop: 2,
      reportSeq: 1,
      status: 'progress',
      summary: 'reused seq 1 on hop 2',
    });
    assert.equal(dupSeqOnHop2.status, 409);
    assert.equal((await dupSeqOnHop2.json()).error, 'DUPLICATE_REPORT_SEQ');

    // Commit reportSeq=2 on hop 2, advance to hop 3, and reject regressed reportSeq=1 as STALE_REPORT_SEQ
    const okHop2Prog = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 2,
      epoch: 1,
      hop: 2,
      reportSeq: 2,
      status: 'progress',
      summary: 'milestone 2 on hop 2',
    });
    assert.equal(okHop2Prog.status, 200);

    assert.equal((await fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'http-rep-1', kind: 'steer', text: 'Step 3' }),
    })).status, 200);

    const regressedSeq = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 3,
      epoch: 1,
      hop: 3,
      reportSeq: 1,
      status: 'done',
      summary: 'regressed seq 1 on hop 3',
    });
    assert.equal(regressedSeq.status, 409);
    assert.equal((await regressedSeq.json()).error, 'STALE_REPORT_SEQ');

    // 8. Finalize with reportSeq=3 on hop 3 -> done; replay (3, 1, 3, 3) stays idempotent even in terminal done state
    const ok2 = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 3,
      epoch: 1,
      hop: 3,
      reportSeq: 3,
      status: 'done',
      summary: 'all done',
    });
    assert.equal(ok2.status, 200);
    assert.equal(receiver.messages.length, 3);

    const replayDone = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 3,
      epoch: 1,
      hop: 3,
      reportSeq: 3,
      status: 'done',
      summary: 'all done',
    });
    assert.equal(replayDone.status, 200);
    assert.equal((await replayDone.json()).idempotent, true);
    assert.equal(receiver.messages.length, 3);

    const conflictDone = await postReport({
      taskId: 'http-rep-1',
      assignmentRev: 3,
      epoch: 1,
      hop: 3,
      reportSeq: 3,
      status: 'failed',
      summary: 'all done',
    });
    assert.equal(conflictDone.status, 409);
    assert.equal((await conflictDone.json()).error, 'REPORT_SEQ_CONFLICT');

    // 9. Also verify strictFence=true on peer_report rejects missing fence fields while compat mode allows them
    const strictDir = makeTempDir();
    const strictWorld = worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token,
        callbackUrl: receiver.url,
        callbackToken: 'report-cb-token',
        strictFence: true,
      },
      dataDir: strictDir,
      botDir: strictDir,
      secret: () => '',
    });
    await strictWorld.start(createHost());
    cleanups.push(() => strictWorld.stop());
    const strictUrl = `http://127.0.0.1:${strictWorld.address().port}`;
    await fetch(`${strictUrl}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'strict-1', kind: 'dispatch', text: 'strict check' }),
    });
    const [strictTool] = strictWorld.tools();
    const missingToolFence = await strictTool.handler({ taskId: 'strict-1', status: 'done', summary: 'no fence' });
    assert.equal(missingToolFence.failed, true);
    assert.equal(JSON.parse(missingToolFence.text).error, 'FENCE_REQUIRED');

    const okStrictTool = JSON.parse(await strictTool.handler({
      taskId: 'strict-1',
      assignmentRev: 1,
      epoch: 1,
      hop: 1,
      reportSeq: 1,
      status: 'done',
      summary: 'fenced tool report',
    }));
    assert.equal(okStrictTool.ok, true);
    assert.equal(okStrictTool.assignmentRev, 1);
    assert.equal(okStrictTool.reportSeq, 1);
  });

  it('persists assignmentRev & lastReportSeq across restart, maintains fence, and migrates v0.2.3 state cleanly', async () => {
    const dir = makeTempDir();
    const stateFile = join(dir, 'peer-stream-state.json');
    const token = 'persist-fence-token';
    const receiver = await startMockMainBrain();

    const makeWorld = () => worldDef.create({
      cfg: {
        ...worldDef.defaults(),
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        token,
        callbackUrl: receiver.url,
        callbackToken: 'persist-cb-token',
        stateFile,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });

    const w1 = makeWorld();
    await w1.start(createHost());
    const url1 = `http://127.0.0.1:${w1.address().port}`;
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };

    await fetch(`${url1}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'restart-fence-1', kind: 'dispatch', text: 'step 1' }),
    });
    await fetch(`${url1}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'restart-fence-1', kind: 'steer', text: 'step 2' }),
    });
    const rep1 = await fetch(`${url1}/v1/report`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        taskId: 'restart-fence-1',
        assignmentRev: 2,
        epoch: 1,
        hop: 2,
        reportSeq: 1,
        status: 'progress',
        summary: 'checkpoint before restart',
      }),
    });
    assert.equal(rep1.status, 200);
    await w1.stop();

    // Restart with fresh world instance reading persisted stateFile
    const w2 = makeWorld();
    await w2.start(createHost());
    cleanups.push(() => w2.stop());
    const url2 = `http://127.0.0.1:${w2.address().port}`;

    const status2 = await (await fetch(`${url2}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    })).json();
    assert.equal(status2.assignmentRev, 2);
    assert.equal(status2.lastReportSeq, 1);
    assert.equal(status2.nextReportSeq, 2);

    const compactLine = formatCompactStatus(status2);
    assert.ok(compactLine.includes('assignmentRev=2'));
    assert.ok(compactLine.includes('lastReportSeq=1'));

    // Stale rev=1 from before restart MUST still be rejected after restart
    const staleAfterRestart = await fetch(`${url2}/v1/report`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        taskId: 'restart-fence-1',
        assignmentRev: 1,
        epoch: 1,
        hop: 1,
        reportSeq: 1,
        status: 'done',
        summary: 'stale rev=1 after restart',
      }),
    });
    assert.equal(staleAfterRestart.status, 409);
    assert.equal((await staleAfterRestart.json()).error, 'STALE_ASSIGNMENT_REV');

    // Replay of (2, 1, 2, 1) after restart stays idempotent; conflict still rejected
    const replayAfterRestart = await fetch(`${url2}/v1/report`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        taskId: 'restart-fence-1',
        assignmentRev: 2,
        epoch: 1,
        hop: 2,
        reportSeq: 1,
        status: 'progress',
        summary: 'checkpoint before restart',
      }),
    });
    assert.equal(replayAfterRestart.status, 200);
    assert.equal((await replayAfterRestart.json()).idempotent, true);

    const conflictAfterRestart = await fetch(`${url2}/v1/report`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        taskId: 'restart-fence-1',
        assignmentRev: 2,
        epoch: 1,
        hop: 2,
        reportSeq: 1,
        status: 'progress',
        summary: 'altered after restart',
      }),
    });
    assert.equal(conflictAfterRestart.status, 409);
    assert.equal((await conflictAfterRestart.json()).error, 'REPORT_SEQ_CONFLICT');

    // Legacy v0.2.3 state file migration (lacks assignmentRev / lastReportSeq / committedReports)
    const legacyFile = join(dir, 'legacy-v023-state.json');
    writeFileSync(legacyFile, JSON.stringify({
      version: 2,
      epoch: 4,
      activeTaskId: 'legacy-1',
      lastTaskId: 'legacy-1',
      totalHops: 2,
      lastReportAt: '2026-12-10T10:00:00.000Z',
      recentTasks: [],
      tasks: {
        'legacy-1': {
          taskId: 'legacy-1',
          epoch: 4,
          status: 'running',
          hop: 2,
          maxHops: 10,
          reportSeq: 1,
          lastReportStatus: 'progress',
          lastReportError: null,
          pendingSteers: [{ id: 's1', seq: 1, hop: 2, epoch: 4, text: 'old steer', delivered: false }],
        },
      },
    }), 'utf8');
    const migratedStore = new PeerTaskStore(legacyFile);
    const snap = migratedStore.statusSnapshot();
    assert.equal(snap.epoch, 4);
    assert.equal(snap.assignmentRev, 4);
    assert.equal(snap.lastReportSeq, 1);
    assert.equal(snap.nextReportSeq, 2);
  });
});

describe('v0.2.4 static ENV_PROMPT (KV prefix preservation) & tail gauge', () => {
  it('keeps ENV_PROMPT.md free of volatile vars and renders byte-identical system[0] across idle -> dispatch -> hop2 -> steer -> done -> new dispatch', async () => {
    const pkgRoot = new URL('..', import.meta.url);
    const envPromptMd = readFileSync(new URL('./ENV_PROMPT.md', pkgRoot), 'utf8');
    const describeJson = JSON.parse(readFileSync(new URL('./describe.json', pkgRoot), 'utf8'));

    for (const forbidden of ['peer.activeTask', 'peer.hopInfo', 'peer.epoch', 'peer.unreadSteers']) {
      assert.equal(envPromptMd.includes(forbidden), false, `ENV_PROMPT.md must not include ${forbidden}`);
      assert.equal(describeJson.prompts[0].content.includes(forbidden), false, `describe.json envPrompt must not include ${forbidden}`);
    }
    assert.ok(envPromptMd.includes('{{peer.endpoint}}'));

    const dir = makeTempDir();
    const token = 'static-prefix-token';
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
        callbackToken: 'static-cb-token',
        idleStallNotifyMs: 0,
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    await world.start(host);
    cleanups.push(() => world.stop());

    const baseUrl = `http://127.0.0.1:${world.address().port}`;
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const captureSystem0 = async () => {
      const vars = await world.envPromptVars();
      assert.deepEqual(Object.keys(vars), ['peer.endpoint']);
      const rendered = renderTemplateLikeCortico(envPromptMd, vars);
      assert.equal(rendered, renderStaticPeerEnvPrompt({ endpoint: vars['peer.endpoint'] }));
      return { rendered, hash: sha256(rendered) };
    };

    const stages = [];
    // 1. idle
    stages.push(await captureSystem0());

    // 2. dispatch task-A
    assert.equal((await fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'task-A', kind: 'dispatch', maxHops: 8, text: 'Run phase 1' }),
    })).status, 200);
    stages.push(await captureSystem0());

    // 3. hop 2 via steer
    assert.equal((await fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'task-A', kind: 'steer', text: 'Focus on step 2' }),
    })).status, 200);
    stages.push(await captureSystem0());

    // 4. another steer + auto_nudge on normal onTurnEnded
    world.onRunPhase({ state: 'model', round: 4, running: [], enteredAt: new Date().toISOString() });
    world.onTurnEnded({ kind: 'normal' });
    stages.push(await captureSystem0());

    // 5. done
    const [tool] = world.tools();
    const doneRes = JSON.parse(await tool.handler({
      taskId: 'task-A',
      assignmentRev: 2,
      epoch: 1,
      hop: 2,
      reportSeq: 1,
      status: 'done',
      summary: 'task-A finished',
    }));
    assert.equal(doneRes.ok, true);
    stages.push(await captureSystem0());

    // 6. new dispatch task-B
    assert.equal((await fetch(`${baseUrl}/v1/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ taskId: 'task-B', kind: 'dispatch', maxHops: 5, text: 'Start task-B' }),
    })).status, 200);
    stages.push(await captureSystem0());

    // system[0] MUST be 100% byte-identical across all 6 stages
    const uniqueHashes = new Set(stages.map((s) => s.hash));
    assert.equal(uniqueHashes.size, 1);
    assert.equal(stages[0].rendered.includes(`http://127.0.0.1:${world.address().port}`), true);

    // Every wake event (dispatch, steer, auto_nudge, new dispatch) carries assignmentRev/epoch/hop + tail <!-- gauge: ... -->
    assert.equal(host.wakes.length, 4);
    assert.match(host.wakes[0].event.text, /\n<!-- gauge: peer=task-A\(rev=1,hop=1\/8,epoch=1,steers=0\) bgJobs=0 -->$/);
    assert.match(host.wakes[1].event.text, /\n<!-- gauge: peer=task-A\(rev=2,hop=2\/8,epoch=1,steers=1\) bgJobs=0 -->$/);
    assert.equal(host.wakes[2].event.meta.kind, 'auto_nudge');
    assert.match(host.wakes[2].event.text, /\n<!-- gauge: peer=task-A\(rev=2,hop=2\/8,epoch=1,steers=1\) bgJobs=0 -->$/);
    assert.match(host.wakes[3].event.text, /\n<!-- gauge: peer=task-B\(rev=3,hop=1\/5,epoch=2,steers=0\) bgJobs=0 -->$/);

    // Check wake text & meta fence transparency
    assert.ok(host.wakes[0].event.text.includes('assignmentRev: 1'));
    assert.ok(host.wakes[0].event.text.includes('nextReportSeq: 1'));
    assert.equal(host.wakes[0].event.meta.assignmentRev, 1);
    assert.equal(host.wakes[1].event.meta.assignmentRev, 2);

    // Verify exported pure renderPeerGauge
    assert.equal(
      renderPeerGauge({ epoch: 0, unreadSteerCount: 0, activeTask: null }, { ctxRatio: 0.25, round: 1, maxRounds: 24 }),
      '<!-- gauge: ctx=25% round=1/24 peer=idle(epoch=0,steers=0) bgJobs=0 -->',
    );
    assert.equal(
      renderPeerGauge(
        { activeTask: { taskId: 'sample', assignmentRev: 5, hop: 2, maxHops: 10, epoch: 3 }, unreadSteerCount: 1 },
        { bgJobs: [{ id: 'j1' }] },
      ),
      '<!-- gauge: peer=sample(rev=5,hop=2/10,epoch=3,steers=1) bgJobs=1(j1) -->',
    );
  });

  it('stays 100% compatible with toolkit/kit/scripts/dispatch status/send/steer/cancel and peer-cli report', async () => {
    assert.equal(existsSync(DISPATCH_SCRIPT), true, 'dispatch script must exist for compatibility verification');
    const dir = makeTempDir();
    const token = 'dispatch-compat-token';
    const tokenFile = makeTokenFile(dir, 'worker.token', token);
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
        callbackToken: 'dispatch-cb-token',
      },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    await world.start(host);
    cleanups.push(() => world.stop());

    const baseUrl = `http://127.0.0.1:${world.address().port}`;
    const windows = process.platform === 'win32';
    const peerCliWrapper = join(dir, windows ? 'peer-cli.cmd' : 'peer-cli');
    if (windows) {
      writeFileSync(peerCliWrapper, `@echo off\r\n"${process.execPath}" "${CLI_PATH}" %*\r\n`);
    } else {
      writeFileSync(peerCliWrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_PATH)} "$@"\n`, { mode: 0o755 });
    }
    const python = [['python3'], ['python'], ['py', '-3']].find(([bin, ...args]) =>
      spawnSync(bin, [...args, '-c', 'import sys; assert sys.version_info >= (3, 10)'], { windowsHide: true }).status === 0);
    assert.ok(python, 'dispatch integration requires Python 3.10+');
    const dispatch = args => runSubprocess(python[0], [...python.slice(1), DISPATCH_SCRIPT, ...args], { PYTHONUTF8: '1' });

    const targetsFile = join(dir, 'dispatch-targets.json');
    const episodesFile = join(dir, 'episodes.jsonl');
    writeFileSync(targetsFile, JSON.stringify({
      schemaVersion: 1,
      peerCli: peerCliWrapper,
      runsRoot: dir,
      targets: {
        workerA: {
          type: 'peer',
          url: baseUrl,
          tokenFile,
          service: 'test-worker.service',
        },
      },
    }), 'utf8');

    // 1. dispatch status workerA --json (idle)
    const stIdle = await dispatch([
      'status', 'workerA', '--targets-file', targetsFile, '--json',
    ]);
    assert.equal(stIdle.status, 0, stIdle.stderr);
    const stIdleObj = JSON.parse(stIdle.stdout);
    assert.equal(stIdleObj.ok, true);
    assert.equal(stIdleObj.targets.workerA.idle, true);
    assert.ok(stIdleObj.targets.workerA.raw.includes('assignmentRev=0'));
    assert.ok(stIdleObj.targets.workerA.raw.includes('lastReportSeq=0'));

    // 2. dispatch send --to workerA
    const sendRes = await dispatch([
      'send', '--to', 'workerA',
      '--task', 'sample-smoke',
      '--goal', 'Verify dispatch CLI compat',
      '--text', 'Execute smoke test',
      '--targets-file', targetsFile,
      '--episodes-file', episodesFile,
      '--json',
    ]);
    assert.equal(sendRes.status, 0, sendRes.stderr);
    const sendObj = JSON.parse(sendRes.stdout);
    assert.equal(sendObj.ok, true);
    assert.equal(sendObj.event.epoch, 1);
    assert.equal(sendObj.postStatus.idle, false);
    assert.equal(sendObj.postStatus.taskId, 'sample-smoke');
    assert.ok(sendObj.postStatus.raw.includes('assignmentRev=1'));

    // 3. dispatch steer --to workerA
    const steerRes = await dispatch([
      'steer', '--to', 'workerA',
      '--task', 'sample-smoke',
      '--text', 'Proceed to hop 2',
      '--targets-file', targetsFile,
      '--episodes-file', episodesFile,
      '--json',
    ]);
    assert.equal(steerRes.status, 0, steerRes.stderr);
    const steerObj = JSON.parse(steerRes.stdout);
    assert.equal(steerObj.ok, true);
    if (steerObj.hopInfo !== undefined) {
      assert.deepEqual(steerObj.hopInfo, { hop: 1, maxHops: 10, remaining: 9 });
    }

    // 4. peer-cli report --compact using current fence
    const repCliRes = await runSubprocess(process.execPath, [
      CLI_PATH, 'report',
      '--url', baseUrl,
      '--token-file', tokenFile,
      '--task-id', 'sample-smoke',
      '--status', 'progress',
      '--assignment-rev', '2',
      '--epoch', '1',
      '--hop', '2',
      '--report-seq', '1',
      '--summary', 'CLI fenced progress report',
      '--compact',
    ]);
    assert.equal(repCliRes.status, 0, repCliRes.stderr);
    assert.ok(repCliRes.stdout.includes('ok=true'));
    assert.ok(repCliRes.stdout.includes('assignmentRev=2'));
    assert.ok(repCliRes.stdout.includes('reportSeq=1'));

    // 5. dispatch cancel --to workerA
    const cancelRes = await dispatch([
      'cancel', '--to', 'workerA',
      '--task', 'sample-smoke',
      '--text', 'Smoke finished',
      '--targets-file', targetsFile,
      '--episodes-file', episodesFile,
      '--json',
    ]);
    assert.equal(cancelRes.status, 0, cancelRes.stderr);
    const cancelObj = JSON.parse(cancelRes.stdout);
    assert.equal(cancelObj.ok, true);

    const stFinal = await dispatch([
      'status', 'workerA', '--targets-file', targetsFile, '--json',
    ]);
    assert.equal(stFinal.status, 0, stFinal.stderr);
    const stFinalObj = JSON.parse(stFinal.stdout);
    assert.equal(stFinalObj.targets.workerA.idle, true);
    assert.ok(stFinalObj.targets.workerA.raw.includes('assignmentRev=3'));
    assert.ok(stFinalObj.targets.workerA.raw.includes('lastReportSeq=1'));
  });
});
