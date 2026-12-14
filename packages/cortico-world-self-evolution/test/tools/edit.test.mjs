import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lineHash } from '../../src/algos/lines.mjs';
import { restorePreimage, statFile, statVersion } from '../../src/io/fsx.mjs';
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
  assert.match(w1.split('\n')[0], /^WRITE bin\/run\.sh \(\d+B, 2 lines, created, \+x\)$/);
  assert.equal(Number((await stat(join(ctx.rootDir, 'bin/run.sh'))).mode & 0o111) !== 0, true);

  // Append + legacy executable alias + non-blocking syntax error
  const w2 = await workspaceWrite({ path: 'broken.mjs', text: 'const a = 1;\n', executable: true }, ctx);
  assert.doesNotMatch(w2, /syntax:/);
  const wAppend = await workspaceWrite({ path: 'broken.mjs', text: 'const b = ;\n', append: true }, ctx);
  assert.match(wAppend.split('\n')[0], /^WRITE broken\.mjs \(\d+B, 2 lines, appended, syntax error\)$/);
  assert.match(wAppend, /^syntax: L2:11 /m);
  assert.equal(await readFile(join(ctx.rootDir, 'broken.mjs'), 'utf8'), 'const a = 1;\nconst b = ;\n');

  // Version check detects conflict
  const st = await statFile(join(ctx.rootDir, 'broken.mjs'));
  await assert.rejects(workspaceWrite({ path: 'broken.mjs', text: 'ok\n', version: '1:1:1' }, ctx), /WORKSPACE_CONFLICT/);
  const wVer = await workspaceWrite({ path: 'broken.mjs', text: 'export const ok = 1;\n', version: statVersion(st) }, ctx);
  assert.match(wVer.split('\n')[0], /^WRITE broken\.mjs \(\d+B, 1 lines, replaced\)$/);

  // Critical path emits preimage backup id + wse undo hint without blocking
  const crit = await workspaceWrite({ path: 'deployment-prod/config.json', text: '{"port": 8080}\n' }, ctx);
  assert.match(crit, /CRITICAL PATH BACKUP.*id=([a-z0-9-]+).*wse undo \1/);
  const critBroken = await workspaceWrite({ path: 'deployment-prod/config.json', text: '{"port": }\n' }, ctx);
  assert.match(critBroken, /^syntax: L1:/m);
  assert.match(critBroken, /wse undo /);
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

  // 3-level old match (multi-line indent shift) + preview=false + no gateway repair
  const eIndent = await workspaceEdit({ path: 'app.mjs', old: '// fast path\nreturn a + b;', new: '// fast path\nreturn (a + b) * 1;', preview: false }, ctx);
  assert.match(eIndent.split('\n')[0], /indent-adjusted/);
  assert.doesNotMatch(eIndent, /\|/); // preview=false omits anchor preview
  assert.match(await readFile(join(ctx.rootDir, 'app.mjs'), 'utf8'), /^  return \(a \+ b\) \* 1;$/m);

  // Critical path edit warns with preimage backup id and wse undo
  await workspaceWrite({ path: 'providers/test/.env', text: 'KEY=val1\n' }, ctx);
  const eCrit = await workspaceEdit({ path: 'providers/test/.env', old: 'KEY=val1', new: 'KEY=val2' }, ctx);
  assert.match(eCrit, /CRITICAL PATH BACKUP.*id=([a-z0-9-]+).*wse undo \1/);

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
