import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BATCH_READ_CAP_BYTES, EXPLICIT_RANGE_CAP_BYTES, SINGLE_READ_BYTES,
  formatSectionedOutput, readByteBudget, trimHeadTailBytes, waterFill,
} from '../../src/algos/budget.mjs';
import { utf8ByteLength } from '../../src/algos/lines.mjs';

test('waterFill distributes budget fairly while preserving short items', () => {
  assert.deepEqual(waterFill([], 100), []);
  assert.deepEqual(waterFill([10, 50, 100], 0), [0, 0, 0]);
  assert.deepEqual(waterFill([10, 500, 500], 210), [10, 100, 100]);
  assert.deepEqual(waterFill([100, 100, 100], 100), [34, 33, 33]);
  assert.deepEqual(waterFill([15, 300], 60, 40), [15, 45]);

  // minShare must never breach totalBudget hard cap
  const capped = waterFill([100, 100, 100, 100], 100, 40);
  assert.deepEqual(capped, [25, 25, 25, 25]);
  assert.ok(capped.reduce((a, b) => a + b, 0) <= 100);
  const uneven = waterFill([10, 100, 100, 100], 101, 40);
  assert.ok(uneven.reduce((a, b) => a + b, 0) <= 101);
});

test('trimHeadTailBytes respects UTF-8 byte budget without splitting multi-byte or surrogate pairs', () => {
  const short = trimHeadTailBytes('hello', 20);
  assert.deepEqual(short, { text: 'hello', truncated: false, bytes: 5 });

  const lines = Array.from({ length: 30 }, (_, i) => `行${i}: 😀内容-${'a'.repeat(20)}`).join('\n');
  const res = trimHeadTailBytes(lines, 240);
  assert.equal(res.truncated, true);
  assert.ok(res.bytes <= 240);
  assert.equal(res.bytes, utf8ByteLength(res.text));
  assert.equal(Buffer.from(res.text, 'utf8').toString('utf8'), res.text);
  assert.match(res.text, /lines omitted/);

  // Head ratio bias (0.6 keeps more head than tail)
  const custom = trimHeadTailBytes('A'.repeat(200) + '\n' + 'B'.repeat(200), 120, { headRatio: 0.6, marker: '\n...\n' });
  assert.ok(custom.bytes <= 120);
  assert.ok((custom.text.match(/A/g)?.length ?? 0) > (custom.text.match(/B/g)?.length ?? 0));

  // CRLF line-snapping should not leave dangling \r before marker
  const crlf = Array.from({ length: 12 }, (_, i) => `row_${i}_${'x'.repeat(10)}`).join('\r\n');
  const crlfRes = trimHeadTailBytes(crlf, 95);
  assert.equal(crlfRes.truncated, true);
  assert.ok(crlfRes.bytes <= 95);
  assert.equal(crlfRes.text.includes('\r\n['), false);

  // Tiny budget edge case and headRatio: 0 / oversized custom marker
  const tiny = trimHeadTailBytes('😀😀😀😀😀', 9);
  assert.equal(tiny.truncated, true);
  assert.equal(tiny.text, '😀😀');
  assert.equal(tiny.bytes, 8);

  const tailOnly = trimHeadTailBytes('HEAD_AAAA\nTAIL_BBBB', 9, { headRatio: 0 });
  assert.equal(tailOnly.text, 'TAIL_BBBB');
  assert.equal(tailOnly.bytes, 9);

  const bigMarker = trimHeadTailBytes('alpha\nbeta\ngamma\ndelta\nepsilon\n'.repeat(5), 40, { marker: 'M'.repeat(120) });
  assert.equal(bigMarker.truncated, true);
  assert.ok(bigMarker.bytes <= 40);
  assert.equal(bigMarker.bytes, utf8ByteLength(bigMarker.text));
});

test('formatSectionedOutput handles <2 sections as null and water-fills >=2 sections', () => {
  assert.equal(formatSectionedOutput('=== only one ===\nbody', 200), null);

  const doc = [
    '=== short ===',
    'ok',
    '=== long ===',
    Array.from({ length: 40 }, (_, i) => `detail line ${i}`).join('\n'),
  ].join('\n');
  const formatted = formatSectionedOutput(doc, 260);
  assert.ok(formatted !== null);
  assert.ok(utf8ByteLength(formatted) <= 260);
  assert.match(formatted, /=== short ===\nok/);
  assert.match(formatted, /=== long ===/);

  // >24 sections fold middle and tiny maxBytes stays strictly bounded
  const many = Array.from({ length: 30 }, (_, i) => `=== sec ${i} ===\n${'line\n'.repeat(8)}`).join('\n');
  const folded = formatSectionedOutput(many, 600);
  assert.ok(utf8ByteLength(folded) <= 600);
  assert.match(folded, /10 sections omitted; see logPath/);
  const tinyMany = formatSectionedOutput(many, 45);
  assert.ok(utf8ByteLength(tinyMany) <= 45);
});

test('readByteBudget matches WSE-P1-07 formulas and bounds', () => {
  assert.equal(readByteBudget(), SINGLE_READ_BYTES);
  assert.equal(readByteBudget({ pathCount: 1 }), 12 * 1024);
  assert.equal(readByteBudget({ pathCount: 1, explicitRange: true }), EXPLICIT_RANGE_CAP_BYTES);
  assert.equal(readByteBudget({ pathCount: 1, explicitRange: true, requestedMaxBytes: 90_000 }), 40 * 1024);
  assert.equal(readByteBudget({ pathCount: 1, explicitRange: false, requestedMaxBytes: 50_000 }), BATCH_READ_CAP_BYTES);
  assert.equal(readByteBudget({ pathCount: 2, explicitRange: true, requestedMaxBytes: 50_000 }), BATCH_READ_CAP_BYTES);
  assert.equal(readByteBudget({ pathCount: 1, requestedMaxBytes: 4096 }), 4096);
  assert.equal(readByteBudget({ pathCount: 2 }), 20 * 1024);
  assert.equal(readByteBudget({ pathCount: 3 }), 26 * 1024);
  assert.equal(readByteBudget({ pathCount: 4 }), 32 * 1024);
  assert.equal(readByteBudget({ pathCount: 8 }), 32 * 1024);

  assert.throws(() => readByteBudget({ pathCount: 0 }), TypeError);
  assert.throws(() => readByteBudget({ requestedMaxBytes: -1 }), TypeError);
});
