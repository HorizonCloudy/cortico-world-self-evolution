import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeTextSlice, detectFileEol, formatAnchoredLines, indexLines,
  lineHash, lineNumberForOffset, normalizeEol, utf8ByteLength,
} from '../../src/algos/lines.mjs';

test('detectFileEol and normalizeEol handle LF and CRLF cleanly', () => {
  assert.equal(detectFileEol('a\nb\n'), '\n');
  assert.equal(detectFileEol('a\r\nb\n'), '\r\n');
  assert.equal(detectFileEol('single'), '\n');
  assert.equal(normalizeEol('a\nb\r\nc', '\r\n'), 'a\r\nb\r\nc');
  assert.equal(normalizeEol('a\r\nb\nc', '\n'), 'a\nb\nc');
});

test('indexLines and lineNumberForOffset support line objects and numeric offsets', () => {
  assert.deepEqual(indexLines(''), []);
  const text = 'first\r\nsecond\nlast';
  const lines = indexLines(text);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines[0], { lineNo: 1, start: 0, contentEnd: 5, fullEnd: 7, text: 'first', eol: '\r\n' });
  assert.deepEqual(lines[1], { lineNo: 2, start: 7, contentEnd: 13, fullEnd: 14, text: 'second', eol: '\n' });
  assert.deepEqual(lines[2], { lineNo: 3, start: 14, contentEnd: 18, fullEnd: 18, text: 'last', eol: '' });

  assert.equal(lineNumberForOffset(lines, 0), 1);
  assert.equal(lineNumberForOffset(lines, 6), 1);
  assert.equal(lineNumberForOffset(lines, 7), 2);
  assert.equal(lineNumberForOffset(lines, 14), 3);
  assert.equal(lineNumberForOffset(lines, 999), 3);

  const starts = lines.map(l => l.start);
  assert.equal(lineNumberForOffset(starts, 0), 1);
  assert.equal(lineNumberForOffset(starts, 13), 2);
  assert.equal(lineNumberForOffset(starts, 14), 3);
});

test('decodeTextSlice detects NUL binary, trims partial UTF-8 tail, and checks strict mode', () => {
  assert.throws(() => decodeTextSlice(Buffer.from([0x61, 0x00, 0x62])), /WORKSPACE_BINARY_FILE/);

  const multi = Buffer.from('你好世界', 'utf8');
  const truncated = multi.subarray(0, multi.length - 1);
  const partial = decodeTextSlice(truncated, { partial: true, strict: true });
  assert.equal(partial.text, '你好世');
  assert.equal(partial.consumedBytes, multi.length - 3);
  assert.equal(partial.invalidUtf8, false);

  assert.throws(() => decodeTextSlice(Buffer.from([0xFF, 0xFE]), { strict: true }), /WORKSPACE_INVALID_UTF8/);
  const lossy = decodeTextSlice(Buffer.from([0x61, 0xFF, 0x62]), { strict: false });
  assert.equal(lossy.invalidUtf8, true);
  assert.equal(lossy.text.startsWith('a'), true);

  // 4-byte emoji truncated by 1, 2, or 3 bytes in partial mode returns consumedBytes: 0
  const emoji = Buffer.from('😀', 'utf8');
  for (const cut of [1, 2, 3]) {
    const res = decodeTextSlice(emoji.subarray(0, cut), { partial: true, strict: true });
    assert.deepEqual(res, { text: '', consumedBytes: 0, invalidUtf8: false });
  }
});

test('lineHash produces deterministic 2-char [a-z0-9] anchors avoiding | $ % \\', () => {
  const samples = ['', 'const x = 1;', 'const x = 2;', '  return a | b;', '$HOME/%PATH%\\foo', '中文测试行'];
  for (const s of samples) {
    const h = lineHash(s);
    assert.match(h, /^[a-z0-9]{2}$/);
    assert.equal(lineHash(`${s}\n`), h);
    assert.equal(lineHash(`${s}\r\n`), h);
    assert.equal(lineHash(`${s}\r`), h);
  }
  assert.notEqual(lineHash('const x = 1;'), lineHash('const x = 2;'));
});

test('formatAnchoredLines renders N:hh|text or N|text within strict UTF-8 byte budget', () => {
  const lines = indexLines('alpha\n你好世界😀\ngamma\ndelta');
  const full = formatAnchoredLines(lines, 1, 4);
  assert.equal(full.truncated, false);
  assert.equal(full.startLine, 1);
  assert.equal(full.endLine, 4);
  assert.equal(full.nextStartLine, null);
  assert.equal(full.remainingLines, 0);
  assert.equal(full.bytes, utf8ByteLength(full.text));
  assert.match(full.text, /^1:[a-z0-9]{2}\|alpha\n2:[a-z0-9]{2}\|你好世界😀\n3:[a-z0-9]{2}\|gamma\n4:[a-z0-9]{2}\|delta$/);

  const noHash = formatAnchoredLines(lines, 2, 3, { withHash: false });
  assert.equal(noHash.text, '2|你好世界😀\n3|gamma');
  assert.equal(noHash.nextStartLine, 4);
  assert.equal(noHash.remainingLines, 1);

  // Single giant multi-byte line must not break surrogate pairs or exceed maxBytes
  const giant = indexLines('😀'.repeat(20));
  const clipped = formatAnchoredLines(giant, 1, 1, { maxBytes: 15 });
  assert.equal(clipped.truncated, true);
  assert.ok(clipped.bytes <= 15);
  assert.equal(Buffer.from(clipped.text, 'utf8').toString('utf8'), clipped.text);
  assert.equal(/[\uD800-\uDFFF]/.test(clipped.text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')), false);

  // maxBytes <= 0 must not advance endLine
  const zeroBudget = formatAnchoredLines(indexLines('hello\nworld'), 1, 2, { maxBytes: 0 });
  assert.deepEqual(zeroBudget, {
    text: '', startLine: 1, endLine: 0, truncated: true, nextStartLine: 1, remainingLines: 2, bytes: 0,
  });
  const zeroMid = formatAnchoredLines(indexLines('hello\nworld'), 2, 2, { maxBytes: -5 });
  assert.deepEqual(zeroMid, {
    text: '', startLine: 2, endLine: 1, truncated: true, nextStartLine: 2, remainingLines: 1, bytes: 0,
  });
});

test('W2: formatAnchoredLines clips >400B lines to ~240B preserving full-line hash, and skips clipping when <=3 lines', () => {
  const longLine = 'const meta = "' + 'A'.repeat(500) + '";';
  const fullHash = lineHash(longLine);
  const doc = indexLines(['short1', longLine, 'short3', 'short4'].join('\n'));

  // >3 lines: clips >400B line, keeps hash computed on full unclipped line
  const wide = formatAnchoredLines(doc, 1, 4);
  const wideLine2 = wide.text.split('\n')[1];
  assert.ok(wideLine2.startsWith(`2:${fullHash}|`), `expected full-line hash 2:${fullHash}|, got ${wideLine2.slice(0, 20)}`);
  assert.match(wideLine2, /…\[\+\d+ B\]$/);
  assert.ok(utf8ByteLength(wideLine2) < 300);

  // <=3 lines: no long-line clipping
  const narrow = formatAnchoredLines(doc, 2, 2);
  assert.equal(narrow.text, `2:${fullHash}|${longLine}`);
  const three = formatAnchoredLines(doc, 1, 3);
  assert.equal(three.text.split('\n')[1], `2:${fullHash}|${longLine}`);
});
