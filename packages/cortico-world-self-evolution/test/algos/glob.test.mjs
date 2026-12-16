import assert from 'node:assert/strict';
import test from 'node:test';
import { compileGlob, parsePathRange } from '../../src/algos/glob.mjs';

test('compileGlob supports *, **, ?, [...], and brace expansion', () => {
  const mjsOrTs = compileGlob('src/**/*.{mjs,ts}');
  assert.equal(mjsOrTs('src/algos/lines.mjs'), true);
  assert.equal(mjsOrTs('src/index.ts'), true);
  assert.equal(mjsOrTs('test/lines.mjs'), false);

  const baseOnly = compileGlob('*.test.mjs');
  assert.equal(baseOnly('test/algos/glob.test.mjs'), true);
  assert.equal(baseOnly('test\\algos\\glob.test.mjs'), true);

  const negClass = compileGlob('file[!0-9].txt');
  assert.equal(negClass('filea.txt'), true);
  assert.equal(negClass('file5.txt'), false);

  // Escaped wildcards, nested braces, and invalid character classes
  const escStar = compileGlob('a\\*b');
  assert.equal(escStar('a*b'), true);
  assert.equal(escStar('a/b'), false);
  assert.equal(escStar('axb'), false);

  const escBraces = compileGlob('a\\{b\\}{c,d}');
  assert.equal(escBraces('a{b}c'), true);
  assert.equal(escBraces('a{b}d'), true);
  assert.equal(escBraces('ab'), false);

  const nestedBraces = compileGlob('src/{a,{b,c}}.mjs');
  assert.equal(nestedBraces('src/a.mjs'), true);
  assert.equal(nestedBraces('src/b.mjs'), true);
  assert.equal(nestedBraces('src/c.mjs'), true);
  assert.equal(nestedBraces('src/d.mjs'), false);

  const invalidClass = compileGlob('a[z-a]b');
  assert.equal(invalidClass('a[z-a]b'), true);
  assert.equal(invalidClass('aab'), false);

  assert.throws(() => compileGlob('  '), TypeError);
});

test('parsePathRange parses line ranges, tail syntax, symbols, and Windows drive paths', () => {
  assert.deepEqual(parsePathRange('a.mjs:120-220'), { path: 'a.mjs', startLine: 120, endLine: 220 });
  assert.deepEqual(parsePathRange('a.mjs:300-'), { path: 'a.mjs', startLine: 300 });
  assert.deepEqual(parsePathRange('app.log:-80'), { path: 'app.log', startLine: -80 });
  assert.deepEqual(parsePathRange('a.mjs:42'), { path: 'a.mjs', startLine: 42, endLine: 42 });
  assert.deepEqual(parsePathRange('a.mjs'), { path: 'a.mjs' });
  assert.deepEqual(parsePathRange('a.mjs#parseCalls'), { path: 'a.mjs', symbol: 'parseCalls' });
  assert.deepEqual(parsePathRange('src/a.mjs#Engine.run:10-20'), { path: 'src/a.mjs', symbol: 'Engine.run', startLine: 10, endLine: 20 });
  assert.deepEqual(parsePathRange('doc.md#My Heading'), { path: 'doc.md', symbol: 'My Heading' });
  assert.deepEqual(parsePathRange('doc.md#中文 标题'), { path: 'doc.md', symbol: '中文 标题' });
  assert.deepEqual(parsePathRange('doc.md#Step 1: Intro'), { path: 'doc.md', symbol: 'Step 1: Intro' });
  assert.deepEqual(parsePathRange('doc.md#C#'), { path: 'doc.md', symbol: 'C#' });
  assert.deepEqual(parsePathRange('a.mjs#   '), { path: 'a.mjs#' });

  // Windows drive letters must not be split as line ranges
  assert.deepEqual(parsePathRange('C:\\foo\\a.mjs:10-20'), { path: 'C:\\foo\\a.mjs', startLine: 10, endLine: 20 });
  assert.deepEqual(parsePathRange('C:\\foo\\a.mjs'), { path: 'C:\\foo\\a.mjs' });
  assert.deepEqual(parsePathRange('C:a.mjs:5-9'), { path: 'C:a.mjs', startLine: 5, endLine: 9 });
  assert.deepEqual(parsePathRange('C:123'), { path: 'C:123' });

  // Non-range colons and directory # are preserved
  assert.deepEqual(parsePathRange('notes/12:30-log.txt'), { path: 'notes/12:30-log.txt' });
  assert.deepEqual(parsePathRange('dir#1/a.mjs'), { path: 'dir#1/a.mjs' });

  assert.throws(() => parsePathRange('a.mjs:0'), TypeError);
  assert.throws(() => parsePathRange('a.mjs:20-10'), TypeError);
  assert.throws(() => parsePathRange('a.mjs:-0'), TypeError);
});

test('drive colons, UNC paths and slice separators remain independent', () => {
  const path = 'C:\\foo\\bar.js';
  assert.deepEqual(parsePathRange(path), { path });
  assert.deepEqual(parsePathRange(path + ':10-20'), { path, startLine: 10, endLine: 20 });
  assert.deepEqual(parsePathRange('C:/foo/bar.js:-50'), { path: 'C:/foo/bar.js', startLine: -50 });
  assert.deepEqual(parsePathRange(path + '#myFn'), { path, symbol: 'myFn' });
  assert.deepEqual(parsePathRange('D:-50'), { path: 'D:-50' });
  const unc = '\\\\server\\share\\lib.js';
  assert.deepEqual(parsePathRange(unc + '#fn:2-'), { path: unc, symbol: 'fn', startLine: 2 });
});
