import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JobManager } from '../../src/io/jobs.mjs';
import { workspaceJob } from '../../src/tools/job.mjs';
import { workspaceRun } from '../../src/tools/run.mjs';
import { node, delayed } from '../commands.mjs';

function makeCtx(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wse-job-test-'));
  const rootDir = join(dir, 'work');
  const stateDir = join(dir, 'state');
  const jobManager = new JobManager({ stateDir });
  t.after(async () => {
    await jobManager.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { rootDir, stateDir, jobManager, useScope: false };
}

test('workspaceJob wait + until match, timeout, tail, cancel, and list emit <=160c plain-text anchors', async t => {
  const ctx = makeCtx(t);
  await mkdir(ctx.rootDir, { recursive: true });

  const bg = await workspaceRun({
    ...node('console.log("booting"); setTimeout(() => console.log("READY port=9090"), 80); setTimeout(() => console.log("later"), 2080)'),
    wait: 0,
  }, ctx);
  const id = bg.match(/^RUN bg id=(\S+)/)[1];

  // wait + until matches early while process is still running
  const matched = await workspaceJob({ action: 'wait', id, wait: 5, until: 'READY port=\\d+' }, ctx);
  const matchHead = matched.split('\n')[0];
  assert.ok(matchHead.length <= 160);
  assert.match(matchHead, new RegExp(`^JOB ${id} matched /READY port=\\\\d\\+/ \\(running\\)$`));
  assert.match(matched, /^match: READY port=9090$/m);
  assert.match(matched, /^log: /m);

  // wait timeout while still running
  const timed = await workspaceJob({ action: 'wait', id, wait: 0.05 }, ctx);
  const timedHead = timed.split('\n')[0];
  assert.ok(timedHead.length <= 160);
  assert.match(timedHead, new RegExp(`^JOB ${id} running \\(timeout 50ms\\)$`));

  // tail returns bounded lines
  const tailed = await workspaceJob({ action: 'tail', id, lines: 2 }, ctx);
  assert.ok(tailed.split('\n')[0].length <= 160);
  assert.match(tailed.split('\n')[0], new RegExp(`^JOB ${id} tail \\(running, last 2 lines, `));
  assert.match(tailed, /READY port=9090/);

  // list includes active job
  const listed = await workspaceJob({ action: 'list' }, ctx);
  assert.ok(listed.split('\n')[0].length <= 160);
  assert.match(listed.split('\n')[0], /^JOBS 1 total \(1 running, 0 done\)$/);
  assert.match(listed, new RegExp(id));

  // cancel terminates live process and subsequent cancel notes already cancelled
  const cancelled = await workspaceJob({ action: 'cancel', id }, ctx);
  assert.match(cancelled.split('\n')[0], new RegExp(`^JOB ${id} cancelled \\(`));
  const afterCancel = await workspaceJob({ action: 'list' }, ctx);
  assert.match(afterCancel.split('\n')[0], /^JOBS 1 total \(0 running, 0 done, 1 cancelled\)$/);
});

test('workspaceJob supports legacy aliases (read, status, waitMs, tailLines) and rejects unsafe inputs', async t => {
  const ctx = makeCtx(t);
  await mkdir(ctx.rootDir, { recursive: true });

  const bg = await workspaceRun({
    ...node('for (let i=1; i<=5; i++) console.log("line-"+i); setTimeout(() => console.log("DONE_FLAG"), 120)'),
    wait: 0,
  }, ctx);
  const id = bg.match(/^RUN bg id=(\S+)/)[1];

  // Legacy status without id -> list; with id -> tail + tailLines
  const statusList = await workspaceJob({ action: 'status' }, ctx);
  assert.match(statusList.split('\n')[0], /^JOBS 1 total/);
  const statusTail = await workspaceJob({ action: 'status', id, tailLines: 2 }, ctx);
  assert.match(statusTail.split('\n')[0], new RegExp(`^JOB ${id} tail \\(`));

  // Legacy read + waitMs + tailLines waits for completion
  const legacyRead = await workspaceJob({ action: 'read', id, waitMs: 3000, tailLines: 2 }, ctx);
  assert.match(legacyRead.split('\n')[0], new RegExp(`^JOB ${id} done exit=0 \\(`));
  assert.match(legacyRead, /DONE_FLAG/);
  assert.doesNotMatch(legacyRead, /line-1/);

  // Legacy read + until (without wait/waitMs) defaults to 120s and matches early
  const bg2 = await workspaceRun({ ...node('setTimeout(() => console.log("GATE_OPEN"), 60); setTimeout(() => {}, 200)'), wait: 0 }, ctx);
  const id2 = bg2.match(/^RUN bg id=(\S+)/)[1];
  const readUntil = await workspaceJob({ action: 'read', id: id2, until: 'GATE_OPEN' }, ctx);
  assert.match(readUntil.split('\n')[0], new RegExp(`^JOB ${id2} matched /GATE_OPEN/`));

  // Wait completion of bg2 cleanly
  const done2 = await workspaceJob({ action: 'read', id: id2 }, ctx);
  assert.match(done2.split('\n')[0], new RegExp(`^JOB ${id2} done exit=0 \\(`));

  // Validation & ReDoS guards
  await assert.rejects(workspaceJob({ action: 'wait', id: 'missing-id' }, ctx), /WORKSPACE_JOB_NOT_FOUND/);
  await assert.rejects(workspaceJob({ action: 'wait', id, wait: 601 }, ctx), RangeError);
  await assert.rejects(workspaceJob({ action: 'wait', id, until: '(a+)+' }, ctx), /WORKSPACE_JOB_INVALID_UNTIL/);
  await assert.rejects(workspaceJob({ action: 'discard', id }, ctx), TypeError);
});

test('WSE-P2-02: workspaceJob supports session backgrounding, list with sessions, action:input, wait, and cancel', async t => {
  const ctx = makeCtx(t);
  await mkdir(ctx.rootDir, { recursive: true });

  // 1) Long interactive python session backgrounds after wait
  const bg = await workspaceRun({
    session: 'python:chat',
    wait: 0.04,
    script: [
      'print("ASK_NAME", flush=True)',
      'name = input()',
      'print("HELLO:" + name, flush=True)',
      'mode = input()',
      'print("DONE:" + mode, flush=True)',
    ].join('\n'),
  }, ctx);
  const bgHead = bg.split('\n')[0];
  assert.ok(bgHead.length <= 160);
  const id = bgHead.match(/^RUN bg id=(\S+) pid=\d+ \(session=python:chat/)[1];

  // 2) list shows both active session and running session job
  const listed = await workspaceJob({ action: 'list' }, ctx);
  assert.ok(listed.split('\n')[0].length <= 160);
  assert.match(listed, /session=python:chat/);
  assert.match(listed, new RegExp(id));

  // 3) wait(until) catches ASK_NAME, then feed two interactive inputs
  const ask = await workspaceJob({ action: 'wait', id, wait: 5, until: 'ASK_NAME' }, ctx);
  assert.match(ask.split('\n')[0], new RegExp(`^JOB ${id} matched /ASK_NAME/ \\(running\\)`));

  const mid = await workspaceJob({ action: 'input', id, input: 'DemoUser' }, ctx);
  assert.match(mid.split('\n')[0], new RegExp(`^JOB ${id} input sent \\(running\\)`));
  assert.match(mid, /HELLO:DemoUser/);

  const done = await workspaceJob({ action: 'input', id, input: 'ship\n', wait: 5 }, ctx);
  assert.match(done.split('\n')[0], new RegExp(`^JOB ${id} done exit=0 \\(`));
  assert.match(done, /DONE:ship/);

  // 4) Session stays alive for subsequent commands; cancel by session name closes it
  const ping = await workspaceRun({ session: 'python:chat', script: 'print("KEEP=" + name + "|" + mode)' }, ctx);
  assert.match(ping, /KEEP=DemoUser\|ship/);

  const bashBg = await workspaceRun({ session: 'bash:sleeper', wait: 0, script: 'sleep 20' }, ctx);
  const bashJobId = bashBg.match(/^RUN bg id=(\S+)/)[1];
  const canJob = await workspaceJob({ action: 'cancel', id: bashJobId }, ctx);
  assert.match(canJob.split('\n')[0], new RegExp(`^JOB ${bashJobId} cancelled \\(`));

  const canSess = await workspaceJob({ action: 'cancel', id: 'python:chat' }, ctx);
  assert.match(canSess.split('\n')[0], /^JOB python:chat cancelled \(/);

  // 5) Input validation & non-interactive job rejection
  const regularBg = await workspaceRun({ ...delayed(3000, ''), wait: 0 }, ctx);
  const regId = regularBg.match(/^RUN bg id=(\S+)/)[1];
  await assert.rejects(workspaceJob({ action: 'input', id: regId, input: 'hi' }, ctx), /WORKSPACE_JOB_INPUT_UNAVAILABLE/);
  await assert.rejects(workspaceJob({ action: 'input', id: 'python:chat', input: 'hi' }, ctx), /WORKSPACE_JOB_NOT_FOUND/);
  await assert.rejects(workspaceJob({ action: 'input', id: regId }, ctx), TypeError);
  await workspaceJob({ action: 'cancel', id: regId }, ctx);
});
