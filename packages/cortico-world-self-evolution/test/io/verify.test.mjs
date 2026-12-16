import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatShellError, checkSyntax, checkSyntaxDetailed, precheckSyntax, precheckSyntaxDetailed } from '../../src/io/verify.mjs';

test('detailed checks and prechecks distinguish a pass, skipped input and a compact diagnostic', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wse-detail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'sample.json');
  for (const check of [checkSyntaxDetailed, precheckSyntaxDetailed]) {
    assert.deepEqual(await check(path, '{}'), { status: 'ok', checker: 'json' });
    assert.deepEqual(await check(join(root, 'notes.md'), '['), {
      status: 'skipped', checker: null, reason: 'unsupported-extension',
    });
    assert.equal((await check(path, ' '.repeat(2 * 1024 * 1024 + 1))).reason, 'too-large');
    assert.equal((await check(path, '{}', AbortSignal.abort())).reason, 'aborted');
    const result = await check(path, '{"k": }');
    assert.equal(result.status, 'error');
    assert.equal(result.checker, 'json');
    assert.match(result.diagnostic, /^L1:7 /);
    assert.equal(result.diagnostic, await checkSyntax(path, '{"k": }'));
  }
  assert.deepEqual(await readdir(root), []);
  assert.equal((await checkSyntaxDetailed(path)).reason, 'unreadable');
});

test('external checkers report actual execution, missing binaries, timeout and syntax errors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wse-bins-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'sample.mjs');
  await writeFile(path, 'export default 1');
  assert.deepEqual(await checkSyntaxDetailed(path), { status: 'ok', checker: 'node' });
  const opts = { bins: { node: join(root, 'missing') } };
  for (const check of [checkSyntaxDetailed, precheckSyntaxDetailed]) {
    assert.deepEqual(await check(path, 'export default 1', undefined, opts), {
      status: 'skipped', checker: 'node', reason: 'checker-unavailable',
    });
  }
  assert.equal(await precheckSyntax(path, 'export default 1', undefined, opts), null);
  assert.equal((await checkSyntaxDetailed(path, undefined, undefined, { timeoutMs: 1 })).reason, 'timeout');
  const bad = await precheckSyntaxDetailed(path, 'export default ;');
  assert.equal(bad.status, 'error');
  assert.match(bad.diagnostic, /^L1:/);
  assert.doesNotMatch(bad.diagnostic, /\.wse-check-/);
  assert.deepEqual(await readdir(root), ['sample.mjs']);
});

test('missing optional Python modules skip validation without reporting a pass', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wse-python-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prev = process.env.PYTHONPATH;
  t.after(() => {
    if (prev === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = prev;
  });
  process.env.PYTHONPATH = root;
  for (const [mod, ext] of [['yaml', 'yaml'], ['tomllib', 'toml']]) {
    await writeFile(join(root, mod + '.py'), 'raise ImportError("unavailable")');
    const path = join(root, 'config.' + ext);
    assert.deepEqual(await precheckSyntaxDetailed(path, '['), {
      status: 'skipped', checker: 'python3', reason: 'checker-unavailable',
    });
    assert.equal(await precheckSyntax(path, '['), null);
  }
});

test('checkSyntax covers 6 extensions, P2 regressions, 2MiB cap, ENOENT/timeout/abort, and 4-slot semaphore', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wse-verify-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cjs-pkg'), { recursive: true });
  await mkdir(join(root, 'py-dir'), { recursive: true });
  await writeFile(join(root, 'cjs-pkg', 'package.json'), '{"type":"commonjs"}\n', 'utf8');

  const valid = [
    ['ok.json', '{"a": 1, "b": [true, null]}\n'],
    ['ok.mjs', 'export const answer = 42;\n'],
    ['ok.cjs', 'module.exports = { answer: 42 };\n'],
    ['cjs-pkg/esm-ok.js', 'import { join } from "node:path";\nexport const p = join("a", "b");\n'],
    // P2 regression #1: valid CJS .js with import/export inside template/comments + top-level return
    ['cjs-pkg/cjs-return.js', 'const doc = `\nimport x from "y";\nexport const z = 1;\n`;\nif (process.env.SKIP) return;\n'],
    ['py-dir/ok.py', 'def add(a, b):\n    return a + b\n'],
    ['ok.sh', '#!/usr/bin/env bash\nif [ -n "${HOME:-}" ]; then\n  echo ok\nfi\n'],
  ];
  for (const [rel, text] of valid) {
    const p = join(root, rel);
    await writeFile(p, text, 'utf8');
    assert.equal(await checkSyntax(p, text), null, `expected ${rel} to pass`);
  }
  assert.equal(existsSync(join(root, 'py-dir', '__pycache__')), false);

  const invalid = [
    ['bad.json', '{\n  "a": 1\n  "b": 2\n}\n', /^L3:3\s+/],
    ['bad.mjs', 'const a = 1;\nconst b = ;\n', /^L2:11\s+/],
    ['bad.cjs', 'const x = 1 2;\n', /^L1:13\s+/],
    ['cjs-pkg/esm-bad.js', 'import x from "node:fs";\nconst broken = ;\n', /^L2:16\s+/],
    ['py-dir/bad.py', 'def f():\n    x = (\n', /^L2:\d+\s+/],
    ['bad.sh', 'if true; then\n  echo hi\n', /^L3:1\s+/],
  ];
  for (const [rel, text, pat] of invalid) {
    const p = join(root, rel);
    await writeFile(p, text, 'utf8');
    const result = await checkSyntaxDetailed(p, text);
    if (rel === 'bad.sh' && result.reason === 'checker-unavailable') {
      assert.equal(result.status, 'skipped');
      continue;
    }
    const err = result.diagnostic;
    assert.equal(typeof err, 'string', `expected error for ${rel}`);
    assert.match(err, pat, `unexpected error for ${rel}: ${err}`);
    assert.doesNotMatch(err, /[\r\n]/);
    assert.ok(err.length <= 180);
  }

  // P2 regression #2: non-standard .sh error strips absolute targetPath prefix
  const targetSh = join(root, 'custom.sh');
  const shErr = formatShellError(`${targetSh}: unexpected token near EOF`, targetSh);
  assert.equal(shErr, 'unexpected token near EOF');
  assert.equal(shErr.includes(root), false);

  // Non-code & >2 MiB skip silently
  assert.equal(await checkSyntax(join(root, 'notes.md'), '# broken [[[\n'), null);
  assert.equal(await checkSyntax(join(root, 'huge.json'), '{"a":' + ' '.repeat(2 * 1024 * 1024 + 32) + '}'), null);

  // Missing interpreters, aborted signal, and timeout return null safely
  assert.equal(await checkSyntax(join(root, 'py-dir', 'bad.py'), 'x = (\n', undefined, { bins: { python3: 'no-py-xyz' } }), null);
  assert.equal(await checkSyntax(join(root, 'bad.sh'), 'if true; then\n', undefined, { bins: { bash: 'no-sh-xyz' } }), null);
  assert.equal(await checkSyntax(join(root, 'bad.mjs'), 'const b = ;\n', undefined, { bins: { node: 'no-node-xyz' } }), null);
  assert.equal(await checkSyntax(join(root, 'bad.mjs'), 'const b = ;\n', AbortSignal.abort()), null);
  assert.equal(await checkSyntax(join(root, 'bad.mjs'), 'const b = ;\n', undefined, { timeoutMs: 1 }), null);

  // Concurrency > 4 slots
  const batch = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      checkSyntax(join(root, i % 2 === 0 ? 'ok.mjs' : 'bad.mjs'), i % 2 === 0 ? 'export const v = 1;\n' : 'const b = ;\n'),
    ),
  );
  assert.deepEqual(batch.map(r => r === null), [true, false, true, false, true, false, true, false]);
});

test('#11: checkSyntax covers .ts/.mts/.cts (stripTypeScriptTypes) and .xml/.toml/.yaml/.yml via python3', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wse-verify-ext-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const valid = [
    ['ok.ts', 'enum Mode { Fast = 1 }\nexport function add(a: number, b: number): number { return a + b + Mode.Fast; }\n'],
    ['ok.mts', 'export type Box<T> = { value: T };\nexport const box: Box<string> = { value: "hi" };\n'],
    ['ok.xml', '<?xml version="1.0"?><root><item id="1">ok</item></root>\n'],
    ['ok.toml', '[server]\nport = 8080\ntags = ["a", "b"]\n'],
    ['ok.yaml', 'name: demo\nitems:\n  - one\n  - two\n'],
    ['ok.yml', 'enabled: true\ncount: 3\n'],
  ];
  for (const [rel, text] of valid) {
    const p = join(root, rel);
    await writeFile(p, text, 'utf8');
    assert.equal(await checkSyntax(p, text), null, `expected ${rel} to pass`);
  }

  const invalid = [
    ['bad.ts', 'export const x: number = ;\n', /^L1:\d+\s+/],
    ['bad.xml', '<root>\n  <item>unclosed\n</root>\n', /^L3:\d+\s+/],
    ['bad.toml', '[server]\nport = = 8080\n', /^L2:\d+\s+/],
    ['bad.yaml', 'name: [1, 2\nother: 3\n', /^L\d+:\d+\s+/],
  ];
  for (const [rel, text, pat] of invalid) {
    const p = join(root, rel);
    await writeFile(p, text, 'utf8');
    const result = await checkSyntaxDetailed(p, text);
    if (['bad.yaml', 'bad.toml'].includes(rel) && result.reason === 'checker-unavailable') {
      assert.equal(result.status, 'skipped');
      continue;
    }
    const err = result.diagnostic;
    assert.equal(typeof err, 'string', `expected error for ${rel}`);
    assert.match(err, pat, `unexpected error for ${rel}: ${err}`);
    assert.doesNotMatch(err, /[\r\n]/);
    assert.ok(err.length <= 180);
  }

  // Missing python3 skips xml/toml/yaml silently without blocking
  assert.equal(await checkSyntax(join(root, 'bad.xml'), '<root>', undefined, { bins: { python3: 'no-py-xyz' } }), null);
  assert.equal(await checkSyntax(join(root, 'bad.toml'), 'a = [', undefined, { bins: { python3: 'no-py-xyz' } }), null);
  assert.equal(await checkSyntax(join(root, 'bad.yaml'), 'a: [', undefined, { bins: { python3: 'no-py-xyz' } }), null);
});

test('checkSyntax accepts multi-document YAML (---) via safe_load_all and reports errors in later docs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wse-verify-multiyaml-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const validMulti = '---\napiVersion: v1\nkind: ConfigMap\n---\napiVersion: v1\nkind: Secret\n';
  for (const rel of ['multi.yaml', 'multi.yml']) {
    const p = join(root, rel);
    await writeFile(p, validMulti, 'utf8');
    assert.equal(await checkSyntax(p, validMulti), null, `expected ${rel} to pass`);
  }

  const badMulti = '---\napiVersion: v1\n---\nbad: [1, 2\nother: 3\n';
  const badPath = join(root, 'bad-multi.yaml');
  await writeFile(badPath, badMulti, 'utf8');
  const result = await checkSyntaxDetailed(badPath, badMulti);
  if (result.status === 'skipped') assert.equal(result.reason, 'checker-unavailable');
  else assert.match(result.diagnostic, /^L\d+:\d+\s+/);
});

test('precheckSyntax checks same-dir same-suffix temp files, sanitizes filenames, and leaves zero temp residue', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wse-precheck-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'cjs-dir'), { recursive: true });
  await writeFile(join(root, 'cjs-dir', 'package.json'), '{"type":"commonjs"}\n', 'utf8');

  // Valid JSON & CJS .js pass without leaving temp files
  assert.equal(await precheckSyntax(join(root, 'config.json'), '{"ok":true}\n'), null);
  assert.equal(await precheckSyntax(join(root, 'cjs-dir', 'mod.js'), 'if (process.env.SKIP) return;\n'), null);
  assert.equal((await readdir(root)).some(n => n.startsWith('.wse-check-')), false);
  assert.equal((await readdir(join(root, 'cjs-dir'))).some(n => n.startsWith('.wse-check-')), false);

  // Invalid JSON and YAML report precise line errors and clean up newly created empty parent dirs
  const nestedBad = join(root, 'new-dir', 'sub', 'config.json');
  const jsonErr = await precheckSyntax(nestedBad, '{\n  "a": }\n');
  assert.match(jsonErr ?? '', /^L2:8 /);
  assert.equal(existsSync(join(root, 'new-dir')), false);

  const yamlErr = await precheckSyntaxDetailed(join(root, 'bad.yaml'), 'items: [1, 2\nnext: 3\n');
  if (yamlErr.status === 'skipped') assert.equal(yamlErr.reason, 'checker-unavailable');
  else assert.match(yamlErr.diagnostic, /^L\d+:\d+\s+/);
  assert.equal((await readdir(root)).some(n => n.startsWith('.wse-check-')), false);

  // Unsupported extensions (.env, .service) skip precheck cleanly
  assert.equal(await precheckSyntax(join(root, '.env'), 'KEY=VAL\n'), null);
});

test('missing Bash skips the check and leaves the directory empty', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'wse-no-bash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = await precheckSyntaxDetailed(join(dir, 'bad.sh'), 'if then', undefined,
    { bins: { bash: join(dir, 'no-bash') } });
  assert.deepEqual(result, { status: 'skipped', checker: 'bash', reason: 'checker-unavailable' });
  assert.deepEqual(await readdir(dir), []);
});
