import * as util from 'node:util';

const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

// Keep newlines in the comparison so a missing final LF is a real change.
export function unifiedDiff(before, after, oldLabel, newLabel) {
  if (before === after) return '';
  const a = lines(before), b = lines(after);
  let first = 0, lastA = a.length, lastB = b.length;
  while (first < lastA && a[first] === b[first]) first++;
  while (lastA > first && lastB > first && a[lastA - 1] === b[lastB - 1]) { lastA--; lastB--; }

  const old = a.slice(first, lastA), next = b.slice(first, lastB);
  // Bound the quadratic worst case of Myers on large, unrelated inputs.
  const edits = util.diff && old.length + next.length <= 2000
    ? util.diff(old, next)
    : [...old.map(line => [1, line]), ...next.map(line => [-1, line])];
  const start = Math.max(0, first - 3);
  const rows = [
    ...a.slice(start, first).map(line => [0, line]), ...edits,
    ...a.slice(lastA, lastA + 3).map(line => [0, line]),
  ];
  const out = [`--- ${oldLabel}\n+++ ${newLabel}\n`];
  let oldPos = start, newPos = start, from = 0;
  while (from < rows.length) {
    let end = from, common = 0;
    while (end < rows.length) {
      common = rows[end++][0] === 0 ? common + 1 : 0;
      if (common > 6) { end -= common - 3; break; }
    }
    let oldCount = 0, newCount = 0;
    const body = [];
    for (const [kind, line] of rows.slice(from, end)) {
      if (kind >= 0) oldCount++;
      if (kind <= 0) newCount++;
      body.push(kind === 0 ? ' ' : kind > 0 ? '-' : '+', line);
      if (!line.endsWith('\n')) body.push('\n\\ No newline at end of file\n');
    }
    out.push(`@@ -${oldPos + Number(oldCount > 0)},${oldCount} +${newPos + Number(newCount > 0)},${newCount} @@\n`, body.join(''));
    oldPos += oldCount;
    newPos += newCount;
    from = end;
    while (rows[from + 3]?.[0] === 0) { from++; oldPos++; newPos++; }
  }
  return out.join('');
}
