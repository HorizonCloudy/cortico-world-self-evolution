import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../src/peer-cli.mjs';

const tempDirs = [];
const servers = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'peer-cli-v021-'));
  tempDirs.push(dir);
  return dir;
}

function makeTokenFile(dir, name, token) {
  const p = join(dir, name);
  writeFileSync(p, `${token}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(p, 0o600);
  return p;
}

function createBufferStream() {
  let buf = '';
  return {
    write(chunk) { buf += String(chunk); },
    text() { return buf; },
  };
}

async function startStubWorker({ token, initialState }) {
  const state = {
    epoch: 0,
    activeTaskId: null,
    activeTask: null,
    runPhase: { state: 'idle' },
    unreadSteerCount: 0,
    idleWhileRunningMs: 0,
    needsContinue: false,
    tasks: {},
    lastRequests: [],
    ...initialState,
  };

  const server = createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'UNAUTHORIZED' }));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw ? JSON.parse(raw) : undefined;
      state.lastRequests.push({ method: req.method, url: req.url, body });

      if (req.method === 'GET' && req.url === '/v1/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          epoch: state.epoch,
          activeTaskId: state.activeTaskId,
          activeTask: state.activeTask,
          runPhase: state.runPhase,
          unreadSteerCount: state.unreadSteerCount,
          idleWhileRunningMs: state.idleWhileRunningMs,
          needsContinue: state.needsContinue,
          tasks: state.tasks,
        }));
        return;
      }

      if (req.method === 'POST' && req.url === '/v1/tasks') {
        if (body.expectedEpoch !== undefined && body.expectedEpoch !== state.epoch) {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'STALE_EPOCH', expected: state.epoch, got: body.expectedEpoch }));
          return;
        }
        if (body.kind === 'dispatch') {
          state.epoch += 1;
          const task = {
            taskId: body.taskId,
            status: 'running',
            epoch: state.epoch,
            hop: body.hop ?? 1,
            maxHops: body.maxHops ?? 10,
            lastText: body.text,
            goal: body.goal,
            acceptance: body.acceptance ?? [],
            history: [{ kind: 'dispatch', text: body.text, padding: 'x'.repeat(600) }],
          };
          state.activeTaskId = task.taskId;
          state.activeTask = task;
          state.runPhase = { state: 'running' };
          state.tasks[task.taskId] = task;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, trigger: 'flush', alreadyTerminal: false, task }));
          return;
        }
        if (body.kind === 'steer') {
          const task = state.activeTask;
          if (!task || task.taskId !== body.taskId) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'TASK_NOT_FOUND' }));
            return;
          }
          task.lastText = body.text;
          task.history.push({ kind: 'steer', text: body.text, padding: 'y'.repeat(600) });
          state.unreadSteerCount += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, trigger: 'interrupt', alreadyTerminal: false, task }));
          return;
        }
      }

      if (req.method === 'POST' && req.url === '/v1/cancel') {
        if (body.expectedEpoch !== undefined && body.expectedEpoch !== state.epoch) {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'STALE_EPOCH', expected: state.epoch, got: body.expectedEpoch }));
          return;
        }
        const task = state.activeTask;
        if (!task) {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'NO_ACTIVE_TASK' }));
          return;
        }
        task.status = 'cancelled';
        state.activeTaskId = null;
        state.activeTask = null;
        state.runPhase = { state: 'idle' };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, trigger: 'interrupt', alreadyTerminal: false, task }));
        return;
      }

      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, state, server };
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop();
    await new Promise((resolve) => s.close(resolve));
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('peer-cli v0.2.1 ergonomics', () => {
  it('resolves --worker aliases (case-insensitive), allows explicit overrides, and rejects non-loopback URLs', async () => {
    const dir = makeTempDir();
    const token1 = 'test-token-worker-a-001';
    const token2 = 'test-token-worker-b-002';
    const tokFile1 = makeTokenFile(dir, 'worker-a.token', token1);
    const tokFile2 = makeTokenFile(dir, 'worker-b.token', token2);
    const w1 = await startStubWorker({ token: token1, initialState: { epoch: 5 } });
    const w2 = await startStubWorker({ token: token2, initialState: { epoch: 9 } });

    const workersFile = join(dir, 'workers.json');
    writeFileSync(workersFile, JSON.stringify({
      workers: {
        '7811': { url: w1.url, tokenFile: tokFile1, aliases: ['worker', 'worker-a'] },
        '7812': { url: w2.url, tokenFile: tokFile2, aliases: ['worker-b'] },
        'bad': { url: 'http://203.0.113.50:7811', tokenFile: tokFile1, aliases: ['remote'] },
      },
    }));

    // 1. Alias lookup (case-insensitive)
    const out1 = createBufferStream();
    const err1 = createBufferStream();
    const code1 = await runCli(['status', '--worker', 'WORKER-A', '--workers-file', workersFile, '--compact'], { env: {}, stdout: out1, stderr: err1 });
    assert.equal(code1, 0, err1.text());
    assert.match(out1.text().trim(), /^task=idle status=idle phase=idle hop=- epoch=5 /);

    // 2. Alias lookup for worker-b
    const out2 = createBufferStream();
    const err2 = createBufferStream();
    const code2 = await runCli(['status', '--worker', 'worker-b', '--workers-file', workersFile, '--compact'], { env: {}, stdout: out2, stderr: err2 });
    assert.equal(code2, 0, err2.text());
    assert.match(out2.text().trim(), /epoch=9/);

    // 3. Explicit --url and --token-file override registry entry
    const out3 = createBufferStream();
    const err3 = createBufferStream();
    const code3 = await runCli(['status', '--worker', 'worker-a', '--workers-file', workersFile, '--url', w2.url, '--token-file', tokFile2, '--compact'], { env: {}, stdout: out3, stderr: err3 });
    assert.equal(code3, 0, err3.text());
    assert.match(out3.text().trim(), /epoch=9/);

    // 4. Rejects non-loopback URL in workers.json
    const out4 = createBufferStream();
    const err4 = createBufferStream();
    const code4 = await runCli(['status', '--worker', 'remote', '--workers-file', workersFile], { env: {}, stdout: out4, stderr: err4 });
    assert.equal(code4, 1);
    const errObj = JSON.parse(err4.text());
    assert.equal(errObj.error, 'NON_LOOPBACK_URL_FORBIDDEN');
  });

  it('supports status --all and peers subcommand with graceful offline degradation', async () => {
    const dir = makeTempDir();
    const token1 = 'test-token-online-001';
    const tokFile1 = makeTokenFile(dir, 'online.token', token1);
    const w1 = await startStubWorker({ token: token1, initialState: { epoch: 7 } });

    // Find an unused port for offline worker
    const tmpSrv = createServer();  
    await new Promise((r) => tmpSrv.listen(0, '127.0.0.1', r));
    const deadPort = tmpSrv.address().port;
    await new Promise((r) => tmpSrv.close(r));

    const workersFile = join(dir, 'workers.json');
    writeFileSync(workersFile, JSON.stringify({
      workers: {
        '7811': { url: w1.url, tokenFile: tokFile1, aliases: ['worker-a'] },
        '7812': { url: `http://127.0.0.1:${deadPort}`, tokenFile: tokFile1, aliases: ['worker-b'] },
      },
    }));

    for (const argv of [
      ['status', '--all', '--workers-file', workersFile],
      ['peers', '--workers-file', workersFile],
    ]) {
      const out = createBufferStream();
      const err = createBufferStream();
      const code = await runCli(argv, { env: {}, stdout: out, stderr: err });
      assert.equal(code, 0, err.text());
      const lines = out.text().trim().split('\n');
      assert.equal(lines.length, 2);
      assert.match(lines[0], /^\[7811\] task=idle status=idle phase=idle hop=- epoch=7 /);
      assert.match(lines[1], /^\[7812\] offline error=/);
      assert.ok(!out.text().includes(token1), 'must not leak token');
    }
  });

  it('supports --compact on dispatch/steer/cancel (<240 chars) while preserving default full JSON', async () => {
    const dir = makeTempDir();
    const token = 'test-token-compact-001';
    const tokFile = makeTokenFile(dir, 'tok.token', token);
    const w = await startStubWorker({ token, initialState: { epoch: 2 } });

    // Compact dispatch
    const outD = createBufferStream();
    const errD = createBufferStream();
    const codeD = await runCli([
      'dispatch', '--url', w.url, '--token-file', tokFile,
      '--task-id', 'task-compact-1', '--text', 'Do something long ' + 'A'.repeat(400),
      '--compact',
    ], { env: {}, stdout: outD, stderr: errD });
    assert.equal(codeD, 0, errD.text());
    const lineD = outD.text().trim();
    assert.equal(lineD.includes('\n'), false);
    assert.ok(lineD.length < 240, `compact dispatch too long: ${lineD.length}`);
    assert.equal(lineD, 'ok=true task=task-compact-1 status=running epoch=3 hop=1/10 trigger=flush alreadyTerminal=false');

    // Compact steer
    const outS = createBufferStream();
    const errS = createBufferStream();
    const codeS = await runCli([
      'steer', '--url', w.url, '--token-file', tokFile,
      '--task-id', 'task-compact-1', '--text', 'Adjust direction',
      '--compact',
    ], { env: {}, stdout: outS, stderr: errS });
    assert.equal(codeS, 0, errS.text());
    const lineS = outS.text().trim();
    assert.ok(lineS.length < 240);
    assert.equal(lineS, 'ok=true task=task-compact-1 status=running epoch=3 hop=1/10 trigger=interrupt alreadyTerminal=false');

    // Compact cancel
    const outC = createBufferStream();
    const errC = createBufferStream();
    const codeC = await runCli([
      'cancel', '--url', w.url, '--token-file', tokFile,
      '--task-id', 'task-compact-1', '--compact',
    ], { env: {}, stdout: outC, stderr: errC });
    assert.equal(codeC, 0, errC.text());
    const lineC = outC.text().trim();
    assert.ok(lineC.length < 240);
    assert.equal(lineC, 'ok=true task=task-compact-1 status=cancelled epoch=3 hop=1/10 trigger=interrupt alreadyTerminal=false');

    // Default (non-compact) dispatch still returns full JSON
    const outFull = createBufferStream();
    const errFull = createBufferStream();
    const codeFull = await runCli([
      'dispatch', '--url', w.url, '--token-file', tokFile,
      '--task-id', 'task-full-1', '--text', 'Full json check',
    ], { env: {}, stdout: outFull, stderr: errFull });
    assert.equal(codeFull, 0, errFull.text());
    const parsed = JSON.parse(outFull.text());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.task.taskId, 'task-full-1');
    assert.ok(Array.isArray(parsed.task.history));
  });

  it('handles --expected-epoch auto safely for dispatch, steer, and cancel', async () => {
    const dir = makeTempDir();
    const token = 'test-token-auto-epoch-001';
    const tokFile = makeTokenFile(dir, 'tok.token', token);
    const w = await startStubWorker({ token, initialState: { epoch: 10 } });

    // 1. Dispatch succeeds when idle and sends expectedEpoch=10
    const out1 = createBufferStream();
    const err1 = createBufferStream();
    const code1 = await runCli([
      'dispatch', '--url', w.url, '--token-file', tokFile,
      '--task-id', 'task-auto-1', '--text', 'Run auto',
      '--expected-epoch', 'auto', '--compact',
    ], { env: {}, stdout: out1, stderr: err1 });
    assert.equal(code1, 0, err1.text());
    assert.match(out1.text().trim(), /epoch=11/);
    const dispatchReq = w.state.lastRequests.find((r) => r.url === '/v1/tasks' && r.body.kind === 'dispatch');
    assert.equal(dispatchReq.body.expectedEpoch, 10);

    // 2. Dispatch rejects with WORKER_BUSY when running
    const out2 = createBufferStream();
    const err2 = createBufferStream();
    const code2 = await runCli([
      'dispatch', '--url', w.url, '--token-file', tokFile,
      '--task-id', 'task-auto-2', '--text', 'Should not preempt',
      '--expected-epoch', 'auto',
    ], { env: {}, stdout: out2, stderr: err2 });
    assert.equal(code2, 1);
    assert.equal(JSON.parse(err2.text()).error, 'WORKER_BUSY');

    // 3. Steer rejects with TASK_MISMATCH when taskId does not match active task
    const out3 = createBufferStream();
    const err3 = createBufferStream();
    const code3 = await runCli([
      'steer', '--url', w.url, '--token-file', tokFile,
      '--task-id', 'wrong-task', '--text', 'Nope',
      '--expected-epoch', 'auto',
    ], { env: {}, stdout: out3, stderr: err3 });
    assert.equal(code3, 1);
    assert.equal(JSON.parse(err3.text()).error, 'TASK_MISMATCH');

    // 4. Steer succeeds with matching taskId and auto-aligned epoch=11
    const out4 = createBufferStream();
    const err4 = createBufferStream();
    const code4 = await runCli([
      'steer', '--url', w.url, '--token-file', tokFile,
      '--task-id', 'task-auto-1', '--text', 'Keep going',
      '--expected-epoch', 'auto', '--compact',
    ], { env: {}, stdout: out4, stderr: err4 });
    assert.equal(code4, 0, err4.text());
    const steerReq = w.state.lastRequests.find((r) => r.url === '/v1/tasks' && r.body.kind === 'steer');
    assert.equal(steerReq.body.expectedEpoch, 11);

    // 5. Cancel succeeds with auto-aligned epoch=11
    const out5 = createBufferStream();
    const err5 = createBufferStream();
    const code5 = await runCli([
      'cancel', '--url', w.url, '--token-file', tokFile,
      '--task-id', 'task-auto-1', '--expected-epoch', 'auto', '--compact',
    ], { env: {}, stdout: out5, stderr: err5 });
    assert.equal(code5, 0, err5.text());

    // 6. Steer/cancel reject with NO_ACTIVE_TASK when idle
    const out6 = createBufferStream();
    const err6 = createBufferStream();
    const code6 = await runCli([
      'cancel', '--url', w.url, '--token-file', tokFile,
      '--expected-epoch', 'auto',
    ], { env: {}, stdout: out6, stderr: err6 });
    assert.equal(code6, 1);
    assert.equal(JSON.parse(err6.text()).error, 'NO_ACTIVE_TASK');
  });

  it('reads UTF-8 multiline/quoted text via --text-file and rejects mutual exclusion with --text', async () => {
    const dir = makeTempDir();
    const token = 'test-token-textfile-001';
    const tokFile = makeTokenFile(dir, 'tok.token', token);
    const w = await startStubWorker({ token, initialState: { epoch: 0 } });

    const complexText = '第一行：包含 "双引号" 和 \'单引号\'\n第二行：带 $变量 与 `反引号` 以及反斜杠 \\path\\to\\file';
    const textFile = join(dir, 'prompt.txt');
    writeFileSync(textFile, complexText, 'utf8');

    // 1. Mutual exclusion error
    const outErr = createBufferStream();
    const errErr = createBufferStream();
    const codeErr = await runCli([
      'dispatch', '--url', w.url, '--token-file', tokFile,
      '--task-id', 'task-tf-err', '--text', 'inline', '--text-file', textFile,
    ], { env: {}, stdout: outErr, stderr: errErr });
    assert.equal(codeErr, 1);
    assert.equal(JSON.parse(errErr.text()).error, 'INVALID_ARGS');

    // 2. Lossless delivery via --text-file
    const outOk = createBufferStream();
    const errOk = createBufferStream();
    const codeOk = await runCli([
      'dispatch', '--url', w.url, '--token-file', tokFile,
      '--task-id', 'task-tf-ok', '--text-file', textFile, '--compact',
    ], { env: {}, stdout: outOk, stderr: errOk });
    assert.equal(codeOk, 0, errOk.text());
    assert.equal(w.state.activeTask.lastText, complexText);
  });
});
