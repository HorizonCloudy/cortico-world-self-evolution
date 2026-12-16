import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertLoopbackHost,
  assertLoopbackUrl,
  extractBearerToken,
  loadOrCreateInboundToken,
  redactSecrets,
  timingSafeTokenEqual,
} from '../src/auth.mjs';
import { writeStateFileAtomic } from '../src/protocol.mjs';
import worldDef from '../src/world.mjs';

const tempDirs = [];

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'peer-stream-test-'));
  tempDirs.push(dir);
  return dir;
}

function createMockHost() {
  const pushed = [];
  const logs = [];
  return {
    pushed,
    logs,
    async pushEvent(event, opts) {
      const record = { cursor: pushed.length + 1, ...event };
      pushed.push({ event: record, opts });
      return record;
    },
    log: {
      info: (msg, data) => logs.push({ level: 'info', msg, data }),
      warn: (msg, data) => logs.push({ level: 'warn', msg, data }),
      error: (msg, data) => logs.push({ level: 'error', msg, data }),
    },
  };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('auth & loopback boundaries', () => {
  it('timingSafeTokenEqual compares tokens safely across lengths and non-strings', () => {
    assert.equal(timingSafeTokenEqual('secret-abc-123', 'secret-abc-123'), true);
    assert.equal(timingSafeTokenEqual('secret-abc-124', 'secret-abc-123'), false);
    assert.equal(timingSafeTokenEqual('short', 'secret-abc-123'), false);
    assert.equal(timingSafeTokenEqual('', ''), false);
    assert.equal(timingSafeTokenEqual(null, 'secret-abc-123'), false);
    assert.equal(extractBearerToken('Bearer my-token-1'), 'my-token-1');
    assert.equal(extractBearerToken('bearer my-token-1'), 'my-token-1');
    assert.equal(extractBearerToken('Basic abc'), '');
    assert.equal(extractBearerToken('Bearer two tokens'), '');
    assert.equal(redactSecrets('error using tok-xyz in http', ['tok-xyz']), 'error using [REDACTED] in http');
  });

  it('rejects non-loopback bind hosts and URLs', async () => {
    for (const badHost of ['0.0.0.0', '::', '203.0.113.3', '198.51.100.5', 'example.com', '']) {
      assert.throws(() => assertLoopbackHost(badHost), { code: 'NON_LOOPBACK_HOST_FORBIDDEN' });
      const dir = makeTempDir();
      const world = worldDef.create({
        cfg: { ...worldDef.defaults(), enabled: true, host: badHost, port: 0, token: 'tok-1' },
        dataDir: dir,
        botDir: dir,
        secret: () => '',
      });
      await assert.rejects(() => world.start(createMockHost()), { code: 'NON_LOOPBACK_HOST_FORBIDDEN' });
    }

    assert.throws(() => assertLoopbackUrl('http://203.0.113.10:7801/v1/messages'), {
      code: 'NON_LOOPBACK_URL_FORBIDDEN',
    });
  });

  it('rejects invalid explicit credentials without generating a replacement', async t => {
    const dataDir = makeTempDir();
    t.mock.property(process, 'env', {});
    const tokenFile = join(dataDir, 'empty.token');
    writeFileSync(tokenFile, '', { mode: 0o600 });
    for (const [config, code] of [
      [{ token: '' }, 'TOKEN_REQUIRED'],
      [{ token: 'two words' }, 'INVALID_TOKEN_FORMAT'],
      [{ tokenSecret: 'MISSING_TOKEN' }, 'TOKEN_REQUIRED'],
      [{ tokenFile }, 'TOKEN_REQUIRED'],
      [{ tokenFile: join(dataDir, 'missing') }, 'ENOENT'],
    ]) {
      const world = worldDef.create({ cfg: { enabled: true, port: 0, ...config }, dataDir, secret: () => '' });
      await assert.rejects(() => world.start(createMockHost()), { code });
    }
    assert.equal(existsSync(join(dataDir, 'peer-stream.token')), false);
  });

  it('creates a private token on first start and reuses it after reload', async t => {
    const botDir = makeTempDir();
    t.mock.property(process, 'env', {});
    const dataDir = join(botDir, 'data');
    const tokenPath = join(dataDir, 'peer-stream.token');
    const ctx = { cfg: { ...worldDef.defaults(), enabled: true, port: 0 }, dataDir, botDir, secret: () => '' };
    worldDef.preflight(ctx);
    assert.equal(existsSync(tokenPath), false);
    const first = worldDef.create(ctx);
    await first.start(createMockHost());
    await first.stop();
    const token = readFileSync(tokenPath, 'utf8').trim();
    assert.match(token, /^[a-f0-9]{64}$/);
    if (process.platform !== 'win32') assert.equal(statSync(tokenPath).mode & 0o777, 0o600);

    const reloaded = worldDef.create(ctx);
    t.after(() => reloaded.stop());
    await reloaded.start(createMockHost());
    assert.equal(readFileSync(tokenPath, 'utf8').trim(), token);
    const res = await fetch(`http://127.0.0.1:${reloaded.address().port}/v1/status`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
  });

  it('resolves direct, secret, environment and file tokens in order before auto-generation', async t => {
    const env = {};
    const dataDir = makeTempDir();
    t.mock.property(process, 'env', env);
    const tokenFile = join(dataDir, 'explicit.token');
    writeFileSync(tokenFile, 'from-file', { mode: 0o600 });
    for (const [config, envToken, expected] of [
      [{ token: 'direct', tokenSecret: 'CUSTOM_TOKEN' }, 'from-env', 'direct'],
      [{ tokenSecret: 'CUSTOM_TOKEN' }, 'from-env', 'from-secret'],
      [{}, 'from-env', 'from-env'],
      [{}, '', 'from-file'],
    ]) {
      env.PEER_STREAM_TOKEN = envToken;
      const cfg = { enabled: true, port: 0, tokenFile, ...config };
      const world = worldDef.create({ cfg, dataDir, secret: name => name === 'CUSTOM_TOKEN' ? 'from-secret' : '' });
      await world.start(createMockHost());
      try {
        assert.equal(world.settings.inboundToken, expected);
        assert.equal(existsSync(join(dataDir, 'peer-stream.token')), false);
      } finally {
        await world.stop();
      }
    }
  });

  it('returns 401 on missing/wrong token and 413 on request body > 256 KiB', async () => {
    const dir = makeTempDir();
    const token = 'test-inbound-secret-001';
    const world = worldDef.create({
      cfg: { ...worldDef.defaults(), enabled: true, host: '127.0.0.1', port: 0, token },
      dataDir: dir,
      botDir: dir,
      secret: () => '',
    });
    const host = createMockHost();
    await world.start(host);
    try {
      const baseUrl = `http://127.0.0.1:${world.address().port}`;

      // Missing token -> 401
      const noAuth = await fetch(`${baseUrl}/v1/status`);
      assert.equal(noAuth.status, 401);
      assert.equal((await noAuth.json()).error, 'UNAUTHORIZED');

      // Wrong token -> 401
      const badAuth = await fetch(`${baseUrl}/v1/tasks`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer wrong-token-value',
        },
        body: JSON.stringify({ taskId: 'task-1', kind: 'dispatch', text: 'hi' }),
      });
      assert.equal(badAuth.status, 401);

      // Oversized body (> 256 KiB) -> 413
      const hugeText = 'x'.repeat(270 * 1024);
      const bigRes = await fetch(`${baseUrl}/v1/tasks`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ taskId: 'task-big', kind: 'dispatch', text: hugeText }),
      });
      assert.equal(bigRes.status, 413);
      assert.equal((await bigRes.json()).error, 'BODY_TOO_LARGE');

      // Malformed taskId -> 400
      const badTaskId = await fetch(`${baseUrl}/v1/tasks`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ taskId: 'bad task/id!', kind: 'dispatch', text: 'hello' }),
      });
      assert.equal(badTaskId.status, 400);
      assert.equal((await badTaskId.json()).error, 'INVALID_TASK_ID');
      assert.equal(host.pushed.length, 0);
    } finally {
      await world.stop();
    }
  });
});

describe('Cortico World API 6 & package manifest contract', () => {
  it('matches Cortico World API 6 manifest, defaults, describe.json, and webUi config rules', async () => {
    const pkgRoot = new URL('..', import.meta.url);
    const pkgJson = JSON.parse(readFileSync(new URL('./package.json', pkgRoot), 'utf8'));
    const describeJson = JSON.parse(readFileSync(new URL('./describe.json', pkgRoot), 'utf8'));

    assert.equal(pkgJson.name, 'cortico-world-peer-stream');
    assert.equal(pkgJson.type, 'module');
    assert.equal(pkgJson.dependencies, undefined);
    assert.equal(pkgJson.cortico.kind, 'world');
    assert.equal(pkgJson.cortico.api, 6);
    assert.equal(pkgJson.cortico.displayName, '自我进化 · 反向汇报');

    const defaults = worldDef.defaults();
    assert.equal(defaults.enabled, false);
    assert.equal(defaults.host, '127.0.0.1');
    assert.equal(defaults.port, 7811);

    // Dry-mount create() must succeed with defaults and empty secret()
    const dir = makeTempDir();
    const world = worldDef.create({ cfg: defaults, dataDir: dir, botDir: dir, secret: () => '' });
    assert.equal(world.id, worldDef.id);
    const tools = world.tools();
    assert.deepEqual(tools.map((t) => t.name), ['peer_report']);
    assert.ok(Array.isArray(tools[0].tags) && tools[0].tags.length > 0);
    assert.equal(typeof tools[0].handler, 'function');

    const vars = await world.envPromptVars();
    assert.equal(typeof vars['peer.endpoint'], 'string');

    const webUi = world.webUi('zh');
    assert.equal(webUi.config.length, 1);
    assert.equal(webUi.config[0].owner, `world:${worldDef.id}`);
    for (const pathKey of Object.keys(webUi.config[0].schema.properties)) {
      assert.ok(pathKey.startsWith(`worlds.${worldDef.id}.`), `${pathKey} must be under worlds.${worldDef.id}.`);
      const fieldKey = pathKey.slice(`worlds.${worldDef.id}.`.length);
      assert.notEqual(defaults[fieldKey], undefined, `${fieldKey} missing in defaults()`);
    }
    for (const doc of webUi.promptDocs) {
      assert.ok(existsSync(doc.path), `Prompt doc missing: ${doc.path}`);
    }

    assert.deepEqual(
      describeJson.tools.map((t) => t.name),
      worldDef.describe.tools.map((t) => t.name),
    );
    assert.deepEqual(describeJson.events, worldDef.describe.events);
  });

  it('provides sanitized worker deployment config template', () => {
    const cfgPath = new URL('../deploy/config.worker.example.json', import.meta.url);
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(cfg.web.port, 7790);
    assert.equal(cfg.worlds['peer-stream'].enabled, true);
    assert.equal(cfg.worlds['peer-stream'].port, 7811);
    assert.equal(cfg.worlds['external-notify'].enabled, false);
    assert.equal(cfg.worlds['desktop-companion'].enabled, false);
    assert.equal(cfg.worlds['im-bridge'].enabled, false);
    assert.equal(cfg.selfMem.agentId, 'peer-worker');
    assert.equal(cfg.selfMem.allowSelfPatch, false);
    assert.equal(cfg.selfMem.remoteUrl, 'http://127.0.0.1:8896');
    assert.deepEqual(cfg.selfMem.rounds, { soft: 24, hard: 30 });
    assert.ok(cfg.selfMem.remoteToken.startsWith('__REPLACE_'));
  });
});

it('atomic state replacement retries locks, preserves the previous state on failure and reuses the generated token', () => {
  const dir = join(makeTempDir(), 'worker 数据');
  const token = loadOrCreateInboundToken(dir);
  const file = join(dir, 'state.json');
  writeStateFileAtomic(file, { seq: 1 });
  const locks = ['EPERM', 'EBUSY'];
  writeStateFileAtomic(file, { seq: 2 }, (src, dest) => {
    assert.equal(JSON.parse(readFileSync(dest)).seq, 1);
    if (locks.length) throw Object.assign(Error('locked'), { code: locks.shift() });
    renameSync(src, dest);
  });
  assert.throws(() => writeStateFileAtomic(file, { seq: 3 }, () => { throw Error('disk error'); }), /disk error/);
  assert.equal(JSON.parse(readFileSync(file)).seq, 2);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(loadOrCreateInboundToken(dir), token);
  assert.deepEqual(readdirSync(dir).sort(), ['peer-stream.token', 'state.json']);
});
