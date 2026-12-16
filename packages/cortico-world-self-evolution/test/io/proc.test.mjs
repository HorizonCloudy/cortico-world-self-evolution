import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  buildChildEnv, cleanupSystemdService, inspectSystemdService,
  isSensitiveEnvKey, probeSystemdService, readLogView, runProcess,
} from '../../src/io/proc.mjs';
import { node, delayed } from '../commands.mjs';

const execFileAsync = promisify(execFile);

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wse-proc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('runProcess writes stdout+stderr directly to logPath and resolves immediately despite orphan holding fds', async t => {
  const dir = makeTempDir(t);
  const logPath = join(dir, 'orphan.log');
  const pidFile = join(dir, 'bg.pid');

  const t0 = performance.now();
  const proc = await runProcess({
    ...node(`
      const child = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'],
        { stdio: 'inherit', windowsHide: true });
      require('fs').writeFileSync(process.argv[1], String(child.pid));
      child.unref();
      console.log('main-out');
      console.error('main-err');
    `, pidFile),
    logPath,
    useScope: false,
  });
  const res = await proc.done;
  const elapsed = performance.now() - t0;
  const bgPid = Number(await readFile(pidFile, 'utf8'));
  try { process.kill(bgPid, 'SIGKILL'); } catch { /* already gone */ }

  assert.equal(res.code, 0);
  assert.equal(res.logLimitExceeded, false);
  assert.ok(elapsed < 3000, `expected immediate exit without waiting for sleep 30, took ${elapsed}ms`);
  const content = await readFile(logPath, 'utf8');
  assert.match(content, /main-out/);
  assert.match(content, /main-err/);
  assert.equal(proc.getLogSize(), Buffer.byteLength(content));
});

test('runProcess feeds stdin verbatim to Node and supports systemd-run scope and fallback', async t => {
  const dir = makeTempDir(t);
  const payload = 'console.log("LINE1:$HOME|ok|42")\n';

  const fallback = await runProcess({
    command: process.execPath, args: ['-'],
    stdin: payload,
    logPath: join(dir, 'fallback.log'),
    systemdBin: 'nonexistent-systemd-run-xyz',
  });
  const fbRes = await fallback.done;
  assert.equal(fbRes.code, 0);
  assert.equal(fbRes.scoped, false);
  assert.equal((await readFile(fbRes.logPath, 'utf8')).trim(), 'LINE1:$HOME|ok|42');

  if (await probeSystemdService()) {
    const scPidFile = join(dir, 'sc-bg.pid');
    t.after(async () => {
      const bgPid = Number((await readFile(scPidFile, 'utf8').catch(() => '')).trim());
      if (bgPid > 0) { try { process.kill(bgPid, 'SIGKILL'); } catch { /* already gone */ } }
    });
    const scoped = await runProcess({
      script: `sleep 30 & echo $! > "${scPidFile}"; echo "SCOPED_OK"`,
      logPath: join(dir, 'scoped.log'),
      useScope: true,
    });
    assert.equal(scoped.backend, 'systemd-service');
    assert.match(scoped.unit ?? '', /^wse-.*\.service$/);
    const scRes = await scoped.done;
    assert.equal(scRes.code, 0);
    assert.equal(scRes.scoped, true);
    assert.equal(scRes.backend, 'systemd-service');
    assert.match(await readFile(scRes.logPath, 'utf8'), /SCOPED_OK/);
    // Orphan child in control-group is killed and unit is cleaned up after finish
    const bgPid = Number((await readFile(scPidFile, 'utf8')).trim());
    assert.throws(() => process.kill(bgPid, 0), /ESRCH/);
    const afterInfo = await inspectSystemdService(scoped.unit);
    assert.equal(afterInfo?.state, 'missing');

    // Non-empty stdin (0o600 temp file cleaned after exit) and multiline/special env via --setenv
    const svcStdinProc = await runProcess({
      script: 'python3 -',
      stdin: 'import os, sys\nprint("NL=" + repr(os.environ["NL_VAR"]) + "|SPEC=" + os.environ["SPEC_VAR"])\n',
      env: { NL_VAR: 'line1\nline2', SPEC_VAR: '%i$HOME' },
      logPath: join(dir, 'svc-stdin.log'),
      jobId: 'stdin1',
      useScope: true,
    });
    const stdinFileSt = await stat(join(dir, '.stdin-stdin1')).catch(() => null);
    if (stdinFileSt) assert.equal(stdinFileSt.mode & 0o777, 0o600);
    const svcStdinRes = await svcStdinProc.done;
    assert.equal(svcStdinRes.code, 0);
    assert.match(await readFile(svcStdinRes.logPath, 'utf8'), /NL='line1\\nline2'\|SPEC=%i\$HOME/);
    assert.equal((await readdir(dir)).some(n => n.startsWith('.stdin-')), false);

    // maxLogBytes cap enforced on transient systemd service
    const floodSvc = await runProcess({
      script: 'python3 -c "import sys, time\nwhile True:\n  sys.stdout.write(\'Y\'*1024+\'\\n\')\n  sys.stdout.flush()\n  time.sleep(0.01)"',
      logPath: join(dir, 'svc-flood.log'),
      maxLogBytes: 2048,
      timeoutMs: 5000,
      useScope: true,
    });
    const floodRes = await floodSvc.done;
    assert.equal(floodRes.logLimitExceeded, true);
    assert.equal(floodRes.reason, 'log_limit_exceeded');
    assert.equal((await inspectSystemdService(floodSvc.unit))?.state, 'missing');

    // Cancel stops control group and cleans unit
    const toKill = await runProcess({ script: 'sleep 30', logPath: join(dir, 'kill-scoped.log'), useScope: true });
    await toKill.cancel('aborted');
    const killRes = await toKill.done;
    assert.equal(killRes.reason, 'aborted');
    await cleanupSystemdService(toKill.unit);
    assert.equal((await inspectSystemdService(toKill.unit))?.state, 'missing');
  }
});

test('runProcess enforces maxLogBytes hard cap by killing process tree and marking logLimitExceeded', async t => {
  const dir = makeTempDir(t);
  const logPath = join(dir, 'flood.log');

  const proc = await runProcess({
    ...node('setInterval(() => console.log("X".repeat(1024)), 20)'),
    logPath,
    maxLogBytes: 2048,
    timeoutMs: 5000,
    useScope: false,
  });
  const res = await proc.done;

  assert.equal(res.logLimitExceeded, true);
  assert.equal(res.reason, 'log_limit_exceeded');
  assert.match(res.diagnostic ?? '', /maxLogBytes/);
  assert.ok(res.logBytes < 256 * 1024, `process should be killed early, wrote ${res.logBytes} bytes`);
});

test('runProcess supports timeoutMs, cancel(), and AbortSignal', async t => {
  const dir = makeTempDir(t);

  const pTimeout = await runProcess({
    ...delayed(10000, ''),
    logPath: join(dir, 'timeout.log'),
    timeoutMs: 80,
    useScope: false,
  });
  const rTimeout = await pTimeout.done;
  assert.equal(rTimeout.reason, 'timeout');
  assert.equal(rTimeout.signal, 'SIGKILL');

  const ac = new AbortController();
  const pAbort = await runProcess({
    ...delayed(10000, ''),
    logPath: join(dir, 'abort.log'),
    signal: ac.signal,
    useScope: false,
  });
  setTimeout(() => ac.abort(), 50);
  const rAbort = await pAbort.done;
  assert.equal(rAbort.reason, 'aborted');
  assert.equal(rAbort.signal, 'SIGKILL');
});

test('readLogView trims head+tail within maxBytes for small and large (>256KB) logs', async t => {
  const dir = makeTempDir(t);

  const smallLog = join(dir, 'small.log');
  await writeFile(smallLog, Array.from({ length: 40 }, (_, i) => `row-${i}-${'a'.repeat(20)}`).join('\n'), 'utf8');
  const smallView = await readLogView(smallLog, 220);
  assert.equal(smallView.truncated, true);
  assert.ok(smallView.bytes <= 220);
  assert.match(smallView.text, /row-0/);
  assert.match(smallView.text, /row-39/);

  const bigLog = join(dir, 'big.log');
  const chunk = 'HEAD_START\n' + 'M'.repeat(300 * 1024) + '\nTAIL_END\n';
  await writeFile(bigLog, chunk, 'utf8');
  const bigView = await readLogView(bigLog, 256);
  assert.equal(bigView.truncated, true);
  assert.equal(bigView.totalBytes, Buffer.byteLength(chunk));
  assert.ok(bigView.bytes <= 256);
  assert.match(bigView.text, /HEAD_START/);
  assert.match(bigView.text, /TAIL_END/);
  assert.match(bigView.text, /bytes omitted/);

  const missing = await readLogView(join(dir, 'missing.log'), 256);
  assert.deepEqual(missing, { text: '', truncated: false, bytes: 0, totalBytes: 0 });

  const nanView = await readLogView(smallLog, NaN);
  assert.deepEqual(nanView, { text: '', truncated: true, bytes: 0, totalBytes: (await readFile(smallLog)).byteLength });
  const zeroView = await readLogView(smallLog, 0);
  assert.deepEqual(zeroView, { text: '', truncated: true, bytes: 0, totalBytes: (await readFile(smallLog)).byteLength });
  const negView = await readLogView(smallLog, -10);
  assert.deepEqual(negView, { text: '', truncated: true, bytes: 0, totalBytes: (await readFile(smallLog)).byteLength });

  const emptyLog = join(dir, 'empty.log');
  await writeFile(emptyLog, '', 'utf8');
  assert.deepEqual(await readLogView(emptyLog, NaN), { text: '', truncated: false, bytes: 0, totalBytes: 0 });
});

test('systemd-run forwards only whitelisted base env and explicit env without leaking host secrets', async t => {
  if (!(await probeSystemdService())) return;
  const dir = makeTempDir(t);
  const logPath = join(dir, 'env-filter.log');
  const prevSecret = process.env.WSE_TEST_SECRET_KEY;
  const prevXdg = process.env.XDG_WSE_TEST;
  process.env.WSE_TEST_SECRET_KEY = 'super-secret-xyz';
  process.env.XDG_WSE_TEST = 'xdg-ok';
  t.after(() => {
    if (prevSecret === undefined) delete process.env.WSE_TEST_SECRET_KEY;
    else process.env.WSE_TEST_SECRET_KEY = prevSecret;
    if (prevXdg === undefined) delete process.env.XDG_WSE_TEST;
    else process.env.XDG_WSE_TEST = prevXdg;
  });

  const proc = await runProcess({
    script: 'python3 -c "import os, time; print(\'PATH=\' + str(bool(os.environ.get(\'PATH\'))), flush=True); print(\'XDG=\' + os.environ.get(\'XDG_WSE_TEST\', \'\'), flush=True); print(\'EXP=\' + repr(os.environ.get(\'EXPLICIT_TOKEN\')), flush=True); print(\'SEC=\' + str(\'WSE_TEST_SECRET_KEY\' in os.environ), flush=True); time.sleep(20)"',
    env: { EXPLICIT_TOKEN: 'line1\nline2%i$HOME' },
    logPath,
    useScope: true,
  });
  t.after(() => cleanupSystemdService(proc.unit));

  const { stdout: showEnv } = await execFileAsync('systemctl', ['--user', 'show', proc.unit, '-p', 'Environment']);
  assert.equal(showEnv.includes('WSE_TEST_SECRET_KEY'), false);
  assert.equal(showEnv.includes('super-secret-xyz'), false);
  assert.match(showEnv, /PATH=/);
  assert.match(showEnv, /XDG_WSE_TEST=xdg-ok/);
  assert.match(showEnv, /EXPLICIT_TOKEN=/);

  let log = '';
  for (let i = 0; i < 40; i++) {
    log = await readFile(logPath, 'utf8').catch(() => '');
    if (log.includes('SEC=')) break;
    await sleep(25);
  }
  assert.match(log, /PATH=True/);
  assert.match(log, /XDG=xdg-ok/);
  assert.match(log, /EXP='line1\\nline2%i\$HOME'/);
  assert.match(log, /SEC=False/);

  await proc.cancel('aborted');
  await proc.done;
  await cleanupSystemdService(proc.unit);
  assert.equal((await inspectSystemdService(proc.unit))?.state, 'missing');
});

test('readLogView falls back to gb18030 when UTF-8 replacement ratio >2% and keeps clean UTF-8 untouched', async t => {
  const dir = makeTempDir(t);
  const gbkLog = join(dir, 'win-gbk.log');
  await writeFile(gbkLog, Buffer.from('b4edcef3a3bad5d2b2bbb5bdd6b8b6a8b5c4cec4bcfec2b7beb6a3acb1e0d2ebcaa7b0dca3a10ab5dab6fed0d0a3bad6d0cec4c8d5d6beb2e2cad4d5fdb3a3cfd4cabe0a', 'hex'));

  const view = await readLogView(gbkLog, 4096);
  assert.equal(view.encoding, 'gb18030');
  assert.match(view.text, /找不到指定的文件路径/);
  assert.match(view.text, /中文日志测试正常显示/);
  assert.equal(view.text.includes('\uFFFD'), false);

  const utf8Log = join(dir, 'clean-utf8.log');
  await writeFile(utf8Log, '正常中文 UTF-8 日志\n', 'utf8');
  const utf8View = await readLogView(utf8Log, 4096);
  assert.equal(utf8View.encoding, undefined);
  assert.match(utf8View.text, /正常中文 UTF-8 日志/);
});

test('buildChildEnv strips blacklisted credential keys on non-systemd path while keeping dev/Windows vars and explicit env overrides', async t => {
  const fixtureHome = makeTempDir(t);
  const baseEnv = {
    PATH: '/usr/bin',
    HOME: fixtureHome,
    USER: 'dev',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C.UTF-8',
    NODE_ENV: 'test',
    NODE_OPTIONS: '--max-old-space-size=512',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'localhost,127.0.0.1',
    SystemRoot: 'C:\\Windows',
    PATHEXT: '.COM;.EXE;.BAT',
    COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
    TOKENIZERS_PARALLELISM: 'false',
    PUBLIC_KEY: 'ssh-ed25519-pub',
    // Sensitive keys across cases and patterns
    ANTHROPIC_API_KEY: 'sk-ant-secret',
    ANTHROPIC_BASE_URL: 'https://proxy.example.invalid',
    OPENAI_API_KEY: 'sk-openai-secret',
    OPENAI_ORG_ID: 'org-secret',
    GEMINI_API_KEY: 'gem-secret',
    NPM_TOKEN: 'npm-secret',
    GH_TOKEN: 'gh-secret',
    GITHUB_TOKEN: 'github-secret',
    github_token: 'lowercase-secret',
    DB_PASSWORD: 'pw-secret',
    PgPassword: 'pg-secret',
    SSH_PRIVATE_KEY: 'priv-key-secret',
    APP_SECRET: 'app-secret',
    WSE_TEST_SECRET_KEY: 'wse-secret',
    MY_CUSTOM_API_KEY: 'custom-api-secret',
  };

  const childEnv = buildChildEnv(baseEnv, {
    GITHUB_TOKEN: 'explicit-gh-override',
    CUSTOM_PASS_THROUGH: 'hello',
    NODE_ENV: undefined,
  }, '/tmp/state-test');

  // Sensitive inherited keys are stripped
  for (const stripped of [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_ORG_ID',
    'GEMINI_API_KEY', 'NPM_TOKEN', 'GH_TOKEN', 'github_token',
    'DB_PASSWORD', 'PgPassword', 'SSH_PRIVATE_KEY', 'APP_SECRET',
    'WSE_TEST_SECRET_KEY', 'MY_CUSTOM_API_KEY',
  ]) {
    assert.equal(Object.hasOwn(childEnv, stripped), false, `expected ${stripped} to be stripped`);
  }

  // Regular dev, proxy, Node, and Windows variables are preserved
  for (const [k, v] of [
    ['HOME', fixtureHome], ['USER', 'dev'], ['LANG', 'en_US.UTF-8'], ['LC_ALL', 'C.UTF-8'],
    ['NODE_OPTIONS', '--max-old-space-size=512'], ['HTTP_PROXY', 'http://127.0.0.1:7890'],
    ['HTTPS_PROXY', 'http://127.0.0.1:7890'], ['NO_PROXY', 'localhost,127.0.0.1'],
    ['SystemRoot', 'C:\\Windows'], ['PATHEXT', '.COM;.EXE;.BAT'],
    ['COMSPEC', 'C:\\Windows\\System32\\cmd.exe'], ['TOKENIZERS_PARALLELISM', 'false'],
    ['PUBLIC_KEY', 'ssh-ed25519-pub'], ['WSE_STATE_DIR', '/tmp/state-test'],
    ['GITHUB_TOKEN', 'explicit-gh-override'], ['CUSTOM_PASS_THROUGH', 'hello'],
  ]) {
    assert.equal(childEnv[k], v, `expected ${k} to be preserved`);
  }
  assert.equal(Object.hasOwn(childEnv, 'NODE_ENV'), false);
  assert.equal(isSensitiveEnvKey('GITHUB_TOKEN'), true);
  assert.equal(isSensitiveEnvKey('SystemRoot'), false);

  // End-to-end non-systemd spawn inherits filtered process.env and preserves explicit env
  const dir = makeTempDir(t);
  const origGh = process.env.GH_TOKEN;
  const origOpenAi = process.env.OPENAI_API_KEY;
  const origKeep = process.env.WSE_TEST_DEV_FLAG;
  process.env.GH_TOKEN = 'host-gh-leak-test';
  process.env.OPENAI_API_KEY = 'host-openai-leak-test';
  process.env.WSE_TEST_DEV_FLAG = 'dev-ok';
  t.after(() => {
    if (origGh === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = origGh;
    if (origOpenAi === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = origOpenAi;
    if (origKeep === undefined) delete process.env.WSE_TEST_DEV_FLAG; else process.env.WSE_TEST_DEV_FLAG = origKeep;
  });

  const proc = await runProcess({
    ...node('console.log("GH=" + (process.env.GH_TOKEN || "STRIPPED"), "OAI=" + process.env.OPENAI_API_KEY, "DEV=" + process.env.WSE_TEST_DEV_FLAG)'),
    env: { OPENAI_API_KEY: 'explicit-openai-ok' },
    logPath: join(dir, 'non-systemd-env.log'),
    useScope: false,
  });
  const res = await proc.done;
  assert.equal(res.code, 0);
  const out = await readFile(res.logPath, 'utf8');
  assert.match(out, /GH=STRIPPED/);
  assert.match(out, /OAI=explicit-openai-ok/);
  assert.match(out, /DEV=dev-ok/);
});

test('Windows shell uses hidden-friendly UTF-8 PowerShell arguments with lossless script encoding', async t => {
  const { shellSpec, taskkillArgs } = await import('../../src/io/platform.mjs');
  const dir = makeTempDir(t);
  const script = '$s = "单引号\' and spaces"\r\nWrite-Output $s\n';
  const { bin, args } = shellSpec(script, true, dir, 'win32');
  assert.equal(bin, 'powershell.exe');
  assert.deepEqual(args.slice(0, 4), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass']);
  assert.equal(args.at(-2), '-Command');
  assert.ok(!args.includes('-EncodedCommand'));
  const payload = args.at(-1).match(/FromBase64String\('([^']+)'\)/)[1];
  const decoded = Buffer.from(payload, 'base64').toString('utf16le');
  assert.ok(decoded.startsWith("$ProgressPreference = 'SilentlyContinue'"));
  assert.ok(decoded.endsWith(script));
  assert.match(decoded, /\$OutputEncoding = \[System.Text.UTF8Encoding\]::new\(\$false\)/);
  assert.match(decoded, /\[Console\]::OutputEncoding = \$OutputEncoding/);
  await writeFile(join(dir, 'pwsh.exe'), '');
  const modern = shellSpec(script, true, dir, 'win32');
  assert.equal(modern.bin, 'pwsh.exe');
  assert.equal(modern.args.at(-2), '-EncodedCommand');
  assert.equal(Buffer.from(modern.args.at(-1), 'base64').toString('utf16le'), decoded);
  const long = shellSpec(script.repeat(500), false, dir, 'win32');
  assert.ok(long.fileSource.startsWith("\uFEFF$ProgressPreference = 'SilentlyContinue'"));
  assert.ok(long.fileSource.endsWith(script.repeat(500)));
  assert.deepEqual(taskkillArgs(4321), ['/PID', '4321', '/T', '/F']);
  assert.deepEqual(shellSpec(script, false, '', 'darwin').args, ['-c', script]);
});

test('direct command preserves empty, quoted, multiline and Windows path arguments and stdin', async t => {
  const args = ['', 'path with spaces', "a'b", 'a"b', '$env:HOME', 'C:\\foo\\', '第一行\n第二行'];
  const proc = await runProcess({
    ...node('console.log(JSON.stringify([...process.argv.slice(1),require("fs").readFileSync(0,"utf8")]))', ...args),
    stdin: 'a\r\nb', logPath: join(makeTempDir(t), 'raw.log'), useScope: false,
  });
  assert.equal((await proc.done).code, 0);
  assert.deepEqual(JSON.parse(await readFile(proc.logPath, 'utf8')), [...args, 'a\r\nb']);
});

test('cancel terminates a live child and grandchild and releases the log', async t => {
  const proc = await runProcess({
    ...node(`
      const sub = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'],
        { stdio: 'ignore', windowsHide: true });
      console.log(sub.pid);
    `),
    logPath: join(makeTempDir(t), 'tree.log'), useScope: false,
  });
  const alive = pid => {
    try { process.kill(pid, 0); return true; }
    catch (err) { return err.code !== 'ESRCH'; }
  };
  let pid;
  try {
    for (let i = 0; i < 200 && !pid; i++) {
      await sleep(20);
      pid = Number((await readFile(proc.logPath, 'utf8')).trim());
    }
    assert.ok(pid > 0 && alive(pid));
  } finally {
    await proc.cancel();
    await proc.done;
  }
  assert.equal((await proc.done).reason, 'aborted');
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(20);
  assert.equal(alive(pid), false);
  assert.equal(alive(proc.pid), false);
  await rm(proc.logPath);
});
