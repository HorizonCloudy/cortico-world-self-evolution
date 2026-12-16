import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseSessionSpec, SessionManager } from '../../src/io/sessions.mjs';
import { windows } from '../commands.mjs';

const shell = windows ? 'powershell' : 'bash';
function makeSession(t, onEvent) {
  const dir = mkdtempSync(join(tmpdir(), 'wse-sessions-'));
  const sm = new SessionManager({ stateDir: join(dir, 'state'), onEvent });
  t.after(async () => {
    await sm.dispose();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { dir, sm };
}

function isPidGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err?.code === 'ESRCH';
  }
}

test('parseSessionSpec normalizes aliases, named sessions, custom bash fallback, and rejects invalid specs', () => {
  assert.deepEqual(parseSessionSpec('bash'), { lang: shell, name: shell, key: shell });
  assert.deepEqual(parseSessionSpec('sh'), { lang: shell, name: shell, key: shell });
  assert.deepEqual(parseSessionSpec('py'), { lang: 'python', name: 'python', key: 'python' });
  assert.deepEqual(parseSessionSpec('python3'), { lang: 'python', name: 'python', key: 'python' });
  assert.deepEqual(parseSessionSpec('js'), { lang: 'node', name: 'node', key: 'node' });
  assert.deepEqual(parseSessionSpec('python:analysis'), { lang: 'python', name: 'analysis', key: 'python:analysis' });
  assert.deepEqual(parseSessionSpec('py:analysis'), { lang: 'python', name: 'analysis', key: 'python:analysis' });
  assert.deepEqual(parseSessionSpec('node:repl'), { lang: 'node', name: 'repl', key: 'node:repl' });
  assert.deepEqual(parseSessionSpec('dev'), { lang: shell, name: 'dev', key: shell + ':dev' });

  assert.deepEqual(parseSessionSpec('pwsh:ops'), { lang: 'powershell', name: 'ops', key: 'powershell:ops' });
  assert.equal(parseSessionSpec('shell').lang, shell);
  for (const bad of ['', '   ', 'ruby:app', 'python:', ':name', 'a:b:c', 'has space', 'a/b', '.', '..', 'bad\0']) {
    assert.throws(() => parseSessionSpec(bad), TypeError, `expected TypeError for ${JSON.stringify(bad)}`);
  }
});

test('default shell session persists env/cwd, merges stdout+stderr, isolates exit codes, and recovers from exit/crash', async t => {
  const { dir, sm } = makeSession(t);
  const workA = join(dir, 'workA');
  const workB = join(dir, 'workB');
  await mkdir(workA, { recursive: true });
  await mkdir(workB, { recursive: true });

  const r1 = await sm.run({
    session: 'bash',
    cwd: workA,
    env: { INIT_ENV: 'from-init' },
    script: windows ? '$env:MY_VAR="alpha"\ncd ../workB\n[Console]::Write("no-nl")' : 'export MY_VAR=alpha\ncd ../workB\nprintf "no-nl"',
    loginShell: false,
  });
  assert.equal(r1.code, 0);
  assert.equal(await readFile(r1.logPath, 'utf8'), 'no-nl');

  // Subsequent call ignores new cwd/env, preserves cd/export, and handles UTF-8 + stderr + non-zero exit
  const r2 = await sm.run({
    session: 'bash',
    cwd: workA,
    env: { INIT_ENV: 'should-be-ignored' },
    script: windows ? '"$env:MY_VAR|$env:INIT_ENV|$pwd|中文🚀"\n[Console]::Error.WriteLine("ERR_LINE")\nthrow "failed"' : 'export LC_ALL=C\necho "$MY_VAR|$INIT_ENV|$(pwd)|中文🚀"\necho "ERR_LINE" >&2\nfalse',
  });
  assert.equal(r2.code, 1);
  const out2 = await readFile(r2.logPath, 'utf8');
  assert.match(out2, /alpha\|from-init\|.*[\\/]workB\|中文🚀/);
  assert.match(out2, /ERR_LINE/);

  // Syntax error inside eval does not kill bash session and returns exit code 2
  const r3 = await sm.run({ session: 'bash', script: windows ? 'if (' : 'if true; then' });
  assert.equal(r3.code, windows ? 1 : 2);

  // Environment survives a failing command.
  const r4 = await sm.run({ session: 'bash', script: windows ? '"STILL=$env:MY_VAR"' : 'echo "STILL=$MY_VAR"; set | grep -E "^__wse_" || echo CLEAN_VARS' });
  assert.equal(r4.code, 0);
  const out4 = await readFile(r4.logPath, 'utf8');
  assert.match(out4, /STILL=alpha/);
  if (!windows) assert.match(out4, /CLEAN_VARS/);

  // Explicit exit terminates session process; next call cleanly recreates a fresh session
  const rExit = await sm.run({ session: 'bash', script: 'echo BYE_BASH; exit 7' });
  assert.equal(rExit.code, 7);
  assert.match(await readFile(rExit.logPath, 'utf8'), /BYE_BASH/);

  const rReborn = await sm.run({ session: 'bash', cwd: workA, script: windows ? 'if (!$env:MY_VAR) { "AFTER=unset|$pwd" }' : 'echo "AFTER=${MY_VAR:-unset}|$(pwd)"' });
  assert.equal(rReborn.code, 0);
  assert.match(await readFile(rReborn.logPath, 'utf8'), /AFTER=unset\|.*[\\/]workA/);
});

test('python session persists imports/state, catches SystemExit & tracebacks without dying, and isolates named sessions', async t => {
  const { dir, sm } = makeSession(t);

  const r1 = await sm.run({
    session: 'python:a',
    cwd: dir,
    script: 'import math\ncounter = 41\ndef bump():\n    global counter\n    counter += 1\n    return counter',
  });
  assert.equal(r1.code, 0);

  const r2 = await sm.run({ session: 'py:a', script: 'print(f"A={bump()}|pi={math.pi:.2f}")' });
  assert.equal(r2.code, 0);
  assert.equal((await readFile(r2.logPath, 'utf8')).trim(), 'A=42|pi=3.14');

  // Named session python:b is completely isolated from python:a
  const rb = await sm.run({ session: 'python:b', cwd: dir, script: 'counter = 900\nprint("B=" + str(counter))' });
  assert.equal(rb.code, 0);
  assert.equal((await readFile(rb.logPath, 'utf8')).trim(), 'B=900');

  // Runtime exception + SyntaxError print traceback, return code 1, and keep state alive
  const rErr = await sm.run({ session: 'python:a', script: 'raise ValueError("boom_py")' });
  assert.equal(rErr.code, 1);
  assert.match(await readFile(rErr.logPath, 'utf8'), /ValueError: boom_py/);

  const rSyntax = await sm.run({ session: 'python:a', script: 'def broken(:' });
  assert.equal(rSyntax.code, 1);
  assert.match(await readFile(rSyntax.logPath, 'utf8'), /SyntaxError/);

  // SystemExit records exact code without killing session
  const rSysExit = await sm.run({ session: 'python:a', script: 'import sys; print("BEFORE_EXIT"); sys.exit(4)' });
  assert.equal(rSysExit.code, 4);
  assert.match(await readFile(rSysExit.logPath, 'utf8'), /BEFORE_EXIT/);

  // Non-integer SystemExit writes message to stderr and sets code=1
  const rSysExitMsg = await sm.run({ session: 'python:a', script: 'import sys; sys.exit("custom_err")' });
  assert.equal(rSysExitMsg.code, 1);
  assert.match(await readFile(rSysExitMsg.logPath, 'utf8'), /custom_err/);

  const rAfter = await sm.run({ session: 'python:a', script: 'print("ALIVE=" + str(counter))' });
  assert.equal(rAfter.code, 0);
  assert.equal((await readFile(rAfter.logPath, 'utf8')).trim(), 'ALIVE=42');
});

test('node session persists bindings/require, handles sync/async/rejections, and recovers from process.exit', async t => {
  const { dir, sm } = makeSession(t);
  await writeFile(join(dir, 'helper.cjs'), 'module.exports = { tag: "REQ_OK" };\n', 'utf8');

  const r1 = await sm.run({
    session: 'node',
    cwd: dir,
    script: 'const x = 10; let y = 32; const h = require("./helper.cjs");',
  });
  assert.equal(r1.code, 0);

  const r2 = await sm.run({
    session: 'node',
    script: 'console.log(`${x + y}|${h.tag}`);',
  });
  assert.equal(r2.code, 0);
  assert.equal((await readFile(r2.logPath, 'utf8')).trim(), '42|REQ_OK');

  // Async Promise support
  const rAsync = await sm.run({
    session: 'node',
    script: '(async () => { await new Promise(r => setTimeout(r, 25)); y += 8; console.log("ASYNC=" + (x + y)); })()',
  });
  assert.equal(rAsync.code, 0);
  assert.equal((await readFile(rAsync.logPath, 'utf8')).trim(), 'ASYNC=50');

  // Sync error and async rejection print stack, return non-zero, and keep session alive
  const rThrow = await sm.run({ session: 'node', script: 'throw new Error("node_sync_err");' });
  assert.equal(rThrow.code, 1);
  assert.match(await readFile(rThrow.logPath, 'utf8'), /Error: node_sync_err/);

  const rRej = await sm.run({ session: 'node', script: 'Promise.reject(new Error("node_async_err"))' });
  assert.equal(rRej.code, 1);
  assert.match(await readFile(rRej.logPath, 'utf8'), /Error: node_async_err/);

  const rCode = await sm.run({ session: 'node', script: 'process.exitCode = 6; console.log("STILL=" + y);' });
  assert.equal(rCode.code, 6);
  assert.match(await readFile(rCode.logPath, 'utf8'), /STILL=40/);

  // Explicit process.exit kills node process and next call recreates fresh context
  const rDead = await sm.run({ session: 'node', script: 'console.log("DYING"); process.exit(5);' });
  assert.equal(rDead.code, 5);
  assert.match(await readFile(rDead.logPath, 'utf8'), /DYING/);

  const rFresh = await sm.run({ session: 'node', cwd: dir, script: 'console.log(typeof y);' });
  assert.equal(rFresh.code, 0);
  assert.equal((await readFile(rFresh.logPath, 'utf8')).trim(), 'undefined');
});

test('concurrent calls on the same session serialize cleanly without cross-talk', async t => {
  const { dir, sm } = makeSession(t);

  const results = await Promise.all([
    sm.run({ session: 'python', cwd: dir, script: 'import time; time.sleep(0.06); seq = [1]; print("ONE")' }),
    sm.run({ session: 'python', cwd: dir, script: 'seq.append(2); print("TWO:" + str(seq))' }),
    sm.run({ session: 'python', cwd: dir, script: 'seq.append(3); print("THREE:" + str(seq))' }),
  ]);
  assert.deepEqual(results.map(r => r.code), [0, 0, 0]);
  assert.equal((await readFile(results[0].logPath, 'utf8')).trim(), 'ONE');
  assert.equal((await readFile(results[1].logPath, 'utf8')).trim(), 'TWO:[1, 2]');
  assert.equal((await readFile(results[2].logPath, 'utf8')).trim(), 'THREE:[1, 2, 3]');
});

test('concurrent queued rebuild marks rebuilt command newSession=true and keeps session tracked', async t => {
  const { dir, sm } = makeSession(t);
  const dirA = join(dir, 'a');
  const dirB = join(dir, 'b');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });

  const [r1, r2, r3] = await Promise.all([
    sm.run({ session: 'bash:reborn-q', cwd: dirA, script: 'echo FIRST; exit 4', loginShell: false }),
    sm.run({ session: 'bash:reborn-q', cwd: dirB, script: windows ? '$REBORN_VAR="ok"; $pwd.Path' : 'export REBORN_VAR=ok; pwd', loginShell: false }),
    sm.run({ session: 'bash:reborn-q', cwd: dirA, script: 'echo "$REBORN_VAR"', loginShell: false }),
  ]);
  assert.equal(r1.code, 4);
  assert.equal(r1.newSession, true);
  assert.equal(r2.code, 0);
  assert.equal(r2.newSession, true);
  assert.equal(r2.diagnostic, undefined);
  assert.equal(await realpath((await readFile(r2.logPath, 'utf8')).trim()), await realpath(dirB));
  assert.equal(r3.code, 0);
  assert.equal(r3.newSession, false);
  assert.match(r3.diagnostic ?? '', /passed cwd=.*[\\/]a was ignored/);
  assert.equal((await readFile(r3.logPath, 'utf8')).trim(), 'ok');

  const r4 = await sm.run({ session: 'bash:reborn-q', script: 'echo "${REBORN_VAR}:4"', loginShell: false });
  assert.equal(r4.newSession, false);
  assert.equal((await readFile(r4.logPath, 'utf8')).trim(), 'ok:4');
});

test('background session commands support input(), until wait, tail, timeout, maxLogBytes, cancel, and zero-residue dispose()', async t => {
  const events = [];
  const { dir, sm } = makeSession(t, e => events.push(e));

  // 1) Interactive Python prompt: wait expires -> background -> input() -> waiter suppresses duplicate event
  const bg = await sm.run({
    session: 'python:interactive',
    cwd: dir,
    waitSec: 0.04,
    script: 'import time\nprint("READY_PROMPT", flush=True)\nname = input()\nprint("GREET=" + name, flush=True)\n',
  });
  assert.equal(bg.status, 'running');
  assert.ok(bg.pid > 0);
  assert.equal(sm.listSessions().length, 1);

  const matched = await sm.wait(bg.id, { waitSec: 5, until: 'READY_PROMPT' });
  assert.equal(matched.matched, true);
  assert.equal(matched.matchedLine, 'READY_PROMPT');

  const afterIn = await sm.input(bg.id, 'Alice', { waitSec: 5 });
  assert.equal(afterIn.status, 'done');
  assert.equal(afterIn.code, 0);
  const tailOut = await sm.tail(bg.id, 10);
  assert.match(tailOut.output, /GREET=Alice/);
  assert.equal(events.length, 0);

  // G4: unawaited background session command fires enriched completion event
  const bgAuto = await sm.run({
    session: 'python:interactive',
    cwd: dir,
    waitSec: 0,
    script: 'import time\ntime.sleep(0.08)\nprint("SESS_BG_AUTO", flush=True)\n',
  });
  for (let i = 0; i < 40 && events.length === 0; i++) await sleep(20);
  assert.equal(events.length, 1);
  assert.equal(events[0].id, bgAuto.id);
  assert.equal(events[0].session, 'python:interactive');
  assert.ok(events[0].logPath);
  // 2) maxLogBytes hard cap kills session and auto-recovers next run
  const flood = await sm.run({
    session: 'python:interactive',
    cwd: dir,
    maxLogBytes: 1024,
    timeoutMs: 5000,
    script: 'while True:\n    print("X" * 512, flush=True)',
  });
  assert.equal(flood.logLimitExceeded, true);
  assert.equal(flood.reason, 'log_limit_exceeded');

  const recovered = await sm.run({ session: 'python:interactive', cwd: dir, script: 'print("RECOVERED")' });
  assert.equal(recovered.code, 0);
  assert.equal((await readFile(recovered.logPath, 'utf8')).trim(), 'RECOVERED');

  // 3) Timeout kills hung session and cleans up
  const timedOut = await sm.run({ session: 'node', cwd: dir, timeoutMs: 80, script: 'new Promise(() => {})' });
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(timedOut.signal, 'SIGKILL');

  // 4) Spawn sessions across all 3 languages (including a bash child process) and verify zero residual processes after dispose()
  const bashBg = await sm.run({ session: 'bash:bg', cwd: dir, waitSec: 0, script: 'sleep 30', loginShell: false });
  await sm.run({ session: 'node:keep', cwd: dir, script: 'globalThis.z = 1;' });
  const pids = sm.listSessions().map(s => s.pid);
  assert.ok(pids.includes(bashBg.pid));
  assert.ok(pids.length >= 3);

  await sm.dispose();
  await sleep(30);

  for (const pid of pids) {
    assert.equal(isPidGone(pid), true, `expected pid ${pid} to be gone after dispose()`);
  }
  assert.deepEqual(sm.listSessions(), []);
  assert.equal(process.getActiveResourcesInfo().includes('ProcessWrap'), false);
});

test('standard pipes drain both streams before a new session command, even with split UTF-8 and no final newline', async t => {
  const { sm } = makeSession(t);
  for (const [session, script, next] of [
    ['node', 'process.stderr.write("错".repeat(30000)); process.stdout.write("尾")', 'console.log("next")'],
    ['python', 'import sys; sys.stderr.write("错" * 30000); sys.stdout.write("尾")', 'print("next")'],
  ]) {
    const first = await sm.run({ session, script, timeoutMs: 10000 });
    const second = await sm.run({ session, script: next, timeoutMs: 10000 });
    const text = await readFile(first.logPath, 'utf8');
    assert.equal(text.replace('尾', ''), '错'.repeat(30000));
    assert.equal((await readFile(second.logPath, 'utf8')).trim(), 'next');
    assert.equal(second.newSession, false);
  }
});

test('PowerShell flushes formatted objects, preserves native exit codes, and accepts UTF-8 input', async t => {
  const { dir, sm } = makeSession(t);
  const run = script => sm.run({ session: 'powershell', cwd: dir, script, timeoutMs: 15000 });
  let first;
  try { first = await run('$n = 42\n[pscustomobject]@{ Answer = $n }'); }
  catch (error) {
    if (windows || error.code !== 'ENOENT') throw error;
    // PowerShell is optional on POSIX. A missing executable must release the session.
    await sm.dispose();
    assert.deepEqual(sm.listSessions(), []);
    return;
  }
  assert.equal(first.code, 0);
  const output = await readFile(first.logPath, 'utf8');
  assert.match(output, /Answer[\s\S]*42/);
  assert.doesNotMatch(output, /CLIXML|<Objs|<PR>/);
  const failed = await run('Write-Progress -Activity "test" -Status "working"; throw "real-error"');
  assert.equal(failed.code, 1);
  assert.equal((await readFile(failed.logPath, 'utf8')).trim(), 'real-error');
  const second = await run('node -e "process.exit(8)"');
  assert.equal(second.code, 8);
  assert.equal((await readFile(second.logPath, 'utf8')).trim(), '');
  const bg = await sm.run({
    session: 'pwsh', script: '"READY"; $line = [Console]::ReadLine(); "$line|$n"', waitSec: 0, timeoutMs: 10000,
  });
  assert.equal((await sm.wait(bg.id, { until: 'READY', waitSec: 5 })).matched, true);
  assert.equal((await sm.input(bg.id, '中文', { waitSec: 5 })).code, 0);
  assert.match(await readFile(bg.logPath, 'utf8'), /中文\|42/);
});

test('dispose joins a concurrent cancellation after the session leaves the name map', async t => {
  const { dir, sm } = makeSession(t);
  const job = await sm.run({ session: 'node', cwd: dir, script: 'new Promise(() => {})', waitSec: 0 });
  const cancel = sm.cancel(job.id);
  await sm.dispose();
  assert.equal(isPidGone(job.pid), true);
  assert.equal((await cancel).status, 'cancelled');
  await rm(dir, { recursive: true });
});
