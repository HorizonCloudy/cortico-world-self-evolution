import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { JobManager } from '../../src/io/jobs.mjs';
import { workspaceJob } from '../../src/tools/job.mjs';
import { workspaceRun } from '../../src/tools/run.mjs';
import { windows, node, delayed, rows } from '../commands.mjs';

function makeCtx(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wse-run-test-'));
  const rootDir = join(dir, 'work');
  const stateDir = join(dir, 'state');
  const jobManager = new JobManager({ stateDir });
  t.after(async () => {
    await jobManager.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { rootDir, stateDir, jobManager, useScope: false };
}

test('workspaceRun handles sync completion, stdin, env/cwd, truncation log path, and <=160c anchor', async t => {
  const ctx = makeCtx(t);
  await mkdir(join(ctx.rootDir, 'sub'), { recursive: true });

  const ok = await workspaceRun({
    command: process.execPath, args: ['-'],
    stdin: 'console.log("ENV=" + process.env.MY_VAR + "|CWD=" + process.cwd())\n',
    cwd: 'sub',
    env: { MY_VAR: 'val-42' },
  }, ctx);
  const head = ok.split('\n')[0];
  assert.ok(head.length <= 160);
  assert.match(head, /^RUN exit=0 \(\d+(?:ms|s), \d+(?:\.\d+)?[BKM]+B?\)$/);
  assert.match(ok, /ENV=val-42\|CWD=.*[\\/]sub/);
  assert.doesNotMatch(ok, /^log: /m);

  // Overflow truncates output, bounds result, and provides log: path
  const big = await workspaceRun({
    ...rows('row-', 150, 40, 'X'),
    budget: 600,
  }, ctx);
  const bigHead = big.split('\n')[0];
  assert.ok(bigHead.length <= 160);
  assert.match(bigHead, /^RUN exit=0 \(.*truncated\)$/);
  const logMatch = big.match(/^log: (.+)$/m);
  assert.ok(logMatch, 'truncated output must include log: path');
  assert.match(await readFile(logMatch[1], 'utf8'), /row-149-/);

  // Failed command reports non-zero exit code
  const fail = await workspaceRun({ ...node('console.error("bad-line"); process.exitCode = 3') }, ctx);
  assert.match(fail.split('\n')[0], /^RUN exit=3 \(/);
  assert.match(fail, /bad-line/);
});

test('workspaceRun backgrounds after wait seconds and honors legacy aliases (waitMs, timeoutMs, command+args, maxOutputChars)', async t => {
  const ctx = makeCtx(t);
  await mkdir(ctx.rootDir, { recursive: true });

  // command + args with special shell characters (spaces, quotes, $HOME)
  const cmdRes = await workspaceRun({
    ...node('console.log(process.argv.slice(1).join("|"))', "a'b $HOME", 'two words'),
    maxOutputChars: 1024,
  }, ctx);
  assert.match(cmdRes.split('\n')[0], /^RUN exit=0 \(/);
  assert.match(cmdRes, /a'b \$HOME\|two words/);

  // waitMs triggers backgrounding
  const bg = await workspaceRun({
    ...delayed(400, 'BG_DONE'),
    waitMs: 40,
  }, ctx);
  const bgHead = bg.split('\n')[0];
  assert.ok(bgHead.length <= 160);
  const m = bgHead.match(/^RUN bg id=(\S+) pid=(\d+) \(running >\d+(?:ms|s), will auto-wake on exit\)$/);
  assert.ok(m, `unexpected bg header: ${bgHead}`);
  assert.match(bg, /^log: .+$/m);

  const waited = await workspaceJob({ action: 'wait', id: m[1], wait: 5 }, ctx);
  assert.match(waited.split('\n')[0], /^JOB \S+ done exit=0 \(/);
  assert.match(waited, /BG_DONE/);

  // timeoutMs kills long process
  const timedOut = await workspaceRun({ ...delayed(10000, ''), timeoutMs: 80 }, ctx);
  assert.match(timedOut.split('\n')[0], /^RUN exit=SIGKILL \(.*timeout/);
});

test('workspaceRun steps always continue on failure, ignore ignoreError:false, support name->label, and water-fill sections', async t => {
  const ctx = makeCtx(t);
  await mkdir(ctx.rootDir, { recursive: true });

  const res = await workspaceRun({
    steps: [
      { name: 'prep', script: 'echo step-one-ok' },
      { label: 'failing', ...node('console.error("boom-err"); process.exitCode = 2'), ignoreError: false },
      { label: 'after', ...node('console.log("ran-after-failure")') },
    ],
  }, ctx);
  const head = res.split('\n')[0];
  assert.ok(head.length <= 160);
  assert.match(head, /^RUN steps 2\/3 ok, 1 failed \(\d+(?:ms|s)\)$/);
  assert.match(res, /^=== prep \(exit=0, .*step-one-ok/ms);
  assert.match(res, /^=== failing \(exit=2, .*boom-err/ms);
  assert.match(res, /^=== after \(exit=0, .*ran-after-failure/ms);

  // Water-fill oversized sectioned output within maxOutputChars while keeping short step intact
  const filled = await workspaceRun({
    maxOutputChars: 700,
    steps: [
      { label: 'short', script: 'echo TINY_OK' },
      { label: 'noisy', ...rows('noise-', 80, 30, 'Z') },
    ],
  }, ctx);
  assert.match(filled.split('\n')[0], /^RUN steps 2\/2 ok \(/);
  assert.ok(Buffer.byteLength(filled, 'utf8') <= 900);
  assert.match(filled, /=== short \(exit=0,[^\n]*\) ===\nTINY_OK/);
  assert.match(filled, /^log \(noisy\): /m);

  // Asymmetric budget: failed step preserves tail error while noisy ok step is trimmed
  const asym = await workspaceRun({
    budget: 900,
    steps: [
      { label: 'ok-noisy', ...rows('ok-', 90, 30, 'A') },
      { label: 'fail-tail', ...rows('trace-', 40, 20, 'B', '', 'FATAL_ROOT_CAUSE', 1) },
    ],
  }, ctx);
  assert.match(asym.split('\n')[0], /^RUN steps 1\/2 ok, 1 failed \(/);
  assert.match(asym, /FATAL_ROOT_CAUSE/);

  // Steps backgrounding if a step exceeds wait (last step -> no remaining steps line; middle step -> lists unstarted remaining steps)
  const bgStep = await workspaceRun({
    wait: 0.5,
    steps: [
      { label: 'fast', ...node('console.log("FAST_DONE")') },
      { label: 'slow', ...delayed(800, 'SLOW_DONE') },
    ],
  }, ctx);
  const bgStepHead = bgStep.split('\n')[0];
  assert.ok(bgStepHead.length <= 160);
  const bgStepId = bgStepHead.match(/^RUN bg id=(\S+) pid=\d+ \(step 2\/2 slow, running >/)[1];
  assert.doesNotMatch(bgStep, /remaining steps not started/);
  assert.match(bgStep, /FAST_DONE/);
  const slowDone = await workspaceJob({ action: 'wait', id: bgStepId, wait: 5 }, ctx);
  assert.match(slowDone, /SLOW_DONE/);

  const markerFile = join(ctx.rootDir, 'should-not-run.txt');
  const bgMidStep = await workspaceRun({
    wait: 0.5,
    steps: [
      { label: 'prep', ...node('console.log("PREP_OK")') },
      { label: 'daemon', ...delayed(800, 'DAEMON_DONE') },
      { label: 'verify', script: `echo VERIFY > "${markerFile}"` },
      { script: 'echo UNLABELED_FOURTH' },
    ],
  }, ctx);
  const bgMidHead = bgMidStep.split('\n')[0];
  assert.ok(bgMidHead.length <= 160);
  const bgMidId = bgMidHead.match(/^RUN bg id=(\S+) pid=\d+ \(step 2\/4 daemon, running >/)[1];
  assert.match(bgMidStep, /^remaining steps not started \(2\): 3:verify, 4:step-4$/m);
  assert.match(bgMidStep, /PREP_OK/);
  const midDone = await workspaceJob({ action: 'wait', id: bgMidId, wait: 5 }, ctx);
  assert.match(midDone, /DAEMON_DONE/);
  await assert.rejects(readFile(markerFile, 'utf8'), /ENOENT/);

  // Single-item steps still works cleanly (formatSectionedOutput returns null for <2 sections)
  const singleStep = await workspaceRun({ steps: [{ label: 'solo', script: 'echo SOLO_OK' }] }, ctx);
  assert.match(singleStep.split('\n')[0], /^RUN steps 1\/1 ok \(/);
  assert.match(singleStep, /SOLO_OK/);

  // Long label still respects <=160c anchor and invalid inputs throw TypeError/RangeError
  const longLabel = await workspaceRun({ steps: [{ label: 'x'.repeat(200), script: 'echo ok' }] }, ctx);
  assert.ok(longLabel.split('\n')[0].length <= 160);
  await assert.rejects(workspaceRun({ script: 'echo a', steps: [{ script: 'echo b' }] }, ctx), TypeError);
  await assert.rejects(workspaceRun({ script: 'echo a', wait: 601 }, ctx), RangeError);
  await assert.rejects(workspaceRun({ script: 'echo a' }, { rootDir: ctx.rootDir }), /WORKSPACE_JOBS_UNAVAILABLE/);
});

test('WSE-P2-03: workspaceRun applies asymmetric 2.5KB/6KB default budgets and tail-biased failure preservation', async t => {
  const ctx = makeCtx(t);
  await mkdir(ctx.rootDir, { recursive: true });

  // 1) Single ok command with ~4KB output -> tightened 2.5KB default budget (headRatio 0.4), truncated + log:
  const ok4k = await workspaceRun({
    ...rows('ok-mid-', 75, 45, 'A', 'OK_HEAD', 'OK_TAIL'),
  }, ctx);
  const okHead = ok4k.split('\n')[0];
  assert.match(okHead, /^RUN exit=0 \(.*truncated\)$/);
  assert.match(ok4k, /^log: /m);
  assert.match(ok4k, /OK_HEAD/);
  assert.match(ok4k, /OK_TAIL/);
  assert.ok(Buffer.byteLength(ok4k, 'utf8') < 2900, `ok output should stay near 2.5KB + header, got ${Buffer.byteLength(ok4k, 'utf8')}`);

  // 2) Single failed command with ~4KB output -> fits within 6KB default failure budget WITHOUT truncation
  const fail4k = await workspaceRun({
    ...rows('fail-mid-', 70, 45, 'B', 'FAIL_HEAD', 'FAIL_TAIL', 2),
  }, ctx);
  assert.match(fail4k.split('\n')[0], /^RUN exit=2 \(/);
  assert.doesNotMatch(fail4k.split('\n')[0], /truncated/);
  assert.doesNotMatch(fail4k, /^log: /m);
  assert.match(fail4k, /FAIL_HEAD/);
  assert.match(fail4k, /FAIL_TAIL/);

  // 3) Single failed command with ~9KB output -> 6KB budget with 0.2 tail bias (keeps larger tail than head)
  const fail9k = await workspaceRun({
    ...rows('f9-', 150, 55, 'C', 'F9_HEAD', 'F9_TRACE_LAST', 3),
  }, ctx);
  assert.match(fail9k.split('\n')[0], /^RUN exit=3 \(.*truncated\)$/);
  assert.match(fail9k, /^log: /m);
  assert.match(fail9k, /F9_HEAD/);
  assert.match(fail9k, /F9_TRACE_LAST/);
  const [f9HeadPart, f9TailPart] = fail9k.split(/\[… .*? …\]/);
  assert.ok(f9TailPart && Buffer.byteLength(f9TailPart, 'utf8') > Buffer.byteLength(f9HeadPart, 'utf8') * 1.5, 'failure truncation must be tail-biased (0.2)');
  assert.ok(Buffer.byteLength(fail9k, 'utf8') <= 6400);

  // 4) Explicit budget overrides asymmetric default (4500 > 2560 keeps 4KB ok output untruncated)
  const explicitOk = await workspaceRun({
    ...rows('exp-', 75, 40, 'D'),
    budget: 4500,
  }, ctx);
  assert.doesNotMatch(explicitOk.split('\n')[0], /truncated/);
  assert.match(explicitOk, /exp-074-/);

  // 5) Multi-step runSteps: default 10KB total hard cap, ok steps capped at ~2.5KB, fail steps compressed last with tail intact
  const stepsRes = await workspaceRun({
    steps: [
      { label: 'ok-one', ...rows('s1-', 80, 45, 'E', 'OK1_START') },
      { label: 'ok-two', ...rows('s2-', 80, 45, 'F', 'OK2_START') },
      { label: 'ok-three', ...rows('s3-', 80, 45, 'G', 'OK3_START') },
      { label: 'fail-step', ...rows('err-', 130, 50, 'H', 'ERR_HEAD', 'ROOT_STACK_END', 1) },
    ],
  }, ctx);
  assert.match(stepsRes.split('\n')[0], /^RUN steps 3\/4 ok, 1 failed \(/);
  assert.ok(Buffer.byteLength(stepsRes, 'utf8') <= 10 * 1024, `steps total must stay <= 10KB, got ${Buffer.byteLength(stepsRes, 'utf8')}`);
  assert.match(stepsRes, /ROOT_STACK_END/);
  assert.match(stepsRes, /^log \(ok-one\): /m);
  assert.match(stepsRes, /^log \(ok-two\): /m);
  assert.match(stepsRes, /^log \(ok-three\): /m);
  assert.match(stepsRes, /^log \(fail-step\): /m);
});

test('WSE-P2-02: workspaceRun supports persistent bash/python/node sessions with asymmetric budgets and cwd/env creation semantics', async t => {
  const ctx = makeCtx(t);
  await mkdir(join(ctx.rootDir, 'subA'), { recursive: true });
  await mkdir(join(ctx.rootDir, 'subB'), { recursive: true });

  // 1) Python session keeps state across calls and formats RUN session=python exit=0 (...)
  const py1 = await workspaceRun({ session: 'python', cwd: 'subA', env: { SESS_TAG: 'init-a' }, script: 'import os; val = 7' }, ctx);
  assert.ok(py1.split('\n')[0].length <= 160);
  assert.match(py1.split('\n')[0], /^RUN session=python\(new\) exit=0 \(\d+(?:ms|s), 0B\)$/);

  const py2 = await workspaceRun({
    session: 'py', cwd: 'subB', env: { SESS_TAG: 'ignored' },
    script: 'print(f"V={val * 6}|TAG={os.environ[\'SESS_TAG\']}|CWD={os.getcwd()}")',
  }, ctx);
  assert.match(py2.split('\n')[0], /^RUN session=python exit=0 \(/);
  assert.match(py2, /^note: Session "python" already running in cwd=.*[\\/]subA; passed cwd=.*[\\/]subB was ignored$/m);
  assert.match(py2, /V=42\|TAG=init-a\|CWD=.*[\\/]subA/);

  // 2) Asymmetric 2.5KB/6KB default budgets apply to sessions too
  const pyOkBig = await workspaceRun({
    session: 'python',
    script: 'print("S_HEAD"); [print(f"r-{i:03d}-" + "K"*45) for i in range(80)]; print("S_TAIL")',
  }, ctx);
  assert.match(pyOkBig.split('\n')[0], /^RUN session=python exit=0 \(.*truncated\)$/);
  assert.match(pyOkBig, /^log: /m);
  assert.ok(Buffer.byteLength(pyOkBig, 'utf8') < 2900);

  const pyFail4k = await workspaceRun({
    session: 'python',
    script: 'print("PF_HEAD"); [print(f"e-{i:03d}-" + "M"*45) for i in range(70)]; raise RuntimeError("PF_ROOT")',
  }, ctx);
  assert.match(pyFail4k.split('\n')[0], /^RUN session=python exit=1 \(/);
  assert.doesNotMatch(pyFail4k.split('\n')[0], /truncated/);
  assert.match(pyFail4k, /PF_ROOT/);

  // 3) Bash session supports command+args without replacing the shell, and Node session keeps state
  const b1 = await workspaceRun({ session: 'bash:ops', command: 'echo', args: ['CMD_BASH_OK'] }, ctx);
  assert.match(b1.split('\n')[0], /^RUN session=(?:bash|powershell):ops\(new\) exit=0 \(/);
  assert.match(b1, /CMD_BASH_OK/);
  const b2 = await workspaceRun({ session: 'bash:ops', script: windows ? '$env:OPS_ALIVE="yes"; echo $env:OPS_ALIVE' : 'export OPS_ALIVE=yes; echo $OPS_ALIVE' }, ctx);
  assert.match(b2.split('\n')[0], /^RUN session=(?:bash|powershell):ops exit=0 \(/);
  assert.match(b2, /yes/);

  const n1 = await workspaceRun({ session: 'node:calc', script: 'const base = 100;' }, ctx);
  assert.match(n1.split('\n')[0], /^RUN session=node:calc\(new\) exit=0 \(/);
  const n2 = await workspaceRun({ session: 'node:calc', script: 'console.log(base + 23);' }, ctx);
  assert.match(n2.split('\n')[0], /^RUN session=node:calc exit=0 \(/);
  assert.match(n2, /123/);

  // 4) Validation guards (including session+stdin rejection and MAX_STEPS=12)
  await assert.rejects(workspaceRun({ session: 'bash', steps: [{ script: 'echo 1' }] }, ctx), TypeError);
  await assert.rejects(workspaceRun({ session: 'python', command: 'echo', args: ['x'] }, ctx), TypeError);
  await assert.rejects(workspaceRun({ session: 'ruby:bad', script: 'puts 1' }, ctx), TypeError);
  await assert.rejects(workspaceRun({ session: 'bash', script: 'cat', stdin: 'hello' }, ctx), /heredoc/i);
  await assert.rejects(workspaceRun({ steps: Array.from({ length: 13 }, (_, i) => ({ script: `echo ${i}` })) }, ctx), /1\.\.12/);
});

test('E2: explicit wait cannot extend the foreground window past defaultWaitSec', async t => {
  const ctx = makeCtx(t);
  ctx.defaultWaitSec = 0.25;
  await mkdir(ctx.rootDir, { recursive: true });

  // A long command with a large explicit wait backgrounds at the cap instead of blocking for a minute.
  const startedAt = Date.now();
  const capped = await workspaceRun({ script: 'sleep 1; echo CAP_DONE', wait: 60 }, ctx);
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 900, `explicit wait must be capped near 250ms, took ${elapsedMs}ms`);
  const head = capped.split('\n')[0];
  assert.match(head, /^RUN bg id=\S+ pid=\d+ \(running >250ms, wait 60s capped, will auto-wake on exit\)$/);
  const id = head.match(/id=(\S+)/)[1];
  const done = await workspaceJob({ action: 'wait', id, wait: 5 }, ctx);
  assert.match(done.split('\n')[0], /^JOB \S+ done exit=0 \(/);
  assert.match(done, /CAP_DONE/);

  // wait below the cap still shortens the foreground window.
  const startedShort = Date.now();
  const shorter = await workspaceRun({ script: 'sleep 0.6; echo SHORT_DONE', wait: 0.05 }, ctx);
  assert.ok(Date.now() - startedShort < 600, 'a wait below the cap must still be honored');
  assert.match(shorter.split('\n')[0], /^RUN bg id=\S+ pid=\d+ \(running >50ms, will auto-wake on exit\)$/);

  // Fast commands keep the inline receipt even when the requested wait is large.
  const fast = await workspaceRun({ script: 'echo FAST_OK', wait: 60 }, { ...ctx, defaultWaitSec: 10 });
  assert.match(fast.split('\n')[0], /^RUN exit=0 \(/);
  assert.match(fast, /FAST_OK/);
});

test('wse CLI reachable in workspaceRun, 15% ok slack, session rebuild (new), and [gb18030] tag', async t => {
  const ctx = makeCtx(t);
  await mkdir(ctx.rootDir, { recursive: true });

  // wse CLI is on PATH and WSE_STATE_DIR points to ctx.stateDir
  const cliRes = await workspaceRun({ script: windows ? 'Get-Command wse; wse changed' : 'command -v wse && wse changed' }, ctx);
  assert.match(cliRes.split('\n')[0], /^RUN exit=0 \(/);
  assert.match(cliRes, /No preimage changes recorded/);
  assert.ok(cliRes.includes(ctx.stateDir), `expected stateDir ${ctx.stateDir} in wse changed output`);

  // ok output within 15% of 2560B default budget (~2800B) is returned untruncated
  const slackRes = await workspaceRun({
    ...rows('row-', 50, 45, 'A', 'S_START', 'S_END'),
  }, ctx);
  assert.doesNotMatch(slackRes.split('\n')[0], /truncated/);
  assert.doesNotMatch(slackRes, /^log: /m);
  assert.match(slackRes, /S_START/);
  assert.match(slackRes, /S_END/);

  // crashed/exited session marks next call (new) again
  const s1 = await workspaceRun({ session: 'bash:reborn', script: 'echo FIRST; exit 4' }, ctx);
  assert.match(s1.split('\n')[0], /^RUN session=(?:bash|powershell):reborn\(new\) exit=4 \(/);
  const s2 = await workspaceRun({ session: 'bash:reborn', script: 'echo SECOND' }, ctx);
  assert.match(s2.split('\n')[0], /^RUN session=(?:bash|powershell):reborn\(new\) exit=0 \(/);
  const s3 = await workspaceRun({ session: 'bash:reborn', script: 'echo THIRD' }, ctx);
  assert.match(s3.split('\n')[0], /^RUN session=(?:bash|powershell):reborn exit=0 \(/);

  // GBK output is decoded cleanly and tagged [gb18030] in status line
  const gbkRes = await workspaceRun({
    ...node('process.stdout.write(Buffer.from("b4edcef3a3bacfb5cdb3d5d2b2bbb5bdd6b8b6a8b5c4cec4bcfea1a30a", "hex"))'),
  }, ctx);
  assert.match(gbkRes.split('\n')[0], /\[gb18030\]/);
  assert.match(gbkRes, /系统找不到指定的文件/);
});
