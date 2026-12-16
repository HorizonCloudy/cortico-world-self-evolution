import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, writeFile, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lineHash } from '../../src/algos/lines.mjs';
import { readJournal, restorePreimage, statFile, statVersion } from '../../src/io/fsx.mjs';
import { workspaceRead } from '../../src/tools/read.mjs';
import { workspaceEdit, workspaceWrite } from '../../src/tools/edit.mjs';

async function makeCtx(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wse-edit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rootDir = join(dir, 'work');
  const stateDir = join(dir, 'state');
  return { rootDir, stateDir };
}

test('workspaceWrite supports create/replace/append/exec, ignores legacy overwrite, runs syntax gate, and flags critical paths', async t => {
  const ctx = await makeCtx(t);

  // Create + exec (+x) + ignore overwrite:false
  const w1 = await workspaceWrite({ path: 'bin/run.sh', text: '#!/usr/bin/env bash\necho hi\n', exec: true, overwrite: false }, ctx);
  assert.ok(w1.split('\n')[0].length <= 160);
  if (process.platform === 'win32') assert.doesNotMatch(w1, /\+x/);
  else assert.match(w1.split('\n')[0], /^WRITE bin\/run\.sh \(\d+B, 2 lines, created, \+x\)$/);
  if (process.platform !== 'win32') assert.equal(Number((await stat(join(ctx.rootDir, 'bin/run.sh'))).mode & 0o111) !== 0, true);

  // Non-critical writes emit compact file-level preimage id + undo hint without touching line 0
  assert.match(w1, /^preimage: id=([a-z0-9-]+) \(wse undo \1\)$/m);
  const w1PreId = w1.match(/^preimage: id=([a-z0-9-]+) \(wse undo \1\)$/m)[1];

  // Append + legacy executable alias + non-blocking syntax error on non-critical paths
  const w2 = await workspaceWrite({ path: 'broken.mjs', text: 'const a = 1;\n', executable: true }, ctx);
  assert.doesNotMatch(w2, /syntax:/);
  const wAppend = await workspaceWrite({ path: 'broken.mjs', text: 'const b = ;\n', append: true }, ctx);
  assert.match(wAppend.split('\n')[0], /^WRITE broken\.mjs \(\d+B, 2 lines, appended, syntax error\)$/);
  assert.match(wAppend, /^syntax: L2:11 /m);
  assert.match(wAppend, /^preimage: id=([a-z0-9-]+) \(wse undo \1\)$/m);
  assert.equal(await readFile(join(ctx.rootDir, 'broken.mjs'), 'utf8'), 'const a = 1;\nconst b = ;\n');

  // Version check detects conflict
  const st = await statFile(join(ctx.rootDir, 'broken.mjs'));
  await assert.rejects(workspaceWrite({ path: 'broken.mjs', text: 'ok\n', version: '1:1:1' }, ctx), /WORKSPACE_CONFLICT/);
  const wVer = await workspaceWrite({ path: 'broken.mjs', text: 'export const ok = 1;\n', version: statVersion(st) }, ctx);
  assert.match(wVer.split('\n')[0], /^WRITE broken\.mjs \(\d+B, 1 lines, replaced\)$/);
  assert.ok(w1PreId);

  // Critical path emits preimage backup id + wse undo hint, and rejects broken syntax BEFORE overwrite by default
  const crit = await workspaceWrite({ path: 'deployment-prod/config.json', text: '{"port": 8080}\n' }, ctx);
  assert.match(crit, /CRITICAL PATH BACKUP.*id=([a-z0-9-]+).*wse undo \1/);
  const journalBeforeFail = await readJournal(ctx.stateDir);
  await assert.rejects(
    workspaceWrite({ path: 'deployment-prod/config.json', text: '{"port": }\n' }, ctx),
    /WORKSPACE_SYNTAX_ERROR: deployment-prod\/config\.json \(L1:10 /,
  );
  // Original valid critical config and journal remain untouched, with zero leftover temp files
  assert.equal(await readFile(join(ctx.rootDir, 'deployment-prod/config.json'), 'utf8'), '{"port": 8080}\n');
  assert.equal((await readJournal(ctx.stateDir)).length, journalBeforeFail.length);
  assert.equal((await readdir(join(ctx.rootDir, 'deployment-prod'))).some(n => n.startsWith('.wse-')), false);

  // Brand-new critical path write failure leaves no broken file or temp directory behind
  await assert.rejects(
    workspaceWrite({ path: 'deployment-new/config.json', text: '{"bad": }\n' }, ctx),
    /WORKSPACE_SYNTAX_ERROR/,
  );
  assert.equal(existsSync(join(ctx.rootDir, 'deployment-new')), false);

  // Toggle strictCritical:false restores post-write syntax warning behavior when explicitly requested
  const critNonStrict = await workspaceWrite({ path: 'deployment-prod/config.json', text: '{"port": }\n' }, { ...ctx, strictCritical: false });
  assert.match(critNonStrict, /^syntax: L1:/m);
  assert.match(critNonStrict, /wse undo /);
  await restorePreimage(ctx.stateDir, join(ctx.rootDir, 'deployment-prod/config.json'));
  assert.equal(await readFile(join(ctx.rootDir, 'deployment-prod/config.json'), 'utf8'), '{"port": 8080}\n');
});

test('workspaceEdit handles at-anchors, line ranges, 3-level old match, syntax gate, and restorePreimage rollback', async t => {
  const ctx = await makeCtx(t);
  const initial = [
    'export function calc(a, b) {',
    '  const sum = a + b;',
    '  return sum;',
    '}',
    '',
    'const pipe = a | b;',
  ].join('\n');
  await workspaceWrite({ path: 'app.mjs', text: `${initial}\n` }, ctx);

  // Anchor edit: replace line, insert after (`+`), and delete (`''`)
  const h2 = lineHash('  const sum = a + b;');
  const h3 = lineHash('  return sum;');
  const h5 = lineHash('');
  const e1 = await workspaceEdit({
    path: 'app.mjs',
    edits: [
      { at: `2:${h2}-3:${h3}`, newString: '  return a + b;' },
      { at: `1:${lineHash('export function calc(a, b) {')}+`, new: '  // fast path' },
      { at: `5:${h5}`, new: '' },
    ],
  }, ctx);
  assert.ok(e1.split('\n')[0].length <= 160);
  assert.match(e1.split('\n')[0], /^EDIT app\.mjs \(3 replacements, \d+ lines\)$/);
  assert.match(e1, /^\d+:[a-z0-9]{2}\|  \/\/ fast path$/m);
  assert.match(e1, /^\d+:[a-z0-9]{2}\|  return a \+ b;$/m);

  // Shifted anchor relocation (`const pipe = a | b;` moved from line 6 to line 5) & contextPreview
  const eReloc = await workspaceEdit({ path: 'app.mjs', at: `6:${lineHash('const pipe = a | b;')}`, new: 'const pipe = a | b; // ok' }, ctx);
  assert.match(eReloc.split('\n')[0], /1 relocated/);
  assert.match(eReloc, /^\d+:[a-z0-9]{2}\|const pipe = a \| b; \/\/ ok$/m);

  // Line-range edit + version conflict check
  const curSt = await statFile(join(ctx.rootDir, 'app.mjs'));
  await assert.rejects(
    workspaceEdit({ path: 'app.mjs', startLine: 4, endLine: 4, new: '} // err', version: '0:0:0' }, ctx),
    /WORKSPACE_CONFLICT/,
  );
  const eLineRange = await workspaceEdit({ path: 'app.mjs', startLine: 4, endLine: 4, new: '} // end calc', version: statVersion(curSt) }, ctx);
  assert.match(eLineRange.split('\n')[0], /^EDIT app\.mjs \(1 replacement, 5 lines\)$/);

  // 3-level old match (multi-line indent shift) + preview=false + no gateway repair + preimage id (without '|')
  const eIndent = await workspaceEdit({ path: 'app.mjs', old: '// fast path\nreturn a + b;', new: '// fast path\nreturn (a + b) * 1;', preview: false }, ctx);
  assert.match(eIndent.split('\n')[0], /indent-adjusted/);
  assert.doesNotMatch(eIndent, /\|/); // preview=false omits anchor preview
  assert.match(eIndent, /^preimage: id=([a-z0-9-]+) \(wse undo \1\)$/m);
  assert.match(await readFile(join(ctx.rootDir, 'app.mjs'), 'utf8'), /^  return \(a \+ b\) \* 1;$/m);

  // Critical path edit warns with preimage backup id and wse undo, and rejects invalid syntax pre-replace
  const relaxed = { ...ctx, strictCritical: false };
  await workspaceWrite({ path: 'providers/test/.env', text: 'KEY=val1\n' }, relaxed);
  const eCrit = await workspaceEdit({ path: 'providers/test/.env', old: 'KEY=val1', new: 'KEY=val2' }, relaxed);
  assert.match(eCrit, /CRITICAL PATH BACKUP.*id=([a-z0-9-]+).*wse undo \1/);

  await workspaceWrite({ path: 'deployment/config.json', text: '{\n  "port": 9000\n}\n' }, ctx);
  await assert.rejects(
    workspaceEdit({ path: 'deployment/config.json', old: '"port": 9000', new: '"port": }' }, ctx),
    /WORKSPACE_SYNTAX_ERROR: deployment\/config\.json \(L2:/,
  );
  assert.equal(await readFile(join(ctx.rootDir, 'deployment/config.json'), 'utf8'), '{\n  "port": 9000\n}\n');
  assert.equal((await readdir(join(ctx.rootDir, 'deployment'))).some(n => n.startsWith('.wse-')), false);

  await assert.rejects(
    workspaceEdit({ path: 'app.mjs', edits: [{ oldString: 'a \\vert{} b', newString: 'x' }] }, ctx),
    /WORKSPACE_EDIT_NOT_FOUND/,
  );

  // Near-exact miss (>=0.9) keeps transport corruption hint
  await assert.rejects(
    workspaceEdit({ path: 'app.mjs', edits: [{ oldString: 'export function calc(a, b) {\n  // fast path\n  return (a + b) * 2;\n} // end calc', newString: 'x' }] }, ctx),
    /payload may be corrupted in transport/,
  );

  // Broken edit writes file and reports syntax: diagnostic, which can be rolled back via restorePreimage
  const beforeBroken = await readFile(join(ctx.rootDir, 'app.mjs'), 'utf8');
  const eBad = await workspaceEdit({ path: 'app.mjs', startLine: 1, endLine: 1, new: 'export function calc(a, b) {{{' }, ctx);
  assert.match(eBad.split('\n')[0], /syntax error/);
  assert.match(eBad, /^syntax: L/m);
  const undone = await restorePreimage(ctx.stateDir, join(ctx.rootDir, 'app.mjs'));
  assert.equal(undone.action, 'restored');
  assert.equal(await readFile(join(ctx.rootDir, 'app.mjs'), 'utf8'), beforeBroken);
});

test('passed checks stay compact and unsupported checks are explicit', async t => {
  const ctx = await makeCtx(t);
  await assert.rejects(workspaceWrite({ path: 'deployment/.env', text: 'KEY=val' }, ctx), /skipped: unsupported-extension/);
  const notes = await workspaceWrite({ path: 'notes.txt', text: '1' }, ctx);
  assert.match(notes, /syntax: skipped .*unsupported-extension/);
  for (const path of ['data.json', 'deployment/config.json']) {
    const write = await workspaceWrite({ path, text: '1' }, ctx);
    const edit = await workspaceEdit({ path, old: '1', new: '2', preview: false }, ctx);
    for (const receipt of [write, edit]) {
      assert.doesNotMatch(receipt, /syntax|skipped/i);
      assert.equal(receipt.split('\n').length, 2);
    }
  }
});

test('integrity === resynced blocks workspaceWrite and workspaceEdit cleanly', async t => {
  const ctx = await makeCtx(t);
  await workspaceWrite({ path: 'safe.txt', text: 'original\n' }, ctx);

  await assert.rejects(
    workspaceWrite({ path: 'safe.txt', text: 'corrupted\n' }, { ...ctx, integrity: 'resynced' }),
    /WORKSPACE_TRANSPORT_RESYNCED/,
  );
  await assert.rejects(
    workspaceEdit({ path: 'safe.txt', old: 'original', new: 'corrupted' }, { ...ctx, integrity: 'resynced' }),
    /WORKSPACE_TRANSPORT_RESYNCED/,
  );
  assert.equal(await readFile(join(ctx.rootDir, 'safe.txt'), 'utf8'), 'original\n');
});

test('range anchors detect equal-length interior changes across contexts until a fresh read', async t => {
  const ctx = await makeCtx(t);
  const path = 'list.txt', file = join(ctx.rootDir, path);
  await mkdir(ctx.rootDir);
  await writeFile(file, 'first\nold\nlast\n');
  const shown = await workspaceRead({ paths: [path, 'missing'] }, ctx);
  const tag = n => shown.split('\n').find(row => row.startsWith(n + ':')).split('|')[0];
  const edits = [{ at: tag(1) + '-' + tag(3), new: 'first\nbot\nlast' }];
  const version = shown.match(/version=([0-9:]+)/)[1];
  await writeFile(file, 'first\nnew\nlast\n');
  await workspaceRead({ paths: [path] }, { ...ctx, stateDir: ctx.stateDir + '-other' });
  await assert.rejects(workspaceEdit({ path, edits }, { ...ctx }), /WORKSPACE_CONFLICT.*re-read/);
  assert.equal(await readFile(file, 'utf8'), 'first\nnew\nlast\n');
  assert.deepEqual(await readJournal(ctx.stateDir), []);
  await writeFile(file, 'first\nhuman\nlast\n');
  await workspaceRead({ paths: [path] }, ctx);
  await assert.rejects(workspaceEdit({ path, edits, version }, ctx), /WORKSPACE_CONFLICT/);
  await workspaceEdit({ path, edits }, ctx);
  assert.equal(await readFile(file, 'utf8'), 'first\nbot\nlast\n');
});

test('strict configs require completed validation at and beyond 2 MiB, ordinary receipts show skips', async t => {
  const ctx = await makeCtx(t);
  const path = 'deployments/demo/config.json', file = join(ctx.rootDir, path);
  await mkdir(join(ctx.rootDir, 'deployments/demo'), { recursive: true });
  const limit = 2 * 1024 * 1024;
  const original = '{"k":1}'.padEnd(limit + 1);
  await writeFile(file, original);
  await assert.rejects(workspaceWrite({ path, text: '{'.padEnd(limit) }, ctx), /WORKSPACE_SYNTAX_ERROR.*L1:/);
  await assert.rejects(workspaceWrite({ path, text: original }, ctx), /skipped: too-large/);
  await assert.rejects(workspaceEdit({ path, old: '1', new: '?' }, ctx), /skipped: too-large/);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.deepEqual(await readJournal(ctx.stateDir, { includePending: true }), []);
  assert.match(await workspaceWrite({ path: 'ordinary.json', text: original }, ctx), /skipped .*too-large/);
  assert.match(await workspaceEdit({ path: 'ordinary.json', old: '1', new: '2' }, ctx), /skipped .*too-large/);
});
