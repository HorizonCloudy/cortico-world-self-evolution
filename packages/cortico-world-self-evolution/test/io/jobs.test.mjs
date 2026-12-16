import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { JobManager, validateUntilRegex } from '../../src/io/jobs.mjs';
import { cleanupSystemdService, inspectSystemdService, probeSystemdService } from '../../src/io/proc.mjs';
import { node, delayed } from '../commands.mjs';

const execFileAsync = promisify(execFile);
const JOBS_MOD_URL = new URL('../../src/io/jobs.mjs', import.meta.url).href;

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wse-jobs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('runWithWait does not persist job JSON when process finishes within waitSec', async t => {
  const stateDir = makeTempDir(t);
  let events = 0;
  const jm = new JobManager({ stateDir, onEvent: () => { events++; } });
  t.after(() => jm.dispose());

  const res = await jm.runWithWait({ script: 'echo fast-ok', waitSec: 5, useScope: false });

  assert.equal(res.status, 'done');
  assert.equal(res.code, 0);
  assert.equal(res.logLimitExceeded, false);
  assert.equal(existsSync(join(stateDir, 'jobs')), false, 'jobs dir must not be created for synchronous finish');
  assert.equal(jm.list().length, 0);
  assert.equal(events, 0);
  assert.match(await readFile(res.logPath, 'utf8'), /fast-ok/);
});

test('runWithWait backgrounds and persists after waitSec, and wait supports until regex early return', async t => {
  const stateDir = makeTempDir(t);
  const finishedEvents = [];
  const jm = new JobManager({ stateDir, onEvent: rec => finishedEvents.push(rec) });
  t.after(() => jm.dispose());

  const bg = await jm.runWithWait({
    ...node('console.log("boot"); setTimeout(() => console.log("READY port=8080"), 120); setTimeout(() => console.log("finished"), 300)'),
    waitSec: 0.03,
    useScope: false,
  });

  assert.equal(bg.status, 'running');
  assert.ok(bg.id);
  assert.ok(bg.pid > 0);
  const files = await readdir(join(stateDir, 'jobs'));
  assert.ok(files.includes(`${bg.id}.json`));

  const hit = await jm.wait(bg.id, { waitSec: 5, until: 'READY port=\\d+' });
  assert.equal(hit.matched, true);
  assert.equal(hit.matchedLine, 'READY port=8080');

  const done = await jm.wait(bg.id, { waitSec: 5 });
  assert.equal(done.status, 'done');
  assert.equal(done.code, 0);
  // G4: active waiter suppresses duplicate onEvent notification
  assert.equal(finishedEvents.length, 0);

  const tailRes = await jm.tail(bg.id, 2);
  assert.match(tailRes.output, /finished/);

  // G4: unawaited background completion DOES emit onEvent with full record metadata
  const bg2 = await jm.runWithWait({
    ...delayed(80, 'bg2-done', 2),
    waitSec: 0,
    useScope: false,
  });
  for (let i = 0; i < 40 && finishedEvents.length === 0; i++) await sleep(20);
  assert.equal(finishedEvents.length, 1);
  assert.equal(finishedEvents[0].id, bg2.id);
  assert.equal(finishedEvents[0].code, 2);
  assert.ok(finishedEvents[0].logPath);
});

test('validateUntilRegex rejects empty, >256, invalid syntax, ReDoS nested quantifiers; wait validates <=600s and caps scanned line at 4096 chars', async t => {
  const stateDir = makeTempDir(t);
  const jm = new JobManager({ stateDir });
  t.after(() => jm.dispose());

  for (const bad of [
    '', 'a'.repeat(257), '[unclosed', '(a+)+', '([a-z]+)*', '((a+))+', '(?:foo*)+', '(a{1,})+',
    '((a|b)+c)+', '(a|aa)+', '((a|aa))+', '(?:a|ab)+',
  ]) {
    assert.throws(() => validateUntilRegex(bad), /WORKSPACE_JOB_INVALID_UNTIL/, `should reject ${bad}`);
  }
  assert.ok(validateUntilRegex('listening on port \\d+'));
  assert.ok(validateUntilRegex('(ERROR|WARN): .*?done'));
  assert.ok(validateUntilRegex('READY(?: port=\\d+)?'));
  assert.ok(validateUntilRegex('(ERROR|WARN)+'));

  const bg1 = await jm.runWithWait({ ...delayed(5000, ''), waitSec: 0, useScope: false });
  await assert.rejects(jm.wait(bg1.id, { waitSec: 601 }), /600/);
  await assert.rejects(jm.wait(bg1.id, { waitSec: -1 }), /600/);
  await assert.rejects(jm.wait(bg1.id, { waitSec: 5, until: '(a+)+' }), /WORKSPACE_JOB_INVALID_UNTIL/);

  const cancelled = await jm.cancel(bg1.id);
  assert.equal(cancelled.status, 'cancelled');
  const persisted = JSON.parse(await readFile(join(stateDir, 'jobs', `${bg1.id}.json`), 'utf8'));
  assert.equal(persisted.status, 'cancelled');
  assert.equal(persisted.reason, 'aborted');

  // Long line > 4096 chars is sliced to 4096 chars before matching
  const bg2 = await jm.runWithWait({
    ...node('console.log("A".repeat(4100) + "TAIL_TOKEN")'),
    waitSec: 0,
    useScope: false,
  });
  const longCheck = await jm.wait(bg2.id, { waitSec: 3, until: 'TAIL_TOKEN' });
  assert.equal(longCheck.status, 'done');
  assert.equal(longCheck.matched, false);

  const listed = jm.list();
  assert.equal(listed.length, 2);
  assert.equal(listed[0].id, bg2.id);

  // Sequential multi-step `until` does not skip subsequent lines in the same write burst
  const bg3 = await jm.runWithWait({
    ...node('console.log("STEP1\\nSTEP2\\nSTEP3"); setTimeout(() => {}, 100)'),
    waitSec: 0,
    useScope: false,
  });
  const s1 = await jm.wait(bg3.id, { waitSec: 3, until: 'STEP1' });
  assert.equal(s1.matched, true);
  assert.equal(s1.matchedLine, 'STEP1');
  const s3 = await jm.wait(bg3.id, { waitSec: 3, until: 'STEP3' });
  assert.equal(s3.matched, true);
  assert.equal(s3.matchedLine, 'STEP3');
});

test('scanLogForRegex handles invalid UTF-8 (0xff) and >64KB multi-byte logs across sequential until waits without offset drift', async t => {
  const stateDir = makeTempDir(t);
  const jm = new JobManager({ stateDir });
  t.after(() => jm.dispose());

  // 1) Invalid UTF-8 byte 0xff in prior line must not shift offset into subsequent line
  const bgBadUtf8 = await jm.runWithWait({
    ...node('process.stdout.write(Buffer.from("foo\\xffbar\\nREADY port=8080\\n", "latin1")); setTimeout(() => {}, 500)'),
    waitSec: 0,
    useScope: false,
  });
  const m1 = await jm.wait(bgBadUtf8.id, { waitSec: 3, until: 'foo' });
  assert.equal(m1.matched, true);
  assert.match(m1.matchedLine, /^foo/);
  const m2 = await jm.wait(bgBadUtf8.id, { waitSec: 3, until: '^READY port=8080$' });
  assert.equal(m2.matched, true);
  assert.equal(m2.matchedLine, 'READY port=8080');

  // 2) >64KB Chinese log where initial (size - 64KB) lands inside a 3-byte UTF-8 char
  const bgLarge = await jm.runWithWait({
    ...node('console.log("中".repeat(25000) + "X\\nSTEP1\\nSTEP2"); setTimeout(() => {}, 600)'),
    waitSec: 0,
    useScope: false,
  });
  for (let i = 0; i < 40; i++) {
    const st = await stat(bgLarge.logPath).catch(() => null);
    if (st && st.size >= 75014) break;
    await sleep(25);
  }
  const s1 = await jm.wait(bgLarge.id, { waitSec: 3, until: '^STEP1$' });
  assert.equal(s1.matched, true);
  assert.equal(s1.matchedLine, 'STEP1');
  const s2 = await jm.wait(bgLarge.id, { waitSec: 3, until: '^STEP2$' });
  assert.equal(s2.matched, true);
  assert.equal(s2.matchedLine, 'STEP2');
});

test('JobManager handles persisted running jobs after restart: converges dead PIDs, respects EPERM, and cancel() kills live processes + scope unit', async t => {
  const stateDir = makeTempDir(t);
  const jobsDir = join(stateDir, 'jobs');
  const logsDir = join(stateDir, 'logs');
  mkdirSync(jobsDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  // 1) Dead PID record on disk converges immediately on JobManager construction
  const deadLog = join(logsDir, 'j1-dead00.log');
  await writeFile(deadLog, 'dead-log\n', 'utf8');
  await writeFile(join(jobsDir, 'j1-dead00.json'), JSON.stringify({
    id: 'j1-dead00', pid: 9999999, logPath: deadLog, status: 'running', startedAt: Date.now() - 5000,
  }, null, 2));

  // 2) EPERM on process.kill(pid, 0) must still treat process as alive
  const epermPid = 424242;
  const epermLog = join(logsDir, 'j2-eperm0.log');
  await writeFile(epermLog, '', 'utf8');
  await writeFile(join(jobsDir, 'j2-eperm0.json'), JSON.stringify({
    id: 'j2-eperm0', pid: epermPid, logPath: epermLog, status: 'running', startedAt: Date.now() - 2000,
  }, null, 2));

  const origKill = process.kill;
  t.mock.method(process, 'kill', (pid, sig) => {
    if (pid === epermPid && sig === 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return origKill.call(process, pid, sig);
  });

  const jmCheck = new JobManager({ stateDir });
  const listed = jmCheck.list();
  const deadView = listed.find(x => x.id === 'j1-dead00');
  const epermView = listed.find(x => x.id === 'j2-eperm0');
  assert.equal(deadView.status, 'done');
  assert.equal(deadView.reason, 'lost_after_restart');
  assert.equal(epermView.status, 'running');

  const deadDisk = JSON.parse(await readFile(join(jobsDir, 'j1-dead00.json'), 'utf8'));
  assert.equal(deadDisk.status, 'done');
  assert.equal(deadDisk.reason, 'lost_after_restart');
  assert.equal((await jmCheck.cancel('j1-dead00')).status, 'done');
  assert.equal((await jmCheck.wait('j1-dead00', { waitSec: 1 })).reason, 'lost_after_restart');

  // Remove synthetic EPERM record before spawning real child test
  await rm(join(jobsDir, 'j2-eperm0.json'));

  // 3) Real restart simulation: child Node spawns background job and exits immediately, leaving job running
  const hasService = Boolean(await probeSystemdService());
  for (const useScope of (hasService ? [false, true] : [false])) {
    const childCode = `
      import { JobManager } from ${JSON.stringify(JOBS_MOD_URL)};
      const jm = new JobManager({ stateDir: ${JSON.stringify(stateDir)} });
      const bg = await jm.runWithWait({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 20000)'], waitSec: 0, useScope: ${useScope} });
      console.log(JSON.stringify(bg));
      process.exit(0);
    `;
    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', childCode]);
    const bg = JSON.parse(stdout.trim());
    t.after(async () => {
      if (bg.unit) await cleanupSystemdService(bg.unit);
      if (process.platform !== 'win32') try { process.kill(-bg.pid, 'SIGKILL'); } catch {}
      try { process.kill(bg.pid, 'SIGKILL'); } catch {}
    });

    const persistedBefore = JSON.parse(await readFile(join(jobsDir, `${bg.id}.json`), 'utf8'));
    assert.equal(persistedBefore.status, 'running');
    assert.equal(persistedBefore.backend, useScope ? 'systemd-service' : 'spawn');
    if (useScope) assert.match(persistedBefore.unit ?? '', /^wse-.*\.service$/);

    // Verify background process is actually alive before cancel
    origKill.call(process, bg.pid, 0);

    const jmRestarted = new JobManager({ stateDir });
    const viewBefore = jmRestarted.list().find(x => x.id === bg.id);
    assert.equal(viewBefore.status, 'running');

    const cancelled = await jmRestarted.cancel(bg.id);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.reason, 'aborted');

    const persistedAfter = JSON.parse(await readFile(join(jobsDir, `${bg.id}.json`), 'utf8'));
    assert.equal(persistedAfter.status, 'cancelled');
    assert.equal(persistedAfter.reason, 'aborted');
    assert.throws(() => origKill.call(process, bg.pid, 0), /ESRCH/);
    if (bg.unit) assert.equal((await inspectSystemdService(bg.unit))?.state, 'missing');
  }
});

test('systemd-service jobs survive JobManager.dispose() reload, support post-reload wait(until)/tail/list/cancel, and retrieve real exit codes', { skip: false }, async t => {
  if (!(await probeSystemdService())) return;

  const stateDir = makeTempDir(t);
  const jm1 = new JobManager({ stateDir });
  t.after(() => jm1.dispose({ cancelAll: true }));

  // 1) Sync completion under systemd-service leaves zero JSON records and zero leftover units
  const fast = await jm1.runWithWait({ script: 'echo sync-service-ok', waitSec: 5, useScope: true });
  assert.equal(fast.status, 'done');
  assert.equal(fast.code, 0);
  assert.equal(existsSync(join(stateDir, 'jobs')), false);

  // 2) Surviving job with stdin finishes with exit code 42 after dispose() reload
  const bg = await jm1.runWithWait({
    script: 'python3 -',
    stdin: 'import sys, time\ntime.sleep(0.28)\nprint("SURVIVED_EXIT_42", flush=True)\nsys.exit(42)\n',
    waitSec: 0,
    useScope: true,
  });
  assert.equal(bg.backend, 'systemd-service');
  assert.match(bg.unit, /^wse-.*\.service$/);
  t.after(() => cleanupSystemdService(bg.unit));

  // Normal dispose() detaches without killing systemd-service
  await jm1.dispose();
  assert.equal((await inspectSystemdService(bg.unit))?.state, 'running');

  // New JobManager instance picks up still-running job and blocks in wait() until real exit
  const jm2 = new JobManager({ stateDir });
  t.after(() => jm2.dispose({ cancelAll: true }));
  assert.equal(jm2.list().find(j => j.id === bg.id)?.status, 'running');

  const t0 = performance.now();
  const waited = await jm2.wait(bg.id, { waitSec: 5 });
  const dt = performance.now() - t0;
  assert.ok(dt >= 80, `post-reload wait() must block until exit, returned in ${dt}ms`);
  assert.equal(waited.status, 'done');
  assert.equal(waited.code, 42);
  assert.equal(waited.reason, undefined);
  assert.equal((await inspectSystemdService(bg.unit))?.state, 'missing');
  const tail42 = await jm2.tail(bg.id, 5);
  assert.match(tail42.output, /SURVIVED_EXIT_42/);
  assert.equal((await readdir(join(stateDir, 'logs'))).some(n => n.startsWith('.stdin-')), false);

  // 3) Job that exits during reload gap (before next JobManager constructs) converges with real code, NOT lost_after_restart
  const jm3 = new JobManager({ stateDir });
  t.after(() => jm3.dispose({ cancelAll: true }));
  const gapBg = await jm3.runWithWait({ script: 'sleep 0.08; echo GAP_DONE; exit 7', waitSec: 0, useScope: true });
  t.after(() => cleanupSystemdService(gapBg.unit));
  await jm3.dispose();
  await sleep(250);

  const jm4 = new JobManager({ stateDir });
  t.after(() => jm4.dispose({ cancelAll: true }));
  const gapListed = jm4.list().find(j => j.id === gapBg.id);
  assert.equal(gapListed.status, 'done');
  assert.equal(gapListed.code, 7);
  assert.equal(gapListed.reason, undefined);
  assert.equal((await inspectSystemdService(gapBg.unit))?.state, 'missing');

  // 4) Post-reload wait(until) blocks until regex matches, then cancel() stops whole control group
  const untilBg = await jm4.runWithWait({
    script: 'echo BOOTING; sleep 0.2; echo "READY_POST_RELOAD"; sleep 20',
    waitSec: 0,
    useScope: true,
  });
  t.after(() => cleanupSystemdService(untilBg.unit));
  await jm4.dispose();

  const jm5 = new JobManager({ stateDir });
  t.after(() => jm5.dispose({ cancelAll: true }));
  const matched = await jm5.wait(untilBg.id, { waitSec: 5, until: 'READY_POST_RELOAD' });
  assert.equal(matched.matched, true);
  assert.equal(matched.matchedLine, 'READY_POST_RELOAD');
  assert.equal(matched.status, 'running');

  const cancelled = await jm5.cancel(untilBg.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.reason, 'aborted');
  assert.equal((await inspectSystemdService(untilBg.unit))?.state, 'missing');

  // 5) dispose({ cancelAll: true }) kills even systemd-service jobs
  const jm6 = new JobManager({ stateDir });
  const forceKillBg = await jm6.runWithWait({ script: 'sleep 20', waitSec: 0, useScope: true });
  t.after(() => cleanupSystemdService(forceKillBg.unit));
  await jm6.dispose({ cancelAll: true });
  assert.equal((await inspectSystemdService(forceKillBg.unit))?.state, 'missing');
});

test('systemd-service jobs persist timeoutMs across JobManager.dispose() reload and trigger timeout in wait() and planReconcile', async t => {
  if (!(await probeSystemdService())) return;

  const stateDir = makeTempDir(t);
  const jm1 = new JobManager({ stateDir });
  t.after(() => jm1.dispose({ cancelAll: true }));

  // 1) Reloaded wait(waitSec: 5) triggers timeout immediately when remaining timeoutMs < waitSec
  const bg = await jm1.runWithWait({ script: 'sleep 20', waitSec: 0, timeoutMs: 250, useScope: true });
  t.after(() => cleanupSystemdService(bg.unit));
  const persisted = JSON.parse(await readFile(join(stateDir, 'jobs', `${bg.id}.json`), 'utf8'));
  assert.equal(persisted.timeoutMs, 250);

  await jm1.dispose();
  const jm2 = new JobManager({ stateDir });
  t.after(() => jm2.dispose({ cancelAll: true }));

  const t0 = performance.now();
  const timedOut = await jm2.wait(bg.id, { waitSec: 5 });
  const dt = performance.now() - t0;
  assert.ok(dt < 2000, `expected post-reload wait() to fire timeout promptly, took ${dt}ms`);
  assert.equal(timedOut.status, 'done');
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(timedOut.signal, 'SIGKILL');
  assert.equal((await inspectSystemdService(bg.unit))?.state, 'missing');

  // 2) Timeout that expires during reload gap converges in constructor/planReconcile with unit cleaned up
  const gapBg = await jm2.runWithWait({ script: 'sleep 20', waitSec: 0, timeoutMs: 120, useScope: true });
  t.after(() => cleanupSystemdService(gapBg.unit));
  await jm2.dispose();
  await sleep(180);

  const jm3 = new JobManager({ stateDir });
  t.after(() => jm3.dispose({ cancelAll: true }));
  const gapView = jm3.list().find(j => j.id === gapBg.id);
  assert.equal(gapView.status, 'done');
  assert.equal(gapView.reason, 'timeout');
  assert.equal(gapView.signal, 'SIGKILL');
  assert.equal((await inspectSystemdService(gapBg.unit))?.state, 'missing');
});

test('surviving systemd-service watcher emits single done event via injectable probes and cleans timers on dispose', async t => {
  const stateDir = makeTempDir(t);
  const jobsDir = join(stateDir, 'jobs');
  const logsDir = join(stateDir, 'logs');
  mkdirSync(jobsDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });

  // 1) Natural exit after reload triggers onEvent exactly once and cleans up unit
  const log1 = join(logsDir, 'j1-stub11.log');
  await writeFile(log1, 'stub-running\n', 'utf8');
  await writeFile(join(jobsDir, 'j1-stub11.json'), JSON.stringify({
    id: 'j1-stub11',
    pid: 9999998,
    backend: 'systemd-service',
    unit: 'wse-j1-stub11.service',
    logPath: log1,
    status: 'running',
    startedAt: Date.now() - 100,
  }, null, 2));

  let state1 = 'running';
  let cleanupCalls = 0;
  const events1 = [];
  const jm1 = new JobManager({
    stateDir,
    pollMs: 15,
    onEvent: rec => events1.push(rec),
    inspectServiceSync: () => ({ state: state1, pid: 9999998, code: null, signal: null, reason: null, startTimestampMonotonic: 0, exitTimestampMonotonic: 0 }),
    inspectService: async () => (state1 === 'running'
      ? { state: 'running', pid: 9999998, code: null, signal: null, reason: null, startTimestampMonotonic: 0, exitTimestampMonotonic: 0 }
      : { state: 'exited', pid: 0, code: 5, signal: null, reason: null, startTimestampMonotonic: 1000, exitTimestampMonotonic: 51000 }),
    cleanupService: async () => { cleanupCalls++; return true; },
    killTree: async () => true,
  });
  t.after(() => jm1.dispose());

  await sleep(45);
  assert.equal(events1.length, 0);
  state1 = 'exited';
  for (let i = 0; i < 40 && events1.length === 0; i++) await sleep(15);
  await sleep(60);
  assert.equal(events1.length, 1, 'done event must fire exactly once');
  assert.equal(events1[0].id, 'j1-stub11');
  assert.equal(events1[0].status, 'done');
  assert.equal(events1[0].code, 5);
  assert.equal(cleanupCalls, 1);
  assert.equal(JSON.parse(await readFile(join(jobsDir, 'j1-stub11.json'), 'utf8')).status, 'done');

  // 2) dispose() stops watcher cleanly without firing done or leaking polling timers
  await rm(join(jobsDir, 'j1-stub11.json'));
  const log2 = join(logsDir, 'j2-stub22.log');
  await writeFile(log2, '', 'utf8');
  await writeFile(join(jobsDir, 'j2-stub22.json'), JSON.stringify({
    id: 'j2-stub22',
    pid: 9999997,
    backend: 'systemd-service',
    unit: 'wse-j2-stub22.service',
    logPath: log2,
    status: 'running',
    startedAt: Date.now(),
  }, null, 2));

  let polls = 0;
  const events2 = [];
  const jm2 = new JobManager({
    stateDir,
    pollMs: 15,
    onEvent: rec => events2.push(rec),
    inspectServiceSync: () => ({ state: 'running', pid: 9999997, code: null, signal: null, reason: null, startTimestampMonotonic: 0, exitTimestampMonotonic: 0 }),
    inspectService: async () => { polls++; return { state: 'running', pid: 9999997, code: null, signal: null, reason: null, startTimestampMonotonic: 0, exitTimestampMonotonic: 0 }; },
    cleanupService: async () => true,
    killTree: async () => true,
  });
  for (let i = 0; i < 20 && polls === 0; i++) await sleep(10);
  assert.ok(polls >= 1);
  await jm2.dispose();
  const pollsAtDispose = polls;
  await sleep(75);
  assert.equal(polls, pollsAtDispose, 'poll timer must stop cleanly after dispose()');
  assert.equal(events2.length, 0);

  // 3) cancel() on recovered job kills unit and suppresses done notification
  let killedUnits = [];
  const jm3 = new JobManager({
    stateDir,
    pollMs: 20,
    onEvent: rec => events2.push(rec),
    inspectServiceSync: () => ({ state: 'running', pid: 9999997, code: null, signal: null, reason: null, startTimestampMonotonic: 0, exitTimestampMonotonic: 0 }),
    inspectService: async () => ({ state: 'running', pid: 9999997, code: null, signal: null, reason: null, startTimestampMonotonic: 0, exitTimestampMonotonic: 0 }),
    cleanupService: async () => true,
    killTree: async (_pid, opts) => { killedUnits.push(opts?.unit); return true; },
  });
  t.after(() => jm3.dispose());
  const canView = await jm3.cancel('j2-stub22');
  assert.equal(canView.status, 'cancelled');
  assert.deepEqual(killedUnits, ['wse-j2-stub22.service']);
  await sleep(50);
  assert.equal(events2.length, 0);

  // 4) Active wait() on recovered job suppresses duplicate onEvent notification
  await rm(join(jobsDir, 'j2-stub22.json'));
  const log4 = join(logsDir, 'j4-stub44.log');
  await writeFile(log4, '', 'utf8');
  await writeFile(join(jobsDir, 'j4-stub44.json'), JSON.stringify({
    id: 'j4-stub44',
    pid: 9999996,
    backend: 'systemd-service',
    unit: 'wse-j4-stub44.service',
    logPath: log4,
    status: 'running',
    startedAt: Date.now(),
  }, null, 2));
  let state4 = 'running';
  const events4 = [];
  const jm4 = new JobManager({
    stateDir,
    pollMs: 15,
    onEvent: rec => events4.push(rec),
    inspectServiceSync: () => ({ state: 'running', pid: 9999996, code: null, signal: null, reason: null, startTimestampMonotonic: 0, exitTimestampMonotonic: 0 }),
    inspectService: async () => (state4 === 'running'
      ? { state: 'running', pid: 9999996, code: null, signal: null, reason: null, startTimestampMonotonic: 0, exitTimestampMonotonic: 0 }
      : { state: 'exited', pid: 0, code: 0, signal: null, reason: null, startTimestampMonotonic: 1000, exitTimestampMonotonic: 2000 }),
    cleanupService: async () => true,
    killTree: async () => true,
  });
  t.after(() => jm4.dispose());
  setTimeout(() => { state4 = 'exited'; }, 35);
  const waited4 = await jm4.wait('j4-stub44', { waitSec: 3 });
  assert.equal(waited4.status, 'done');
  assert.equal(waited4.code, 0);
  await sleep(45);
  assert.equal(events4.length, 0, 'wait() active waiter must suppress duplicate onEvent');

  // 5) timeoutMs on recovered job fires timeout + single onEvent even without wait()
  await rm(join(jobsDir, 'j4-stub44.json'));
  const log5 = join(logsDir, 'j5-stub55.log');
  await writeFile(log5, '', 'utf8');
  await writeFile(join(jobsDir, 'j5-stub55.json'), JSON.stringify({
    id: 'j5-stub55',
    pid: 9999995,
    backend: 'systemd-service',
    unit: 'wse-j5-stub55.service',
    logPath: log5,
    status: 'running',
    startedAt: Date.now(),
    timeoutMs: 45,
  }, null, 2));
  const events5 = [];
  const jm5 = new JobManager({
    stateDir,
    pollMs: 15,
    onEvent: rec => events5.push(rec),
    inspectServiceSync: () => ({ state: 'running', pid: 9999995, code: null, signal: null, reason: null, startTimestampMonotonic: 0, exitTimestampMonotonic: 0 }),
    inspectService: async () => ({ state: 'running', pid: 9999995, code: null, signal: null, reason: null, startTimestampMonotonic: 0, exitTimestampMonotonic: 0 }),
    cleanupService: async () => true,
    killTree: async () => true,
  });
  t.after(() => jm5.dispose());
  for (let i = 0; i < 40 && events5.length === 0; i++) await sleep(15);
  await sleep(45);
  assert.equal(events5.length, 1);
  assert.equal(events5[0].reason, 'timeout');
  assert.equal(events5[0].signal, 'SIGKILL');
});

test('surviving systemd-service jobs fire onEvent on natural exit after real dispose() reload', async t => {
  if (!(await probeSystemdService())) return;

  const stateDir = makeTempDir(t);
  const jm1 = new JobManager({ stateDir });
  t.after(() => jm1.dispose({ cancelAll: true }));

  const bg = await jm1.runWithWait({
    script: 'sleep 0.25; echo REAL_SURVIVE_WAKE; exit 11',
    waitSec: 0,
    useScope: true,
  });
  t.after(() => cleanupSystemdService(bg.unit));
  await jm1.dispose();

  const events = [];
  const jm2 = new JobManager({ stateDir, onEvent: rec => events.push(rec) });
  t.after(() => jm2.dispose({ cancelAll: true }));

  for (let i = 0; i < 60 && events.length === 0; i++) await sleep(25);
  assert.equal(events.length, 1);
  assert.equal(events[0].id, bg.id);
  assert.equal(events[0].status, 'done');
  assert.equal(events[0].code, 11);
  assert.equal((await inspectSystemdService(bg.unit))?.state, 'missing');

  await sleep(120);
  assert.equal(events.length, 1);
});
