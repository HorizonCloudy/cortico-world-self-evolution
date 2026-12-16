import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { DEFAULT_MAX_LOG_BYTES, DEFAULT_WAIT_SEC, defaults, legacyConfigKeys, parseConfig } from '../../src/config.mjs';
import { cleanupSystemdService, probeSystemdService } from '../../src/io/proc.mjs';
import { describeWorkspaceTools, getWorkspaceSpecs } from '../../src/specs.mjs';
import { workspaceSearch } from '../../src/tools/search.mjs';
import worldDef, { createWorld } from '../../src/world.mjs';
import { delayed } from '../commands.mjs';

function makeEnv(t) {
  const base = mkdtempSync(join(tmpdir(), 'w-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const rootDir = join(base, 'ws');
  const stateDir = join(base, 'state');
  const envDir = join(base, 'bot');
  return { base, rootDir, stateDir, envDir };
}

test('specs.mjs exposes 31 top-level params, 42000 read cap, and zero gateway leak flags', async () => {
  const specs = getWorkspaceSpecs();
  assert.deepEqual(
    specs.map(s => s.name),
    ['workspace_read', 'workspace_edit', 'workspace_write', 'workspace_search', 'workspace_run', 'workspace_job'],
  );

  const totalTopParams = specs.reduce((sum, s) => sum + Object.keys(s.parameters.properties ?? {}).length, 0);
  assert.equal(totalTopParams, 31);
  const edit = specs.find(s => s.name === 'workspace_edit').parameters;
  assert.equal(edit.properties.version.type, 'string');
  assert.deepEqual(edit.required, ['path', 'edits']);

  const runSpec = specs.find(s => s.name === 'workspace_run');
  const jobSpec = specs.find(s => s.name === 'workspace_job');
  assert.ok(runSpec.parameters.properties.session);
  assert.ok(jobSpec.parameters.properties.input);
  assert.deepEqual(jobSpec.parameters.properties.action.enum, ['wait', 'tail', 'cancel', 'list', 'input']);

  const readSpec = specs.find(s => s.name === 'workspace_read');
  assert.equal(readSpec.maxResultChars, 42_000);
  assert.match(readSpec.description, /#fn/);
  assert.match(readSpec.description, /#symbol/);
  // budget description must not list concrete default byte numbers
  assert.doesNotMatch(readSpec.parameters.properties.budget.description, /12000|32000/);

  const serialized = JSON.stringify(specs);
  const rawSpecsSrc = await readFile(new URL('../../src/specs.mjs', import.meta.url), 'utf8');
  for (const forbidden of ['preserveLiteralVert', 'preserveMarkdownLinks', 'laneId', 'overwrite', 'bestEffort', 'ignoreError']) {
    assert.equal(serialized.includes(forbidden), false, `serialized specs must not include ${forbidden}`);
    assert.equal(rawSpecsSrc.includes(forbidden), false, `specs.mjs must not include ${forbidden}`);
  }

  assert.equal(defaults().enabled, false);
  assert.equal(worldDef.id, 'workspace');
  assert.deepEqual(describeWorkspaceTools().map(t => t.name), specs.map(s => s.name));
});

test('ENV_PROMPT.md renders <=400c without SKILL.md instruction and parseConfig parses once at startup', async t => {
  const { rootDir, stateDir, envDir } = makeEnv(t);
  await mkdir(rootDir, { recursive: true });
  await mkdir(envDir, { recursive: true });

  const cfg = parseConfig({ rootDir, stateDir, envDir });
  assert.equal(cfg.withHash, true);
  assert.equal(cfg.strictCritical, true);
  assert.equal(cfg.maxLogBytes, DEFAULT_MAX_LOG_BYTES);
  assert.equal(cfg.defaultWaitSec, DEFAULT_WAIT_SEC);
  assert.equal(DEFAULT_WAIT_SEC, 10);
  assert.equal(parseConfig({ rootDir, stateDir, envDir, cfg: { strictCritical: false } }).strictCritical, false);

  const world = createWorld({ rootDir, stateDir, envDir });
  t.after(() => world.stop());

  assert.deepEqual(world.envPromptVars(), { 'workspace.root': rootDir, 'workspace.shell': process.platform === 'win32' ? 'PowerShell' : 'bash', 'workspace.syntaxHint': '' });
  const rendered = world.renderEnvPrompt();
  assert.ok(rendered.length <= 400, `ENV_PROMPT too long: ${rendered.length} chars`);
  assert.ok(rendered.includes(rootDir));
  assert.ok(rendered.includes(world.envPromptVars()['workspace.shell']));
  assert.match(rendered, /Linux.*systemd.*useScope/);
  assert.equal(rendered.includes('{{'), false, 'no unresolved template placeholders');
  assert.equal(/SKILL\.md|skillNote/i.test(rendered), false, 'must not force reading SKILL.md');
  assert.equal(rendered.includes('stdin'), false, 'ENV_PROMPT must drop 0/5 stdin hint');
  assert.match(rendered, /结束会自动唤醒你/);
  assert.match(rendered, /传输中受损/);

  // FLU-12: native non-Robin provider omits transport-corruption attribution
  const nativeWorld = createWorld({ rootDir, stateDir, envDir, provider: 'anthropic-native' });
  t.after(() => nativeWorld.stop());
  const nativeRendered = nativeWorld.renderEnvPrompt();
  assert.equal(nativeRendered.includes('传输中受损'), false);
  assert.match(nativeRendered, /立即按行号修复/);

  const hostModelWorld = createWorld({ rootDir, stateDir, envDir });
  t.after(() => hostModelWorld.stop());
  await hostModelWorld.start({ modelFacts: { model: () => 'claude-sonnet-4' } });
  assert.equal(hostModelWorld.renderEnvPrompt().includes('传输中受损'), false);

  const webUi = world.webUi('zh');
  assert.equal(webUi.promptDocs[0].role, 'envPrompt');
  assert.equal(webUi.promptDocs[0].vars.length, 3);
  // Cortico WorldContext shape with defaults() (empty string root/stateDir) must construct cleanly
  const defWorld = worldDef.create({ cfg: defaults(), botDir: envDir, dataDir: stateDir, repoRoot: rootDir });
  t.after(() => defWorld.stop());
  assert.equal(defWorld.config.rootDir, join(stateDir, 'workspace'));
  assert.equal(defWorld.config.stateDir, join(stateDir, 'wse-state'));

  // Cortico WorldContext shape with disabled execute filters run/job specs
  const roCfg = parseConfig({ cfg: { root: rootDir, allowExecute: false }, botDir: envDir, dataDir: stateDir });
  assert.deepEqual(getWorkspaceSpecs(roCfg).map(s => s.name), ['workspace_read', 'workspace_edit', 'workspace_write', 'workspace_search']);
});

test('a read-only repo defaults to a usable data workspace and explicit roots still win', async t => {
  const { rootDir: repoRoot, stateDir: dataDir, envDir: botDir } = makeEnv(t);
  await mkdir(repoRoot, { mode: 0o555 });
  await mkdir(dataDir);
  await mkdir(botDir);
  const ctx = { repoRoot, dataDir, botDir };
  const world = createWorld({ ...ctx, cfg: { ...defaults(), useScope: false } });
  t.after(() => world.stop());
  await world.start();
  const workspace = join(dataDir, 'workspace');
  assert.equal(world.config.rootDir, workspace);
  const result = await world.handlers.get('workspace_run')({ command: process.execPath, args: ['-e', 'require("fs").writeFileSync("probe", "ready\\n")'] });
  assert.match(result, /^RUN exit=0/);
  assert.equal(await readFile(join(workspace, 'probe'), 'utf8'), 'ready\n');

  assert.equal(parseConfig({ repoRoot, botDir }).rootDir, botDir);
  assert.equal(parseConfig({ repoRoot }).rootDir, repoRoot);
  assert.equal(parseConfig({ ...ctx, cfg: { root: repoRoot } }).rootDir, repoRoot);
  const cfg = { root: repoRoot, rootDir: botDir };
  assert.equal(parseConfig({ ...ctx, cfg }).rootDir, botDir);
  assert.equal(parseConfig({ ...ctx, cfg, rootDir: dataDir }).rootDir, dataDir);
});

test('2.x detection reads only known own keys from both config layers and preserves 3.x toggles', async t => {
  const cfg = Object.assign(Object.create({ mode: 'inherited' }), { allowWrite: false });
  assert.deepEqual(legacyConfigKeys({ cfg }), []);
  const keys = ['mode', 'allowShell', 'allowExec', 'sandbox', 'sandboxMode', 'allowSkills', 'applyGate', 'workspaceRoot', 'allowedRoots'];
  for (const key of keys) {
    assert.deepEqual(legacyConfigKeys({ [key]: false, cfg: { [key]: null } }), [key]);
  }
  const env = makeEnv(t);
  const warn = t.mock.method(console, 'warn', () => {});
  for (const config of [defaults(), cfg]) {
    const world = createWorld({ ...env, cfg: config });
    await world.start();
    assert.equal(world.config.permissions.has('write'), config.allowWrite);
    await world.stop();
  }
  assert.equal(warn.mock.callCount(), 0);
  assert.equal(existsSync(join(env.stateDir, 'v3-migration-warned.flag')), false);
});

test('migration notice starts asynchronously, lists keys only and deduplicates concurrent starts and restarts per stateDir', async t => {
  const env = makeEnv(t);
  const ctx = { ...env, allowExec: false, cfg: { sandbox: true, workspaceRoot: 'ignored-value' } };
  const warn = t.mock.method(console, 'warn', () => {});
  worldDef.preflight(ctx);
  const worlds = [createWorld(ctx), createWorld(ctx)];
  await Promise.all(worlds.map(world => world.start()));
  assert.equal(warn.mock.callCount(), 0);
  for (const world of worlds) {
    assert.deepEqual([...world.config.permissions], ['read', 'write', 'execute']);
    assert.equal(world.config.rootDir, env.rootDir);
    assert.equal(world.tools().length, 6);
    await world.stop();
  }
  const flag = join(env.stateDir, 'v3-migration-warned.flag');
  assert.equal(await readFile(flag, 'utf8'), '');
  assert.equal(warn.mock.callCount(), 1);
  const [message] = warn.mock.calls[0].arguments;
  assert.match(message, /2\.x.*allowExec, sandbox, workspaceRoot.*3\.x.*顺手优先.*默认开放宿主机工作区与命令执行.*cortico-world-super-agent/);
  assert.doesNotMatch(message, /ignored-value|[\r\n]/);
  const restart = createWorld(ctx);
  await restart.start();
  await restart.stop();
  assert.equal(warn.mock.callCount(), 1);
  const other = createWorld({ ...ctx, stateDir: join(env.base, 'other'), allowWrite: false });
  await other.start();
  assert.equal(other.config.permissions.has('write'), false);
  await other.stop();
  assert.equal(warn.mock.callCount(), 2);
  assert.match(warn.mock.calls[1].arguments[0], /workspaceRoot, allowWrite.*allowWrite 仍有效/);
});

test('unwritable migration flag falls back to one in-process warning without blocking startup', async t => {
  const env = makeEnv(t);
  await writeFile(env.stateDir, 'occupied');
  const warn = t.mock.method(console, 'warn', () => {});
  for (let i = 0; i < 2; i++) {
    const world = createWorld({ ...env, cfg: { mode: 'legacy' } });
    await world.start();
    assert.ok(world.handlers.has('workspace_run'));
    await world.stop();
  }
  assert.equal(await readFile(env.stateDir, 'utf8'), 'occupied');
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /2\.x.*mode/);
});

test('world wires workspace_search to JobManager for soft-timeout backgrounding', async t => {
  const { rootDir, stateDir, envDir, base } = makeEnv(t);
  await mkdir(rootDir, { recursive: true });
  await mkdir(envDir, { recursive: true });
  const slowRg = join(base, 'slow-rg.mjs');
  await writeFile(slowRg, '#!/usr/bin/env node\nawait new Promise(r => setTimeout(r, 140));\nprocess.exit(1);\n', 'utf8');
  let wired;
  const events = [];
  const world = createWorld({ rootDir, stateDir, envDir }, {
    toolImpls: {
      workspace_search: (args, ctx) => {
        wired = Boolean(ctx.jobManager);
        return workspaceSearch({ ...args, wait: 0.02 }, { ...ctx, rgBin: [process.execPath, slowRg] });
      },
    },
  });
  t.after(() => world.stop({ cancelAll: true }));
  await world.start({ pushEvent: async event => events.push(event) });
  const bg = await world.handlers.get('workspace_search')({ pattern: 'world-slow' });
  assert.equal(wired, true);
  assert.match(bg, /^SEARCH bg id=\S+ /);
  const id = bg.match(/^SEARCH bg id=(\S+)/)[1];
  for (let i = 0; i < 150 && events.length === 0; i++) await sleep(20);
  assert.equal(events.length, 1);
  assert.equal(events[0].meta.jobId, id);
  assert.match(events[0].text, new RegExp(`^JOB ${id} done exit=0`));
});

test('world applies single-point secret redaction without false positives and forwards integrity to write/edit', async t => {
  const { rootDir, stateDir, envDir } = makeEnv(t);
  await mkdir(rootDir, { recursive: true });
  await mkdir(envDir, { recursive: true });
  await writeFile(join(envDir, '.env'), 'LIVE_API_SECRET=ultra-secret-token-xyz99\n', 'utf8');

  const seenCtx = [];
  const fakeEditImpl = async (args, ctx) => {
    seenCtx.push({ tool: 'edit', integrity: ctx.integrity });
    if (ctx.integrity === 'resynced') throw new Error('WORKSPACE_TRANSPORT_RESYNCED: test abort');
    return 'EDIT ok.mjs (1 replacement)';
  };
  const fakeWriteImpl = async (args, ctx) => {
    seenCtx.push({ tool: 'write', integrity: ctx.integrity });
    if (ctx.integrity === 'resynced') throw new Error('WORKSPACE_TRANSPORT_RESYNCED: test abort');
    return 'WRITE ok.mjs (10B, 1 lines, created)';
  };
  const fakeReadImpl = async () => [
    'const token = getToken(req);',
    'const pwd = process.cwd();',
    'Valid Bearer token required',
    'leaked=ultra-secret-token-xyz99',
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0B',
  ].join('\n');

  const world = createWorld({ rootDir, stateDir, envDir }, {
    toolImpls: {
      workspace_read: fakeReadImpl,
      workspace_edit: fakeEditImpl,
      workspace_write: fakeWriteImpl,
      workspace_search: async () => 'SEARCH "x" 0 hits in 0 files',
    },
  });
  t.after(() => world.stop());

  // 1) Startup-only .env snapshot: subsequent .env addition must not trigger re-reading
  await writeFile(join(envDir, '.env.runtime'), 'LATE_SECRET=late-added-secret-12345\n', 'utf8');

  const readOut = await world.handlers.get('workspace_read')({ paths: ['a.js'] });
  assert.match(readOut, /const token = getToken\(req\);/);
  assert.match(readOut, /const pwd = process\.cwd\(\);/);
  assert.match(readOut, /Valid Bearer token required/);
  assert.match(readOut, /leaked=\[redacted\]/);
  assert.equal(readOut.includes('ultra-secret-token-xyz99'), false);
  assert.equal(readOut.includes('BEGIN PRIVATE KEY'), false);

  // 1b) Provider .env secret and error-message redaction at World exit boundary
  await mkdir(join(envDir, 'providers', 'demo'), { recursive: true });
  await writeFile(join(envDir, 'providers', 'demo', '.env'), 'PROV_KEY=provider-secret-value-777\n', 'utf8');
  const world2 = createWorld({ rootDir, stateDir, envDir }, {
    toolImpls: {
      workspace_search: async () => { throw new Error('boom with provider-secret-value-777'); },
    },
  });
  t.after(() => world2.stop());
  await assert.rejects(
    world2.handlers.get('workspace_search')({ pattern: 'x' }),
    err => /boom with \[redacted\]/.test(err.message) && !err.message.includes('provider-secret-value-777'),
  );
  assert.doesNotThrow(() => worldDef.preflight({ rootDir, stateDir, envDir }));
  assert.throws(() => worldDef.preflight({ rootDir, stateDir, defaultWaitSec: 999 }), RangeError);

  // 2) Normal workspace_run output with .env secret gets redacted once at World exit, and normal code stays intact
  const runOut = await world.handlers.get('workspace_run')({
    script: 'echo "const token = x; secret=ultra-secret-token-xyz99"',
  });
  assert.match(runOut, /const token = x; secret=\[redacted\]/);
  assert.equal(runOut.includes('ultra-secret-token-xyz99'), false);

  // 3) integrity: 'resynced' passes through handlers & tools() to workspace_write and workspace_edit
  const writeTool = world.tools().find(tool => tool.name === 'workspace_write');
  await assert.rejects(writeTool.handler({ path: 'a.mjs', text: 'x' }, { integrity: 'resynced' }), /WORKSPACE_TRANSPORT_RESYNCED/);
  await assert.rejects(world.handlers.get('workspace_edit')({ path: 'a.mjs', edits: [] }, { integrity: 'resynced' }), /WORKSPACE_TRANSPORT_RESYNCED/);
  await world.handlers.get('workspace_edit')({ path: 'a.mjs', edits: [] }, { integrity: 'clean' });
  assert.deepEqual(seenCtx, [
    { tool: 'write', integrity: 'resynced' },
    { tool: 'edit', integrity: 'resynced' },
    { tool: 'edit', integrity: 'clean' },
  ]);

  // 4) start(host) suppresses duplicate pushEvent while waiter active, and pushes enriched redacted completion when unawaited
  const events = [];
  await world.start({ pushEvent: async e => events.push(e) });
  const bgOut = await world.handlers.get('workspace_run')({ ...delayed(80, 'bg-ok'), wait: 0 });
  assert.match(bgOut.split('\n')[0], /will auto-wake on exit/);
  const jobId = bgOut.match(/^RUN bg id=(\S+)/)[1];
  const jobDone = await world.handlers.get('workspace_job')({ action: 'wait', id: jobId, wait: 5 });
  assert.match(jobDone.split('\n')[0], new RegExp(`^JOB ${jobId} done exit=0`));
  await sleep(30);
  assert.equal(events.length, 0);

  const bgAutoOut = await world.handlers.get('workspace_run')({
    ...delayed(60, 'FAIL_DETAIL secret=ultra-secret-token-xyz99', 7),
    wait: 0,
  });
  const autoJobId = bgAutoOut.match(/^RUN bg id=(\S+)/)[1];
  for (let i = 0; i < 40 && events.length === 0; i++) await sleep(20);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'workspace.job');
  assert.equal(events[0].meta.jobId, autoJobId);
  assert.equal(events[0].meta.code, 7);
  assert.match(events[0].text, new RegExp(`^JOB ${autoJobId} done exit=7 \\(`));
  assert.match(events[0].text, /^log: /m);
  assert.match(events[0].text, /FAIL_DETAIL secret=\[redacted\]/);
  assert.equal(events[0].text.includes('ultra-secret-token-xyz99'), false);
  await world.stop();
  await assert.rejects(world.handlers.get('workspace_read')({ paths: ['a.js'] }), /WORKSPACE_CLOSED/);
});

test('World reload preserves running systemd-service jobs and allows wait/cancel from recreated World', async t => {
  if (!(await probeSystemdService())) return;
  const { rootDir, stateDir, envDir } = makeEnv(t);
  await mkdir(rootDir, { recursive: true });
  await mkdir(envDir, { recursive: true });

  const w1 = createWorld({ rootDir, stateDir, envDir, useScope: true });
  t.after(() => w1.stop({ cancelAll: true }));
  await w1.start({});

  const bgOut = await w1.handlers.get('workspace_run')({ script: 'sleep 0.25; echo WORLD_RELOAD_OK; exit 9', wait: 0 });
  const jobId = bgOut.match(/^RUN bg id=(\S+)/)[1];
  t.after(async () => {
    const rec = JSON.parse(await readFile(join(stateDir, 'wse-state', 'jobs', `${jobId}.json`), 'utf8').catch(() => '{}'));
    if (rec.unit) await cleanupSystemdService(rec.unit);
  });

  // Reload World (stop() must NOT kill the transient systemd-service)
  await w1.stop();

  const w2 = createWorld({ rootDir, stateDir, envDir, useScope: true });
  t.after(() => w2.stop({ cancelAll: true }));
  await w2.start({});

  const waited = await w2.handlers.get('workspace_job')({ action: 'wait', id: jobId, wait: 5 });
  assert.match(waited.split('\n')[0], new RegExp(`^JOB ${jobId} done exit=9 \\(`));
  assert.match(waited, /WORLD_RELOAD_OK/);

  // Surviving systemd-service job also pushes completion wake event automatically without calling wait()
  const bgNotifyOut = await w2.handlers.get('workspace_run')({ script: 'sleep 0.25; echo WORLD_RELOAD_AUTO_WAKE; exit 6', wait: 0 });
  const notifyJobId = bgNotifyOut.match(/^RUN bg id=(\S+)/)[1];
  t.after(async () => {
    const rec = JSON.parse(await readFile(join(stateDir, 'wse-state', 'jobs', `${notifyJobId}.json`), 'utf8').catch(() => '{}'));
    if (rec.unit) await cleanupSystemdService(rec.unit);
  });
  await w2.stop();

  const reloadEvents = [];
  const w3 = createWorld({ rootDir, stateDir, envDir, useScope: true });
  t.after(() => w3.stop({ cancelAll: true }));
  await w3.start({ pushEvent: async e => reloadEvents.push(e) });

  for (let i = 0; i < 60 && reloadEvents.length === 0; i++) await sleep(25);
  assert.equal(reloadEvents.length, 1);
  assert.equal(reloadEvents[0].meta.jobId, notifyJobId);
  assert.equal(reloadEvents[0].meta.code, 6);
  assert.match(reloadEvents[0].text, new RegExp(`^JOB ${notifyJobId} done exit=6 \\(`));
  assert.match(reloadEvents[0].text, /WORLD_RELOAD_AUTO_WAKE/);
  await sleep(100);
  assert.equal(reloadEvents.length, 1);
});

test('World exposes stateful session execution, secret redaction across sessions, and stop() cleanup', async t => {
  const { rootDir, stateDir, envDir } = makeEnv(t);
  await mkdir(rootDir, { recursive: true });
  await mkdir(envDir, { recursive: true });
  await writeFile(join(envDir, '.env'), 'SESSION_SECRET=super-secret-sess-999\n', 'utf8');

  const w = createWorld({ rootDir, stateDir, envDir, useScope: false });
  t.after(() => w.stop());
  await w.start({});

  await w.handlers.get('workspace_run')({ session: 'python', script: 'secret_val = "super-secret-sess-999"; x = 10' });
  const res = await w.handlers.get('workspace_run')({ session: 'python', script: 'print(f"VAL={x + 5}:{secret_val}")' });
  assert.match(res.split('\n')[0], /^RUN session=python exit=0 \(/);
  assert.match(res, /VAL=15:\[redacted\]/);
  assert.equal(res.includes('super-secret-sess-999'), false);

  const bg = await w.handlers.get('workspace_run')({ session: 'bash', script: 'sleep 30', wait: 0 });
  const bgPid = Number(bg.match(/pid=(\d+)/)[1]);
  await w.stop();
  await sleep(30);
  assert.throws(() => process.kill(bgPid, 0), /ESRCH/);
});

test('World protects instance config and custom host paths before write and edit', async t => {
  const { rootDir, stateDir, envDir } = makeEnv(t);
  const world = createWorld({ rootDir, stateDir, envDir, deploymentDir: join(rootDir, 'custom'), criticalPaths: ['extra.json'] });
  t.after(() => world.stop());
  for (const path of ['nested/deployments/sandbox/config.json', 'custom/config.json', 'extra.json']) {
    const file = join(rootDir, path);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, '{"value":1}');
    await assert.rejects(world.handlers.get('workspace_write')({ path, text: '{"value":}' }), /WORKSPACE_SYNTAX_ERROR/);
    await assert.rejects(world.handlers.get('workspace_edit')({ path, edits: [{ old: '1', new: '' }] }), /WORKSPACE_SYNTAX_ERROR/);
    assert.equal(await readFile(file, 'utf8'), '{"value":1}');
    assert.equal(existsSync(join(stateDir, 'preimage', 'journal.jsonl')), false);
  }
});
