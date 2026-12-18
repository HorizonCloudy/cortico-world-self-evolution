import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lineHash } from '../../src/algos/lines.mjs';
import { workspaceEdit } from '../../src/tools/edit.mjs';
import { JobManager } from '../../src/io/jobs.mjs';
import { workspaceSearch } from '../../src/tools/search.mjs';
import { setTimeout as sleep } from 'node:timers/promises';

async function makeFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'wse-search-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, '.git'), { recursive: true });
  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(root, '.secret'), { recursive: true });

  await writeFile(join(root, '.gitignore'), '*.ignored\n', 'utf8');
  await writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\ntokenHit\n', 'utf8');
  await writeFile(join(root, 'node_modules', 'pkg', 'dep.js'), 'export const tokenHit = "nm";\n', 'utf8');
  await writeFile(join(root, '.secret', 'env.txt'), 'tokenHit=hidden\n', 'utf8');
  await writeFile(join(root, 'notes.ignored'), 'tokenHit in gitignore\n', 'utf8');
  await writeFile(join(root, 'src', 'a.mjs'), [
    '// header comment',
    'const tokenHit = 1;',
    'const mid = 2;',
    'const regexSpec = "a+b[0]";',
    'return tokenHit + 10;',
  ].join('\n') + '\n', 'utf8');
  await writeFile(join(root, 'src', 'b.mjs'), 'export const tokenHit = 2;\nexport const other = 3;\n', 'utf8');
  await writeFile(join(root, 'src', 'bin.dat'), Buffer.from([0x74, 0x6f, 0x6b, 0x00, 0x01]));

  await utimes(join(root, 'src', 'a.mjs'), 1_700_000_000, 1_700_000_000);
  await utimes(join(root, 'src', 'b.mjs'), 1_700_005_000, 1_700_005_000);
  return root;
}

test('workspaceSearch returns grouped N:hh| anchors usable in workspaceEdit, supports literal/context/filesOnly/max/all', async t => {
  const root = await makeFixture(t);

  // Default all:false skips .git, node_modules, hidden, gitignored and reports skipped
  const res = await workspaceSearch({ pattern: 'tokenHit' }, { rootDir: root });
  const head = res.split('\n')[0];
  assert.ok(head.length <= 160);
  assert.match(head, /^SEARCH "tokenHit" 3 hits in 2 files \(skipped: /);
  assert.match(head, /git=1/);
  assert.match(head, /node_modules=1/);
  assert.match(head, /hidden=/);
  assert.match(head, /gitignore=yes/);
  assert.match(res, /pass all:true to include/);
  assert.ok(res.includes(`2:${lineHash('const tokenHit = 1;')}|const tokenHit = 1;`));
  assert.equal(res.includes('dep.js'), false);
  assert.equal(res.includes('notes.ignored'), false);

  // Returned anchor from search works directly in workspaceEdit
  const anchor = `2:${lineHash('const tokenHit = 1;')}`;
  await workspaceEdit({ path: 'src/a.mjs', edits: [{ at: anchor, newString: 'const tokenHit = 99;' }] }, { rootDir: root });
  assert.match(await readFile(join(root, 'src', 'a.mjs'), 'utf8'), /const tokenHit = 99;/);

  // all:true searches inside .git, node_modules, hidden, and .gitignore targets, with no skipped notice
  const allRes = await workspaceSearch({ pattern: 'tokenHit', all: true }, { rootDir: root });
  assert.doesNotMatch(allRes.split('\n')[0], /skipped:/);
  assert.match(allRes.split('\n')[0], /^SEARCH "tokenHit" 7 hits in 6 files$/);
  assert.ok(allRes.includes('node_modules/pkg/dep.js'));
  assert.ok(allRes.includes('.git/HEAD'));
  assert.ok(allRes.includes('.secret/env.txt'));
  assert.ok(allRes.includes('notes.ignored'));

  // literal + context + max + filesOnly + legacy aliases
  const lit = await workspaceSearch({ pattern: 'a+b[0]', literal: true, context: 1 }, { rootDir: root });
  assert.match(lit.split('\n')[0], /^SEARCH "a\+b\[0\]" 1 hits in 1 files/);
  assert.ok(lit.includes(`3:${lineHash('const mid = 2;')}|const mid = 2;`));
  assert.ok(lit.includes(`4:${lineHash('const regexSpec = "a+b[0]";')}|const regexSpec = "a+b[0]";`));

  const capped = await workspaceSearch({ pattern: 'tokenHit', maxResults: 2, ignoreCase: true }, { rootDir: root });
  assert.match(capped.split('\n')[0], /^SEARCH "tokenHit" 3 hits in 2 files \(2 shown\)/);
  assert.match(capped, /1 more hits omitted/);

  const fo = await workspaceSearch({ pattern: 'tokenHit', filesOnly: true, all: true, max: 3 }, { rootDir: root });
  assert.match(fo.split('\n')[0], /^SEARCH "tokenHit" 7 hits in 6 files \(filesOnly, 3 shown\)$/);
  assert.equal(fo.includes('|'), false);
});

test('workspaceSearch lists newest files without pattern and supports Node fallback + 0 hits', async t => {
  const root = await makeFixture(t);

  // No pattern: lists files newest first (b.mjs before a.mjs)
  const list = await workspaceSearch({ glob: '*.mjs' }, { rootDir: root });
  assert.match(list.split('\n')[0], /^SEARCH files: 2 in \. \(skipped:/);
  assert.ok(list.indexOf('src/b.mjs') < list.indexOf('src/a.mjs'));

  // Forced Node fallback (rgBin: null) + withHash: false + includeHidden legacy alias
  const nodeRes = await workspaceSearch(
    { pattern: 'TOKENHIT', ignoreCase: true, includeHidden: true, maxChars: 4000 },
    { rootDir: root, rgBin: null, withHash: false },
  );
  assert.match(nodeRes.split('\n')[0], /^SEARCH "TOKENHIT" 4 hits in 3 files/);
  assert.ok(nodeRes.includes('1|tokenHit=hidden'));
  assert.equal(nodeRes.includes('dep.js'), false);

  // JS lookahead unsupported by rg Rust regex falls back seamlessly to Node
  const lookahead = await workspaceSearch({ pattern: 'tokenHit(?= = 2)' }, { rootDir: root });
  assert.match(lookahead.split('\n')[0], /^SEARCH "tokenHit\(\?= = 2\)" 1 hits in 1 files/);
  assert.ok(lookahead.includes('src/b.mjs'));

  // Zero matches returns clean status line without throwing; missing root throws WORKSPACE_NOT_FOUND
  const miss = await workspaceSearch({ pattern: 'NO_SUCH_SYMBOL_XYZ' }, { rootDir: root });
  assert.match(miss.split('\n')[0], /^SEARCH "NO_SUCH_SYMBOL_XYZ" 0 hits in 0 files/);
  await assert.rejects(workspaceSearch({ path: 'no-such-dir', pattern: 'x' }, { rootDir: root }), /WORKSPACE_NOT_FOUND/);

  // Budget truncation with long lines keeps output bounded and first line <= 160c
  const longText = Array.from({ length: 30 }, (_, i) => `const matchItem_${i} = "${'z'.repeat(80)}";`).join('\n');
  await writeFile(join(root, 'src', 'many.mjs'), `${longText}\n`, 'utf8');
  const budgeted = await workspaceSearch({ pattern: 'matchItem_', budget: 450 }, { rootDir: root });
  assert.ok(budgeted.split('\n')[0].length <= 160);
  assert.match(budgeted.split('\n')[0], /shown\)/);
  assert.match(budgeted, /more hits omitted/);
});

test('E2: workspaceSearch caps an explicit wait at the default wait', async t => {
  const base = await mkdtemp(join(tmpdir(), 'wse-search-cap-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  await mkdir(root, { recursive: true });
  const slowRg = join(base, 'slow-rg.mjs');
  await writeFile(slowRg, '#!/usr/bin/env node\nawait new Promise(r => setTimeout(r, 400));\nprocess.exit(1);\n', 'utf8');
  await chmod(slowRg, 0o755);
  const jobs = new JobManager({ stateDir: join(base, 'state') });
  t.after(() => jobs.dispose({ cancelAll: true }));

  const startedAt = Date.now();
  const bg = await workspaceSearch(
    { pattern: 'slow-result', wait: 60 },
    { rootDir: root, rgBin: slowRg, jobManager: jobs, defaultWaitSec: 0.05 },
  );
  assert.ok(Date.now() - startedAt < 300, 'explicit wait must be capped near 50ms');
  assert.match(bg, /^SEARCH bg id=\S+ \(running >50ms, wait 60s capped, path=\., will auto-wake on exit\)/);
  const id = bg.match(/^SEARCH bg id=(\S+)/)[1];
  await jobs.cancel(id);
});

test('workspaceSearch backgrounds after wait, writes the full result, wakes on completion, and cancels cleanly', async t => {
  const base = await mkdtemp(join(tmpdir(), 'wse-search-bg-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  await mkdir(root, { recursive: true });
  const slowRg = join(base, 'slow-rg.mjs');
  await writeFile(slowRg, '#!/usr/bin/env node\nawait new Promise(r => setTimeout(r, 180));\nprocess.exit(1);\n', 'utf8');
  const events = [];
  const jobs = new JobManager({ stateDir: join(base, 'state'), onEvent: rec => events.push(rec) });
  t.after(() => jobs.dispose({ cancelAll: true }));

  const bg = await workspaceSearch({ pattern: 'slow-result', wait: 0.02 }, { rootDir: root, rgBin: [process.execPath, slowRg], jobManager: jobs });
  assert.match(bg, /^SEARCH bg id=\S+ \(running >20ms, path=\., will auto-wake on exit\)/);
  const id = bg.match(/^SEARCH bg id=(\S+)/)[1];
  const logPath = bg.match(/^log: (.+)$/m)[1];
  for (let i = 0; i < 150 && events.length === 0; i++) await sleep(20);
  assert.equal(events.length, 1);
  assert.equal(events[0].id, id);
  assert.equal(events[0].status, 'done');
  assert.match(await readFile(logPath, 'utf8'), /^SEARCH "slow-result" 0 hits in 0 files/);
  const done = await jobs.wait(id, { waitSec: 0 });
  assert.equal(done.status, 'done');

  const slowerRg = join(base, 'slower-rg.mjs');
  await writeFile(slowerRg, '#!/usr/bin/env node\nawait new Promise(r => setTimeout(r, 30_000));\n', 'utf8');
  const cancelOut = await workspaceSearch({ pattern: 'cancel-me', wait: 0.01 }, { rootDir: root, rgBin: [process.execPath, slowerRg], jobManager: jobs });
  const cancelId = cancelOut.match(/^SEARCH bg id=(\S+)/)[1];
  const cancelled = await jobs.cancel(cancelId);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(jobs.list().find(job => job.id === cancelId).status, 'cancelled');
});

test('absolute paths with spaces and Unicode work through both search backends and anchored edits', async t => {
  const rootDir = await makeFixture(t);
  const path = join(rootDir, 'src', '带 空格.mjs');
  await writeFile(path, 'function myFn() {\r\n  return 41;\r\n}\r\n');
  const { workspaceRead } = await import('../../src/tools/read.mjs');
  const slice = await workspaceRead({ paths: [path + ':2-2'] }, { rootDir });
  const anchor = slice.match(/(2:\w\w)\|  return 41;/)[1];
  for (const rgBin of [undefined, null]) {
    const found = await workspaceSearch({ path, pattern: 'return 41' }, { rootDir, rgBin });
    assert.ok(found.includes(anchor + '|  return 41;'));
  }
  await workspaceEdit({ path, edits: [{ at: anchor, new: '  return 42;' }] }, { rootDir });
  assert.match(await workspaceRead({ paths: [path + '#myFn'] }, { rootDir }), /return 42/);
});

test('foreground search propagates cancellation through the job manager and Node fallback', async t => {
  const rootDir = await makeFixture(t);
  const jobManager = new JobManager({ stateDir: join(rootDir, '.state') });
  t.after(() => jobManager.dispose({ cancelAll: true }));
  const ctrl = new AbortController();
  const task = workspaceSearch({ pattern: 'abort' }, {
    rootDir, jobManager, signal: ctrl.signal, rgBin: [process.execPath, '-e', 'setTimeout(() => {}, 30000)', '--'],
  });
  setTimeout(() => ctrl.abort(), 70);
  await assert.rejects(task, { name: 'AbortError' });
  await assert.rejects(workspaceSearch({ pattern: 'abort' }, {
    rootDir, signal: ctrl.signal, rgBin: null,
  }), { name: 'AbortError' });
});
