import assert from 'node:assert/strict';
import test from 'node:test';
import { indexLines, lineHash, utf8ByteLength } from '../../src/algos/lines.mjs';
import {
  applyEditsDetailed, buildContextPreview, editList,
  findClosestMatches, formatNotFoundMessage, parseAnchorSpec, relocateAnchor,
} from '../../src/algos/match.mjs';

test('parseAnchorSpec accepts canonical forms and rejects invalid anchors', () => {
  assert.deepEqual(parseAnchorSpec('120:a3'), { mode: 'single', startLine: 120, startHash: 'a3', endLine: 120, endHash: 'a3' });
  assert.deepEqual(parseAnchorSpec('120:a3-134:9f'), { mode: 'range', startLine: 120, startHash: 'a3', endLine: 134, endHash: '9f' });
  assert.deepEqual(parseAnchorSpec('120:a3-120:a3'), { mode: 'range', startLine: 120, startHash: 'a3', endLine: 120, endHash: 'a3' });
  assert.deepEqual(parseAnchorSpec('88:1c+'), { mode: 'after', startLine: 88, startHash: '1c', endLine: 88, endHash: '1c' });

  for (const bad of ['', '120', '0:a3', '12:A3', '12:a', '12:a3|', '12:a3-10:9f', '12:a3-15:9f+', '1:aa-1:bb']) {
    assert.throws(() => parseAnchorSpec(bad), /WORKSPACE_EDIT_INVALID_ANCHOR/);
  }
});

test('relocateAnchor resolves exact, uniquely shifted, ambiguous, and missing anchors', () => {
  const doc = ['header', 'unique_alpha', 'shared_line', 'body', 'shared_line', 'footer'].join('\n');
  const lines = indexLines(doc);
  const hAlpha = lineHash('unique_alpha');
  const hShared = lineHash('shared_line');

  assert.deepEqual(relocateAnchor(lines, 2, hAlpha), { lineNo: 2, offset: 0, relocated: false });
  assert.deepEqual(relocateAnchor(lines, 5, hAlpha, 10), { lineNo: 2, offset: -3, relocated: true });
  assert.throws(() => relocateAnchor(lines, 2, hShared, 10), /WORKSPACE_EDIT_ANCHOR_AMBIGUOUS/);
  assert.throws(() => relocateAnchor(lines, 6, hAlpha, 2), /WORKSPACE_EDIT_ANCHOR_MISMATCH/);
  assert.throws(() => relocateAnchor(lines, 99, hAlpha, 5), /out of range/);
});

test('applyEditsDetailed applies at-anchor single, range, after-insert, and shifted edits', () => {
  const src = ['const a = 1;', 'const b = 2;', 'const c = 3;', 'const d = 4;'].join('\n');
  const lines = indexLines(src);
  const hB = lineHash('const b = 2;');
  const hC = lineHash('const c = 3;');
  const hD = lineHash('const d = 4;');

  const res = applyEditsDetailed(src, [
    { at: `2:${hB}-3:${hC}`, newString: 'const bc = 23;' },
    { at: `4:${hD}+`, newString: 'const e = 5;' },
  ]);
  assert.equal(res.changed, true);
  assert.equal(res.replacements, 2);
  assert.equal(res.text, 'const a = 1;\nconst bc = 23;\nconst d = 4;\nconst e = 5;');
  assert.ok(res.contextPreview?.includes(`|const bc = 23;`));

  // Shifted anchor relocation in a single applyEditsDetailed call
  const shiftedDoc = ['// prepended 1', '// prepended 2', src].join('\n');
  const reloc = applyEditsDetailed(shiftedDoc, [{ at: `2:${hB}`, new: 'const b = 200;' }]);
  assert.equal(reloc.results[0].relocated, true);
  assert.equal(reloc.results[0].lineStart, 4);
  assert.ok(reloc.text.includes('const b = 200;'));
});

test('applyEditsDetailed enforces 3-level match without gateway repairs and rejects overlaps', () => {
  const crlf = 'function f() {\r\n  const x = 1;  \r\n  return x;\r\n}\r\n';
  // Level 2: trailing whitespace match
  const r2 = applyEditsDetailed(crlf, [{ oldString: '  const x = 1;\n  return x;', newString: '  const x = 2;\n  return x;' }]);
  assert.equal(r2.text, 'function f() {\r\n  const x = 2;\r\n  return x;\r\n}\r\n');

  // Level 3: uniform indent shift
  const indented = 'if (ok) {\n    alpha();\n    beta();\n}\n';
  const r3 = applyEditsDetailed(indented, [{ old: 'alpha();\nbeta();', new: 'gamma();\ndelta();' }]);
  assert.equal(r3.normalizedIndent, true);
  assert.equal(r3.text, 'if (ok) {\n    gamma();\n    delta();\n}\n');

  // Must NOT repair \vert{} or Markdown autolinks
  const literalDoc = 'const pipe = a | b;\nconst url = https://example.com;\n';
  assert.throws(() => applyEditsDetailed(literalDoc, [{ oldString: 'a \\vert{} b', newString: 'c' }]), /WORKSPACE_EDIT_NOT_FOUND/);
  assert.throws(() => applyEditsDetailed(literalDoc, [{ oldString: '[https://example.com](https://example.com)', newString: 'x' }]), /WORKSPACE_EDIT_NOT_FOUND/);

  // Overlap rejection
  const h1 = lineHash('if (ok) {');
  const h2 = lineHash('    alpha();');
  assert.throws(() => applyEditsDetailed(indented, [
    { at: `1:${h1}-2:${h2}`, newString: 'x' },
    { at: `2:${h2}+`, newString: 'y' },
  ]), /WORKSPACE_EDIT_OVERLAP/);
});

test('formatNotFoundMessage preserves WSE-P0-06 score >= 0.9 transport warning', () => {
  const lines = indexLines('export function computeResult(alpha, beta, gamma) {\n  return alpha + beta + gamma;\n}');
  const matches = findClosestMatches(lines, 'export function computeResult(alpha, beta, gamna) {\n  return alpha + beta + gamma;\n}');
  assert.ok(matches.length >= 1);
  assert.ok(matches[0].score >= 0.9);
  const msgHigh = formatNotFoundMessage(0, '10:abc', matches);
  assert.match(msgHigh, /payload may be corrupted in transport/);
  assert.match(msgHigh, /edits\[0\]\.old/);
  assert.match(msgHigh, /at: "N:hh-M:hh"/);
  assert.equal(msgHigh.includes('oldString'), false);
  assert.equal(msgHigh.includes('startLine/endLine'), false);

  const msgLow = formatNotFoundMessage(0, '10:abc', [{ ...matches[0], score: 0.72 }]);
  assert.doesNotMatch(msgLow, /payload may be corrupted in transport/);
  assert.match(msgLow, /Copy it exactly from closest matches below/);
  assert.match(msgLow, /edits\[0\]\.old/);
  assert.equal(msgLow.includes('oldString'), false);

  assert.throws(
    () => applyEditsDetailed('dup\nmid\ndup\n', [{ old: 'dup', new: 'x' }]),
    err => /WORKSPACE_EDIT_AMBIGUOUS/.test(err.message) && /edits\[0\]\.old/.test(err.message) && !err.message.includes('oldString') && !err.message.includes('startLine/endLine'),
  );

  for (const [fn, pat] of [
    [() => applyEditsDetailed('a\n', [{ at: '1:aa' }]), /requires string new$/],
    [() => applyEditsDetailed('a\n', [{ at: '1:aa', old: 'a', new: 'b' }]), /cannot combine at with old$/],
    [() => applyEditsDetailed('a\n', [{ old: '', new: 'b' }]), /edits\[0\]\.old must be a non-empty string$/],
    [() => applyEditsDetailed('a\n', [{ new: 'b' }]), /requires at or old$/],
    [() => editList({}), /\{ at \| old, new \}/],
  ]) {
    assert.throws(
      fn,
      err => err instanceof TypeError && pat.test(err.message) && !/oldString|newString|startLine/.test(err.message),
    );
  }
});

test('editList, line-range edits, scoped oldString, no-op, and buildContextPreview behave cleanly', () => {
  assert.deepEqual(editList({ at: '1:aa', new: 'x' }), [{ at: '1:aa', newString: 'x' }]);

  const doc = 'dup\nmid\ndup\ntail';
  // Pure line-range replace & delete last line without trailing EOL
  const lineEdit = applyEditsDetailed(doc, [
    { startLine: 2, endLine: 2, newString: 'MIDDLE' },
    { startLine: 4, newString: '' },
  ]);
  assert.equal(lineEdit.text, 'dup\nMIDDLE\ndup');

  // Scoped oldString disambiguates repeated text
  const scoped = applyEditsDetailed(doc, [{ oldString: 'dup', startLine: 3, endLine: 4, newString: 'DUP3' }]);
  assert.equal(scoped.text, 'dup\nmid\nDUP3\ntail');

  // No-op edit sets changed=false and omits contextPreview
  const noop = applyEditsDetailed(doc, [{ startLine: 2, newString: 'mid' }]);
  assert.equal(noop.changed, false);
  assert.equal(noop.contextPreview, undefined);

  // Insert after last line without trailing EOL
  const hTail = lineHash('tail');
  const tailIns = applyEditsDetailed(doc, [{ at: `4:${hTail}+`, newString: 'appended' }]);
  assert.equal(tailIns.text, 'dup\nmid\ndup\ntail\nappended');

  const bigText = Array.from({ length: 40 }, (_, i) => `const line_${i} = ${'x'.repeat(30)};`).join('\n');
  const preview = buildContextPreview(bigText, [{ startLine: 2, endLine: 3 }, { startLine: 35, endLine: 36 }], 200);
  assert.ok(preview.length <= 200);
  assert.match(preview, /^\d+:[a-z0-9]{2}\|/);
});

test('anchor range enforces consistent offset and never swallows subsequent functions', () => {
  const modified = 'function a() {\n  return 1;\n} // end\nfunction b() {\n  return 2;\n}';
  assert.throws(() => applyEditsDetailed(modified, [
    { at: `1:${lineHash('function a() {')}-3:${lineHash('}')}`, newString: 'function a() { return 9; }' },
  ]), /WORKSPACE_EDIT_ANCHOR_MISMATCH/);

  // Uniform shift (+2 lines prepended) succeeds; skewed shift (+2 top, +1 inside) rejects
  const uniform = '// p1\n// p2\nfunction a() {\n  return 1;\n}\nfunction b() {\n  return 2;\n}';
  const ok = applyEditsDetailed(uniform, [
    { at: `1:${lineHash('function a() {')}-3:${lineHash('}')}`, newString: 'function a() { return 9; }' },
  ]);
  assert.equal(ok.results[0].relocated, true);
  assert.equal(ok.text, '// p1\n// p2\nfunction a() { return 9; }\nfunction b() {\n  return 2;\n}');

  const skewed = '// p1\n// p2\nfunction a() {\n  const z = 0;\n  return 1;\n}\nfunction b() {\n  return 2;\n}';
  assert.throws(() => applyEditsDetailed(skewed, [
    { at: `1:${lineHash('function a() {')}-3:${lineHash('}')}`, newString: 'function a() { return 9; }' },
  ]), /WORKSPACE_EDIT_ANCHOR_MISMATCH/);
});

test('adjacent N:hh+ insert and N+1:hh replace are order-independent and boundary deletes work cleanly', () => {
  const doc = 'line1\nline2\nline3\n';
  const h1 = lineHash('line1');
  const h2 = lineHash('line2');
  const r1 = applyEditsDetailed(doc, [
    { at: `1:${h1}+`, newString: 'INS' },
    { at: `2:${h2}`, newString: 'NEW2' },
  ]);
  const r2 = applyEditsDetailed(doc, [
    { at: `2:${h2}`, newString: 'NEW2' },
    { at: `1:${h1}+`, newString: 'INS' },
  ]);
  assert.equal(r1.text, 'line1\nINS\nNEW2\nline3\n');
  assert.equal(r2.text, r1.text);
  assert.equal(r2.contextPreview, r1.contextPreview);

  // Adjacent insert before empty line 2 is also order-independent
  const emptyMid = 'line1\n\nline3\n';
  const hEmpty = lineHash('');
  const e1 = applyEditsDetailed(emptyMid, [{ at: `1:${h1}+`, newString: 'INS' }, { at: `2:${hEmpty}`, newString: 'FILL2' }]);
  const e2 = applyEditsDetailed(emptyMid, [{ at: `2:${hEmpty}`, newString: 'FILL2' }, { at: `1:${h1}+`, newString: 'INS' }]);
  assert.equal(e1.text, 'line1\nINS\nFILL2\nline3\n');
  assert.equal(e2.text, e1.text);

  // Delete first line, last line (no trailing EOL), single-line file, and duplicate N:hh+ conflict
  assert.equal(applyEditsDetailed('first\nsecond\n', [{ at: `1:${lineHash('first')}`, newString: '' }]).text, 'second\n');
  assert.equal(applyEditsDetailed('first\nlast', [{ at: `2:${lineHash('last')}`, newString: '' }]).text, 'first');
  assert.equal(applyEditsDetailed('only', [{ at: `1:${lineHash('only')}`, newString: '' }]).text, '');
  assert.equal(applyEditsDetailed('only\n', [{ at: `1:${lineHash('only')}`, newString: '' }]).text, '');
  assert.throws(() => applyEditsDetailed(doc, [
    { at: `1:${h1}+`, newString: 'A' },
    { at: `1:${h1}+`, newString: 'B' },
  ]), /WORKSPACE_EDIT_OVERLAP/);
  assert.throws(() => applyEditsDetailed(doc, [
    { at: `1:${h1}`, newString: 'X' },
    { at: `1:${h1}+`, newString: 'Y' },
  ]), /WORKSPACE_EDIT_OVERLAP/);

  // buildContextPreview enforces UTF-8 byte budget without breaking surrogate pairs
  const multiByte = Array.from({ length: 12 }, (_, i) => `第${i + 1}行：中文内容😀测试`).join('\n');
  const mbPreview = buildContextPreview(multiByte, [{ startLine: 2, endLine: 2 }, { startLine: 10, endLine: 10 }], { maxBytes: 90 });
  assert.ok(utf8ByteLength(mbPreview) <= 90);
  assert.equal(Buffer.from(mbPreview, 'utf8').toString('utf8'), mbPreview);
  assert.equal(/[\uD800-\uDFFF]/.test(mbPreview.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false);
});
