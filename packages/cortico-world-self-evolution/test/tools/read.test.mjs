import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lineHash, utf8ByteLength } from '../../src/algos/lines.mjs';
import { statFile, statVersion } from '../../src/io/fsx.mjs';
import { workspaceRead } from '../../src/tools/read.mjs';

async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wse-read-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('workspaceRead renders N:hh| anchors, supports withHash=false, flat ranges, and <=160c status line', async t => {
  const root = await makeTempDir(t);
  const lines = Array.from({ length: 30 }, (_, i) => `const line_${i + 1} = ${i + 1};`);
  await writeFile(join(root, 'src.mjs'), `${lines.join('\n')}\n`, 'utf8');

  const full = await workspaceRead({ paths: ['src.mjs'] }, { rootDir: root });
  const head = full.split('\n')[0];
  assert.ok(head.length <= 160);
  assert.match(head, /^READ src\.mjs L1-30\/30 \(/);
  assert.ok(full.includes(`1:${lineHash('const line_1 = 1;')}|const line_1 = 1;`));
  assert.ok(full.includes(`30:${lineHash('const line_30 = 30;')}|const line_30 = 30;`));

  const noHash = await workspaceRead({ paths: ['src.mjs:10-12'] }, { rootDir: root, withHash: false });
  assert.match(noHash.split('\n')[0], /^READ src\.mjs L10-12\/30 \(/);
  assert.ok(noHash.includes('10|const line_10 = 10;'));
  assert.equal(noHash.includes(`10:${lineHash('const line_10 = 10;')}|`), false);

  const tail = await workspaceRead({ paths: ['src.mjs:-4'] }, { rootDir: root });
  assert.match(tail.split('\n')[0], /^READ src\.mjs L27-30\/30 \(/);
  assert.ok(tail.includes('27:'));
  assert.equal(tail.includes('26:'), false);

  const openEnd = await workspaceRead({ paths: ['src.mjs:25-'] }, { rootDir: root });
  assert.match(openEnd.split('\n')[0], /^READ src\.mjs L25-30\/30 \(/);
  assert.ok(openEnd.includes('25:') && openEnd.includes('30:'));

  // Long path status line stays <= 160 chars
  const longDir = join(root, 'a'.repeat(70), 'b'.repeat(70));
  await mkdir(longDir, { recursive: true });
  const relLong = `${'a'.repeat(70)}/${'b'.repeat(70)}/very_long_file_name_for_status_cap.mjs`;
  await writeFile(join(root, relLong), 'export const ok = 1;\n', 'utf8');
  const longOut = await workspaceRead({ paths: [relLong] }, { rootDir: root });
  assert.ok(longOut.split('\n')[0].length <= 160);
});

test('workspaceRead locates #symbol and returns head+outline on un-ranged budget overflow', async t => {
  const root = await makeTempDir(t);
  const body = [
    'export function alpha() {',
    '  return 1;',
    '}',
    '',
    'export class Engine {',
    '  run(input) {',
    '    const v = input + 1;',
    '    return v;',
    '  }',
    '}',
    ...Array.from({ length: 40 }, (_, i) => `export function extraFn_${i}() {\n  return ${i};\n}`),
  ].join('\n');
  await writeFile(join(root, 'mod.mjs'), `${body}\n`, 'utf8');

  const symOut = await workspaceRead({ paths: ['mod.mjs#Engine.run'] }, { rootDir: root });
  assert.match(symOut.split('\n')[0], /^READ mod\.mjs#Engine\.run L6-9\/\d+/);
  assert.ok(symOut.includes('6:') && symOut.includes('9:'));
  assert.equal(symOut.includes('extraFn_0'), false);

  await assert.rejects(workspaceRead({ paths: ['mod.mjs#missingSym'] }, { rootDir: root }), /WORKSPACE_SYMBOL_NOT_FOUND/);

  // Un-ranged overflow returns head anchored lines + outline of remainder
  const over = await workspaceRead({ paths: ['mod.mjs'], budget: 600 }, { rootDir: root });
  const firstLine = over.split('\n')[0];
  assert.ok(firstLine.length <= 160);
  assert.match(firstLine, /^READ mod\.mjs L1-\d+\/\d+ \([^)]*truncated, next:\d+/);
  assert.match(over, /--- outline \(L\d+-\d+; continue with mod\.mjs:\d+- or #symbol\) ---/);
  assert.match(over, /fn extraFn_/);
});

test('workspaceRead water-fills multi-path budgets, rejects binaries, lists dirs, and accepts legacy aliases', async t => {
  const root = await makeTempDir(t);
  await mkdir(join(root, 'sub'), { recursive: true });
  await writeFile(join(root, 'tiny.txt'), 'hello\nworld\n', 'utf8');
  const bigLines = Array.from({ length: 120 }, (_, i) => `export const item_${i} = "${'x'.repeat(25)}";`).join('\n');
  await writeFile(join(root, 'big.mjs'), `${bigLines}\n`, 'utf8');
  await writeFile(join(root, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42, 0x43]));
  await writeFile(join(root, 'sub', 'old.mjs'), '1\n', 'utf8');
  await writeFile(join(root, 'sub', 'new.mjs'), '2\n', 'utf8');
  await utimes(join(root, 'sub', 'old.mjs'), 1_700_000_000, 1_700_000_000);
  await utimes(join(root, 'sub', 'new.mjs'), 1_700_005_000, 1_700_005_000);

  // Multi-path waterFill keeps tiny.txt intact while truncating big.mjs within budget
  const batch = await workspaceRead({ paths: ['tiny.txt', 'big.mjs', 'bin.dat'], budget: 900 }, { rootDir: root });
  const batchHead = batch.split('\n')[0];
  assert.ok(batchHead.length <= 160);
  assert.match(batchHead, /^READ 3 paths \(/);
  assert.match(batchHead, /1 err/);
  assert.ok(batch.includes(`1:${lineHash('hello')}|hello`));
  assert.ok(batch.includes(`2:${lineHash('world')}|world`));
  assert.match(batch, /=== big\.mjs L1-\d+\/120 \([^)]*truncated/);
  assert.match(batch, /=== bin\.dat \(error\) ===\nWORKSPACE_BINARY_FILE/);

  // Single binary file throws WORKSPACE_BINARY_FILE; missing path throws WORKSPACE_NOT_FOUND
  await assert.rejects(workspaceRead({ paths: ['bin.dat'] }, { rootDir: root }), /WORKSPACE_BINARY_FILE/);
  await assert.rejects(workspaceRead({ paths: ['does-not-exist.mjs'] }, { rootDir: root }), /WORKSPACE_NOT_FOUND/);

  // Directory listing with depth, glob, sort=mtime
  const dirOut = await workspaceRead({ path: '.', depth: 2, glob: '*.mjs', sort: 'mtime' }, { rootDir: root });
  assert.match(dirOut.split('\n')[0], /^READ \. \(\d+ entries, depth=2\)/);
  assert.ok(dirOut.indexOf('sub/new.mjs') < dirOut.indexOf('sub/old.mjs'));
  assert.equal(dirOut.includes('tiny.txt'), false);

  // Legacy aliases: single path + startLine/endLine/maxLines, paths as object array, maxTotalChars, version check
  const legacySingle = await workspaceRead({ path: 'big.mjs', startLine: 5, endLine: 20, maxLines: 3, maxTotalChars: 4000 }, { rootDir: root });
  assert.match(legacySingle.split('\n')[0], /^READ big\.mjs L5-7\/120/);

  const legacyBatch = await workspaceRead({ paths: [{ path: 'big.mjs', startLine: 10, maxLines: 2 }, { path: 'tiny.txt' }] }, { rootDir: root });
  assert.match(legacyBatch, /=== big\.mjs L10-11\/120/);
  assert.match(legacyBatch, /=== tiny\.txt L1-2\/2/);

  const st = await statFile(join(root, 'tiny.txt'));
  const verOk = await workspaceRead({ path: 'tiny.txt', version: statVersion(st) }, { rootDir: root });
  assert.match(verOk, /1:[a-z0-9]{2}\|hello/);
  await assert.rejects(workspaceRead({ path: 'tiny.txt', version: '0:0:0' }, { rootDir: root }), /WORKSPACE_CONFLICT/);

  // >4MiB streaming read path
  const hugeLine = `${'y'.repeat(120)}\n`;
  const hugeCount = Math.ceil((4 * 1024 * 1024 + 4096) / utf8ByteLength(hugeLine));
  await writeFile(join(root, 'huge.log'), hugeLine.repeat(hugeCount), 'utf8');
  const hugeTail = await workspaceRead({ paths: ['huge.log:-3'] }, { rootDir: root });
  assert.match(hugeTail.split('\n')[0], new RegExp(`^READ huge\\.log L${hugeCount - 2}-${hugeCount}/${hugeCount}`));
});

test('WSE-P2-04: workspaceRead supports #symbol across md/py/sh/js, literal # filenames, batch #symbols, and ambiguous symbol hints', async t => {
  const root = await makeTempDir(t);
  await writeFile(join(root, 'doc.md'), [
    '# 概述',
    'intro',
    '## Quick Start',
    'step 1',
    '## 中文 标题',
    '内容 A',
    '## Issue #42',
    'details',
    '## C#',
    'dotnet',
  ].join('\n') + '\n', 'utf8');

  await writeFile(join(root, 'worker.py'), [
    'class Cls2:',
    '    def step(self):',
    '        return "py-ok"',
    '',
    'def helper():',
    '    return 1',
  ].join('\n') + '\n', 'utf8');

  await writeFile(join(root, 'mod.mjs'), [
    'export function fn1() {',
    '  return "js-ok";',
    '}',
    'export class A {',
    '  dup() { return 1; }',
    '}',
    'export class B {',
    '  dup() { return 2; }',
    '}',
  ].join('\n') + '\n', 'utf8');

  await writeFile(join(root, 'issue#42.md'), [
    '# Literal File',
    '## Section',
    'line 3',
    'line 4',
  ].join('\n') + '\n', 'utf8');

  await writeFile(join(root, 'setup.sh'), [
    'setup_env() {',
    '  echo "sh-ok"',
    '}',
  ].join('\n') + '\n', 'utf8');

  // Markdown headings with spaces, Chinese, `#`, and slug fallback
  const zhOut = await workspaceRead({ paths: ['doc.md#中文 标题'] }, { rootDir: root });
  assert.match(zhOut.split('\n')[0], /^READ doc\.md#中文 标题 L5-6\/10/);
  assert.match(zhOut, /内容 A/);

  const hashSym = await workspaceRead({ paths: ['doc.md#Issue #42'] }, { rootDir: root });
  assert.match(hashSym.split('\n')[0], /^READ doc\.md#Issue #42 L7-8\/10/);
  assert.match(hashSym, /details/);

  const csharp = await workspaceRead({ paths: ['doc.md#C#'] }, { rootDir: root });
  assert.match(csharp.split('\n')[0], /^READ doc\.md#C# L9-10\/10/);

  const slugOut = await workspaceRead({ paths: ['doc.md#quick-start'] }, { rootDir: root });
  assert.match(slugOut.split('\n')[0], /^READ doc\.md#Quick Start L3-4\/10/);

  // Real filename containing `#` must not be mis-parsed as symbol (with and without range/symbol)
  const litFile = await workspaceRead({ paths: ['issue#42.md'] }, { rootDir: root });
  assert.match(litFile.split('\n')[0], /^READ issue#42\.md L1-4\/4/);
  assert.match(litFile, /# Literal File/);

  const litRange = await workspaceRead({ paths: ['issue#42.md:2-3'] }, { rootDir: root });
  assert.match(litRange.split('\n')[0], /^READ issue#42\.md L2-3\/4/);
  assert.match(litRange, /line 3/);

  const litSym = await workspaceRead({ paths: ['issue#42.md#Section'] }, { rootDir: root });
  assert.match(litSym.split('\n')[0], /^READ issue#42\.md#Section L2-4\/4/);

  const shOut = await workspaceRead({ paths: ['setup.sh#setup_env'] }, { rootDir: root });
  assert.match(shOut.split('\n')[0], /^READ setup\.sh#setup_env L1-3\/3/);
  assert.match(shOut, /sh-ok/);

  // Batch multi-file #symbol read and partial symbol error with outline hint
  const batch = await workspaceRead({ paths: ['mod.mjs#fn1', 'worker.py#Cls2', 'doc.md#中文 标题'] }, { rootDir: root });
  assert.match(batch.split('\n')[0], /^READ 3 paths \(/);
  assert.match(batch, /=== mod\.mjs#fn1 L1-3\/9/);
  assert.match(batch, /=== worker\.py#Cls2 L1-3\/6/);
  assert.match(batch, /=== doc\.md#中文 标题 L5-6\/10/);

  const batchErr = await workspaceRead({ paths: ['mod.mjs#fn1', 'worker.py#missingSym'] }, { rootDir: root });
  assert.match(batchErr.split('\n')[0], /^READ 2 paths \(.*, 1 err\)$/);
  assert.match(batchErr, /=== worker\.py \(error\) ===\nWORKSPACE_SYMBOL_NOT_FOUND: symbol "missingSym" not found in worker\.py\nL1-3 class Cls2/);

  // Ambiguous short method `dup` fails with WORKSPACE_SYMBOL_NOT_FOUND + matching candidates in outline hint
  await assert.rejects(
    workspaceRead({ paths: ['mod.mjs#dup'] }, { rootDir: root }),
    err => /WORKSPACE_SYMBOL_NOT_FOUND/.test(err.message) && /A\.dup/.test(err.message) && /B\.dup/.test(err.message),
  );
});

test('W2 & W3: workspaceRead clips >400B lines in wide reads, preserves full lines in <=3-line ranges, and applies 15% explicit-range slack', async t => {
  const root = await makeTempDir(t);
  const hugeMeta = '@Metadata(d2={"' + 'K'.repeat(520) + '"})';
  const metaHash = lineHash(hugeMeta);
  await writeFile(join(root, 'Meta.kt'), ['package demo', hugeMeta, 'class Foo', 'fun bar() {}'].join('\n') + '\n', 'utf8');

  const fullRead = await workspaceRead({ paths: ['Meta.kt'] }, { rootDir: root });
  const line2 = fullRead.split('\n').find(l => l.startsWith('2:'));
  assert.ok(line2?.startsWith(`2:${metaHash}|`), `expected unclipped hash 2:${metaHash}|, got ${line2}`);
  assert.match(line2, /…\[\+\d+ B\]$/);

  const narrowRead = await workspaceRead({ paths: ['Meta.kt:2-2'] }, { rootDir: root });
  assert.ok(narrowRead.includes(`2:${metaHash}|${hugeMeta}`), 'explicit <=3-line read must not clip long line');

  // W3: explicit range slightly above budget (<=15% slack) returns untruncated; >15% still truncates
  const rows = Array.from({ length: 20 }, (_, i) => `const r_${String(i + 1).padStart(2, '0')} = "${'x'.repeat(30)}";`);
  await writeFile(join(root, 'slack.mjs'), rows.join('\n') + '\n', 'utf8');
  const exact = await workspaceRead({ paths: ['slack.mjs:1-20'] }, { rootDir: root });
  const bodyBytes = utf8ByteLength(exact.split('\n').slice(1).join('\n'));
  // Budget ~92% of bodyBytes -> remaining ~8% <= 15% -> must NOT truncate
  const withinSlack = await workspaceRead({ paths: ['slack.mjs:1-20'], budget: Math.floor(bodyBytes * 0.92) }, { rootDir: root });
  assert.doesNotMatch(withinSlack.split('\n')[0], /truncated/);
  assert.ok(withinSlack.includes('r_20'));
  // Budget ~70% of bodyBytes -> remaining ~43% > 15% -> must truncate
  const overSlack = await workspaceRead({ paths: ['slack.mjs:1-20'], budget: Math.floor(bodyBytes * 0.70) }, { rootDir: root });
  assert.match(overSlack.split('\n')[0], /truncated/);
});
