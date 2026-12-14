import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { collectEnvSecretValues, redactSecrets } from '../../src/io/redact.mjs';

test('WSE-P0-02: redactSecrets never corrupts code/text and redacts exact .env secrets + PEM blocks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wse-redact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'providers', 'openai'), { recursive: true });
  await writeFile(join(dir, '.env'), [
    'PWD=/opt/demo/ignored-env-key',
    'SHORT=abc123',
    'PLACEHOLDER=changeme',
    'MY_TOKEN="actual-top-secret-value-123"',
    'PREFIX_SECRET=supersecret',
    'LONGER_SECRET=supersecret-extended-tail',
  ].join('\n'), 'utf8');
  await writeFile(join(dir, 'providers', 'openai', '.env'), 'OPENAI_KEY=prov-key-abcdef987654\n', 'utf8');

  const secrets = collectEnvSecretValues({ botDir: dir });
  assert.equal(secrets.includes('/opt/demo/ignored-env-key'), false);
  assert.equal(secrets.includes('abc123'), false);
  assert.equal(secrets.includes('changeme'), false);
  assert.ok(secrets.indexOf('supersecret-extended-tail') < secrets.indexOf('supersecret'), 'longest match must come first');

  const safeSamples = [
    'const token = getToken(req);',
    'const pwd = process.cwd();',
    'PWD=/opt/demo/project',
    'Valid Bearer token required',
    'sk-test1234567890',
    'ghp_1234567890abcdef',
    'AIzaSyTest123456789012345',
    'password=not_a_real_env_secret',
  ];
  for (const sample of safeSamples) {
    assert.equal(redactSecrets(sample, secrets), sample, `must not alter: ${sample}`);
  }

  const leaked = 'auth=actual-top-secret-value-123 key=prov-key-abcdef987654 long=supersecret-extended-tail';
  assert.equal(redactSecrets(leaked, secrets), 'auth=[redacted] key=[redacted] long=[redacted]');

  const fullPem = 'before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\nafter';
  assert.equal(redactSecrets(fullPem, secrets), 'before\n[redacted]\nafter');
  const truncPem = 'header\n-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0B';
  assert.equal(redactSecrets(truncPem, secrets), 'header\n[redacted]');
});

test('collectEnvSecretValues ignores .env.example, .env.sample, .env.template, and .env.dist files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wse-redact-tmpl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(join(dir, 'providers', 'demo'), { recursive: true });
  await writeFile(join(dir, '.env'), 'REAL_SECRET=prod-secret-value-xyz\n', 'utf8');
  await writeFile(join(dir, '.env.local'), 'LOCAL_SECRET=local-secret-value-123\n', 'utf8');
  await writeFile(join(dir, '.env.example'), 'API_URL=http://localhost:3000\nMODEL=gemini-2.5-pro\n', 'utf8');
  await writeFile(join(dir, '.env.sample'), 'SAMPLE_TOKEN=sample-nonsecret-token\n', 'utf8');
  await writeFile(join(dir, '.env.template'), 'TEMPLATE_KEY=template-nonsecret-key\n', 'utf8');
  await writeFile(join(dir, '.env.dist'), 'DIST_KEY=dist-nonsecret-key\n', 'utf8');
  await writeFile(join(dir, '.env.local.example'), 'LOCAL_EX=local-example-nonsecret\n', 'utf8');
  await writeFile(join(dir, 'providers', 'demo', '.env.example'), 'DEMO_ENDPOINT=https://example.invalid/v1\n', 'utf8');

  const secrets = collectEnvSecretValues({ botDir: dir });
  assert.deepEqual(secrets.sort(), ['local-secret-value-123', 'prod-secret-value-xyz']);

  const log = 'url=http://localhost:3000 model=gemini-2.5-pro key=prod-secret-value-xyz';
  assert.equal(redactSecrets(log, secrets), 'url=http://localhost:3000 model=gemini-2.5-pro key=[redacted]');
});
