import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { extractOutline, findSymbolRange, formatOutline } from '../../src/algos/outline.mjs';
import { utf8ByteLength } from '../../src/algos/lines.mjs';

test('extractOutline extracts JS/TS functions, classes, methods, exports, and ignores comments', () => {
  const js = [
    '/* function fakeInBlock() { */',
    '// const fakeLine = 1;',
    'export async function parseCalls(input) {',
    '  const url = "https://example.com";',
    '  return input;',
    '}',
    '',
    'export class Engine {',
    '  async run(arg) {',
    '    if (arg) { return 1; }',
    '    return 0;',
    '  }',
    '}',
    'export const LIMIT = 42;',
  ].join('\n');

  const entries = extractOutline(js, '.mjs');
  assert.deepEqual(entries, [
    { kind: 'fn', name: 'parseCalls', startLine: 3, endLine: 6 },
    { kind: 'class', name: 'Engine', startLine: 8, endLine: 13 },
    { kind: 'method', name: 'Engine.run', startLine: 9, endLine: 12 },
    { kind: 'const', name: 'LIMIT', startLine: 14, endLine: 14 },
  ]);
  assert.deepEqual(findSymbolRange(entries, 'run'), { kind: 'method', name: 'Engine.run', startLine: 9, endLine: 12 });
  assert.deepEqual(findSymbolRange(entries, 'Engine.run'), { kind: 'method', name: 'Engine.run', startLine: 9, endLine: 12 });
  assert.equal(findSymbolRange(entries, 'missing'), null);
});

test('extractOutline handles Python, Markdown (ignoring fenced code), Shell, and JSON', () => {
  const py = ['class Worker:', '    async def step(self):', '        return 1', '', 'def helper():', '    pass'].join('\n');
  assert.deepEqual(extractOutline(py, 'py'), [
    { kind: 'class', name: 'Worker', startLine: 1, endLine: 3 },
    { kind: 'fn', name: 'Worker.step', startLine: 2, endLine: 3 },
    { kind: 'fn', name: 'helper', startLine: 5, endLine: 6 },
  ]);

  const md = ['# Title', 'intro', '````markdown', '```bash', '# still fenced', '```', '````', '## Sub', 'text', '# Next'].join('\n');
  assert.deepEqual(extractOutline(md, '.md'), [
    { kind: 'h1', name: 'Title', startLine: 1, endLine: 9 },
    { kind: 'h2', name: 'Sub', startLine: 8, endLine: 9 },
    { kind: 'h1', name: 'Next', startLine: 10, endLine: 10 },
  ]);

  const multiLineCls = ['export class MultiLine', '  extends Base {', '  run(x) {', '    return x;', '  }', '}'].join('\n');
  assert.deepEqual(extractOutline(multiLineCls, '.ts'), [
    { kind: 'class', name: 'MultiLine', startLine: 1, endLine: 6 },
    { kind: 'method', name: 'MultiLine.run', startLine: 3, endLine: 5 },
  ]);

  const sh = ['setup_env() {', '  echo ok', '}', 'function cleanup {', '  rm -f x', '}'].join('\n');
  assert.deepEqual(extractOutline(sh, '.sh'), [
    { kind: 'fn', name: 'setup_env', startLine: 1, endLine: 3 },
    { kind: 'fn', name: 'cleanup', startLine: 4, endLine: 6 },
  ]);

  const json = ['{', '  "name": "self-evolution",', '  "scripts": {', '    "test": "node --test"', '  }', '}'].join('\n');
  assert.deepEqual(extractOutline(json, '.json'), [
    { kind: 'key', name: 'name', startLine: 2, endLine: 2 },
    { kind: 'key', name: 'scripts', startLine: 3, endLine: 5 },
  ]);
});

test('formatOutline and extractOutline respect maxBytes, maxEntries, startLine, and unknown ext', () => {
  const entries = Array.from({ length: 15 }, (_, i) => ({ kind: 'fn', name: `fn_${i}`, startLine: i * 10 + 1, endLine: i * 10 + 8 }));
  const text = formatOutline(entries, { maxBytes: 85 });
  assert.ok(utf8ByteLength(text) <= 85);
  assert.match(text, /^L1-8 fn fn_0/);
  assert.match(text, /\.\.\. \(\+\d+ more\)$/);

  const js = 'function a() {\n  return 1;\n}\nfunction b() {\n  return 2;\n}\nfunction c() {\n  return 3;\n}';
  assert.deepEqual(extractOutline(js, '.js', { startLine: 4, maxEntries: 1 }), [{ kind: 'fn', name: 'b', startLine: 4, endLine: 6 }]);
  assert.deepEqual(extractOutline(js, '.txt'), []);
});

test('extractOutline keeps single-line const/arrow declarations distinct from following functions', () => {
  const src = [
    "const ANCHOR_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';",
    'export const SINGLE_READ_BYTES = 12 * 1024;',
    'export const EXPLICIT_RANGE_CAP_BYTES = 40 * 1024;',
    'export const BATCH_READ_CAP_BYTES = 32 * 1024;',
    'export const sliceUtf8Head = (str, maxBytes) => sliceUtf8(str, maxBytes, false);',
    'export const detectFileEol = text => (text.includes("\\r\\n") ? "\\r\\n" : "\\n");',
    'export const normalizeEol = (text, eol) =>',
    "  (eol === '\\r\\n' ? text.replace(/\\r\\n/g, '\\r\\n') : text.replace(/\\r\\n/g, '\\n'));",
    'export const ASI_NO_SEMI = 99',
    'export function realWork(x) {',
    '  return x + 1;',
    '}',
  ].join('\n');
  assert.deepEqual(extractOutline(src, '.mjs'), [
    { kind: 'const', name: 'ANCHOR_CHARS', startLine: 1, endLine: 1 },
    { kind: 'const', name: 'SINGLE_READ_BYTES', startLine: 2, endLine: 2 },
    { kind: 'const', name: 'EXPLICIT_RANGE_CAP_BYTES', startLine: 3, endLine: 3 },
    { kind: 'const', name: 'BATCH_READ_CAP_BYTES', startLine: 4, endLine: 4 },
    { kind: 'fn', name: 'sliceUtf8Head', startLine: 5, endLine: 5 },
    { kind: 'fn', name: 'detectFileEol', startLine: 6, endLine: 6 },
    { kind: 'fn', name: 'normalizeEol', startLine: 7, endLine: 8 },
    { kind: 'const', name: 'ASI_NO_SEMI', startLine: 9, endLine: 9 },
    { kind: 'fn', name: 'realWork', startLine: 10, endLine: 12 },
  ]);
});

test('extractOutline ignores fake declarations inside JS multi-line templates and Python docstrings, and handles compact JSON', () => {
  const jsTpl = [
    'const tpl = `',
    'export function fakeInTpl() {',
    '  const x = {',
    '`;',
    'const withInterp = `head ${',
    '  format({ a: 1 })',
    '} tail',
    'export function fakeInTpl2() {`;',
    'export function realAfter() {',
    '  return 42;',
    '}',
  ].join('\n');
  assert.deepEqual(extractOutline(jsTpl, '.mjs'), [
    { kind: 'const', name: 'tpl', startLine: 1, endLine: 4 },
    { kind: 'const', name: 'withInterp', startLine: 5, endLine: 8 },
    { kind: 'fn', name: 'realAfter', startLine: 9, endLine: 11 },
  ]);

  const pyDoc = [
    'def foo():',
    '    """Example docstring:',
    'def fake_in_doc():',
    '    pass',
    'class FakeCls:',
    '    pass',
    '    """',
    '    return 1',
    '',
    'def bar():',
    "    '''single-quote doc",
    'def fake_single():',
    "    '''",
    '    return 2',
  ].join('\n');
  assert.deepEqual(extractOutline(pyDoc, '.py'), [
    { kind: 'fn', name: 'foo', startLine: 1, endLine: 8 },
    { kind: 'fn', name: 'bar', startLine: 10, endLine: 14 },
  ]);

  const compactJson = '{"a": 1, "b": 2, "c": {"x": 3}, "d": 4}';
  assert.deepEqual(extractOutline(compactJson, '.json'), [
    { kind: 'key', name: 'a', startLine: 1, endLine: 1 },
    { kind: 'key', name: 'b', startLine: 1, endLine: 1 },
    { kind: 'key', name: 'c', startLine: 1, endLine: 1 },
    { kind: 'key', name: 'd', startLine: 1, endLine: 1 },
  ]);

  // Verify on real repository files src/algos/lines.mjs & src/algos/budget.mjs
  const linesOutline = extractOutline(readFileSync(new URL('../../src/algos/lines.mjs', import.meta.url), 'utf8'), '.mjs');
  for (const sym of ['ANCHOR_CHARS', 'sliceUtf8Head', 'sliceUtf8Tail', 'detectFileEol']) {
    const r = findSymbolRange(linesOutline, sym);
    assert.ok(r && r.startLine === r.endLine, `expected single-line range for ${sym}, got ${JSON.stringify(r)}`);
  }
  const normR = findSymbolRange(linesOutline, 'normalizeEol');
  assert.ok(normR && normR.endLine - normR.startLine <= 1);
  const idxR = findSymbolRange(linesOutline, 'indexLines');
  assert.ok(idxR && idxR.endLine > idxR.startLine);

  const budgetOutline = extractOutline(readFileSync(new URL('../../src/algos/budget.mjs', import.meta.url), 'utf8'), '.mjs');
  for (const sym of ['SINGLE_READ_BYTES', 'EXPLICIT_RANGE_CAP_BYTES', 'BATCH_READ_CAP_BYTES']) {
    const r = findSymbolRange(budgetOutline, sym);
    assert.ok(r && r.startLine === r.endLine, `expected single-line range for ${sym}, got ${JSON.stringify(r)}`);
  }
});

test('WSE-P2-04: outline & findSymbolRange handle TS typed arrows, multiline Python signatures, Markdown h1-h6/# headings, and ambiguous/case/slug matching', () => {
  const ts = [
    'export const typedArrow = (x: number): string => String(x);',
    'export function run() { return 0; }',
    'export class ClassA {',
    '  run(v: number) {',
    '    return v + 1;',
    '  }',
    '}',
    'export class ClassB {',
    '  run(v: number) {',
    '    return v + 2;',
    '  }',
    '  uniqueHelper() { return 9; }',
    '}',
  ].join('\n');
  const tsEntries = extractOutline(ts, '.ts');
  assert.equal(tsEntries[0].kind, 'fn');
  assert.equal(tsEntries[0].name, 'typedArrow');
  assert.equal(findSymbolRange(tsEntries, 'run')?.name, 'run');
  assert.equal(findSymbolRange(tsEntries, 'ClassA.run')?.startLine, 4);
  assert.equal(findSymbolRange(tsEntries, 'ClassB.run')?.startLine, 9);
  assert.equal(findSymbolRange(tsEntries, 'classb.run')?.name, 'ClassB.run');
  assert.equal(findSymbolRange(tsEntries, 'uniqueHelper')?.name, 'ClassB.uniqueHelper');

  // Ambiguous short method name across two classes without top-level `run` returns null
  const noTopRun = tsEntries.filter(e => e.name !== 'run');
  assert.equal(findSymbolRange(noTopRun, 'run'), null);
  assert.equal(findSymbolRange(noTopRun, 'ClassA.run')?.startLine, 4);

  // Python multi-line signature & nested def inside method
  const py = [
    'def multi_sig(',
    '    a: int,',
    '    b: int,',
    ') -> int:',
    '    return a + b',
    '',
    'class Outer:',
    '    def method(self):',
    '        def inner():',
    '            return 1',
    '        return inner()',
  ].join('\n');
  assert.deepEqual(extractOutline(py, '.py'), [
    { kind: 'fn', name: 'multi_sig', startLine: 1, endLine: 5 },
    { kind: 'class', name: 'Outer', startLine: 7, endLine: 11 },
    { kind: 'fn', name: 'Outer.method', startLine: 8, endLine: 11 },
    { kind: 'fn', name: 'inner', startLine: 9, endLine: 10 },
  ]);

  // Markdown h1..h6, headings containing `#` (`C#`, `Issue #42`), Chinese + space headings, case/slug lookup
  const md = [
    '# Root Doc',
    '## Quick Start',
    'body 1',
    '#### Deep Section ##',
    'body 2',
    '## C#',
    'body 3',
    '## Issue #42',
    'body 4',
    '## 中文 标题',
    'body 5',
  ].join('\n');
  const mdOut = extractOutline(md, '.md');
  assert.deepEqual(mdOut.map(e => [e.kind, e.name, e.startLine, e.endLine]), [
    ['h1', 'Root Doc', 1, 11],
    ['h2', 'Quick Start', 2, 5],
    ['h4', 'Deep Section', 4, 5],
    ['h2', 'C#', 6, 7],
    ['h2', 'Issue #42', 8, 9],
    ['h2', '中文 标题', 10, 11],
  ]);
  assert.equal(findSymbolRange(mdOut, 'Quick Start')?.startLine, 2);
  assert.equal(findSymbolRange(mdOut, 'quick start')?.startLine, 2);
  assert.equal(findSymbolRange(mdOut, 'quick-start')?.startLine, 2);
  assert.equal(findSymbolRange(mdOut, 'C#')?.startLine, 6);
  assert.equal(findSymbolRange(mdOut, 'Issue #42')?.startLine, 8);
  assert.equal(findSymbolRange(mdOut, '中文 标题')?.startLine, 10);
});

test('extractOutline classifies TS arrow functions with object literal return types as fn without ReDoS', () => {
  const ts = [
    'const arrow3 = (x: number): { a: number } => ({ a: x });',
    'export const arrowNested = async <T>(x: T, cb: (v: T) => void): { a: { b: T }; ok: boolean } | null => ({ a: { b: x }, ok: true });',
    'export const arrowCurried = (x: number): ((y: number) => { sum: number }) => y => ({ sum: x + y });',
    'export const arrowBlock = (x: number): { a: number } => {',
    '  return { a: x };',
    '};',
    'export const objLiteral = { fn: (x: number) => x };',
    'export const exprParens = (1 + 2) + ({ a: 1 }).a;',
  ].join('\n');
  assert.deepEqual(extractOutline(ts, '.ts'), [
    { kind: 'fn', name: 'arrow3', startLine: 1, endLine: 1 },
    { kind: 'fn', name: 'arrowNested', startLine: 2, endLine: 2 },
    { kind: 'fn', name: 'arrowCurried', startLine: 3, endLine: 3 },
    { kind: 'fn', name: 'arrowBlock', startLine: 4, endLine: 6 },
    { kind: 'const', name: 'objLiteral', startLine: 7, endLine: 7 },
    { kind: 'const', name: 'exprParens', startLine: 8, endLine: 8 },
  ]);

  // Pathological long unclosed type does not backtrack
  const pathological = `const huge = (x: number): ${'{ a: number } | '.repeat(500)}string;`;
  const t0 = performance.now();
  const res = extractOutline(pathological, '.ts');
  assert.ok(performance.now() - t0 < 50);
  assert.equal(res[0]?.kind, 'const');
});
