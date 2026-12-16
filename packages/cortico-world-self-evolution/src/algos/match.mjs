import { waterFill } from './budget.mjs';
import {
  detectFileEol, formatAnchoredLines, indexLines, lineHash, lineNumberForOffset, normalizeEol, sliceUtf8Head, utf8ByteLength,
} from './lines.mjs';

const ANCHOR_AFTER_RE = /^([1-9]\d*):([a-z0-9]{2})\+$/;
const ANCHOR_RANGE_RE = /^([1-9]\d*):([a-z0-9]{2})(?:-([1-9]\d*):([a-z0-9]{2}))?$/;
const rstrip = line => line.replace(/[ \t]+$/, '');

function commonLeadingWs(lines) {
  const nonEmpty = lines.filter(l => l.trim().length > 0);
  if (!nonEmpty.length) return '';
  let prefix = /^([ \t]*)/.exec(nonEmpty[0])[1];
  for (let i = 1; i < nonEmpty.length && prefix.length > 0; i++) {
    const ws = /^([ \t]*)/.exec(nonEmpty[i])[1];
    let k = 0;
    while (k < prefix.length && k < ws.length && prefix[k] === ws[k]) k++;
    prefix = prefix.slice(0, k);
  }
  return prefix;
}

function ngrams(text) {
  const s = text.toLowerCase().replace(/[ \t]+/g, ' ').trim();
  const set = new Set();
  if (s.length < 3) { for (const ch of s) set.add(ch); return set; }
  for (let i = 0; i <= s.length - 3; i++) set.add(s.slice(i, i + 3));
  return set;
}

function diceSimilarity(a, b) {
  if (!a.size || !b.size) return 0;
  let hits = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of small) if (large.has(item)) hits++;
  return (2 * hits) / (a.size + b.size);
}

function capMessage(msg, maxChars = 3072) {
  if (msg.length <= maxChars) return msg;
  const cut = Math.max(0, maxChars - 17);
  const nl = msg.lastIndexOf('\n', cut);
  return `${nl > cut >> 1 ? msg.slice(0, nl) : msg.slice(0, cut)}\n... [truncated]`;
}

/** Parse anchor spec: `120:a3`, `120:a3-134:9f`, or `88:1c+`. */
export function parseAnchorSpec(at) {
  if (typeof at !== 'string' || !at.trim()) throw new Error('WORKSPACE_EDIT_INVALID_ANCHOR: anchor must be a non-empty string');
  const s = at.trim();
  const after = ANCHOR_AFTER_RE.exec(s);
  if (after) return { mode: 'after', startLine: Number(after[1]), startHash: after[2], endLine: Number(after[1]), endHash: after[2] };
  const m = ANCHOR_RANGE_RE.exec(s);
  if (!m) throw new Error(`WORKSPACE_EDIT_INVALID_ANCHOR: invalid anchor "${at}"; expected "N:hh", "N:hh-M:hh", or "N:hh+"`);
  const startLine = Number(m[1]), endLine = m[3] ? Number(m[3]) : startLine;
  if (endLine < startLine) throw new Error(`WORKSPACE_EDIT_INVALID_ANCHOR: end line ${endLine} < start line ${startLine} in "${at}"`);
  if (m[3] && startLine === endLine && m[2] !== m[4]) {
    throw new Error(`WORKSPACE_EDIT_INVALID_ANCHOR: same-line range ${startLine}:${m[2]}-${endLine}:${m[4]} has conflicting hashes in "${at}"`);
  }
  return { mode: m[3] ? 'range' : 'single', startLine, startHash: m[2], endLine, endHash: m[4] ?? m[2] };
}

/** Endpoint tags alone cannot verify the interior of a replacement. */
export function hasRangeInterior(edit) {
  if (edit?.at === undefined) return false;
  const { startLine, endLine } = parseAnchorSpec(edit.at);
  return endLine > startLine + 1;
}

/** Verify or uniquely relocate a line anchor within ±window lines. */
export function relocateAnchor(lines, lineNo, expectedHash, window = 50) {
  if (!Array.isArray(lines) || !lines.length) throw new Error(`WORKSPACE_EDIT_ANCHOR_MISMATCH: anchor ${lineNo}:${expectedHash} on empty file`);
  if (!Number.isSafeInteger(lineNo) || lineNo < 1 || !/^[a-z0-9]{2}$/.test(String(expectedHash ?? ''))) {
    throw new Error(`WORKSPACE_EDIT_INVALID_ANCHOR: invalid anchor ${lineNo}:${expectedHash}`);
  }
  if (lineNo <= lines.length && lineHash(lines[lineNo - 1].text) === expectedHash) return { lineNo, offset: 0, relocated: false };
  const lo = Math.max(1, lineNo - window);
  const hi = Math.min(lines.length, lineNo + window);
  const hits = [];
  for (let ln = lo; ln <= hi; ln++) if (lineHash(lines[ln - 1].text) === expectedHash) hits.push(ln);
  if (hits.length === 1) return { lineNo: hits[0], offset: hits[0] - lineNo, relocated: true };
  const clamped = Math.min(lines.length, lineNo);
  const snippet = formatAnchoredLines(lines, Math.max(1, clamped - 3), Math.min(lines.length, clamped + 3), { maxBytes: 700 }).text;
  if (hits.length > 1) {
    throw new Error(capMessage(`WORKSPACE_EDIT_ANCHOR_AMBIGUOUS: anchor ${lineNo}:${expectedHash} matched ${hits.length} lines (${hits.slice(0, 6).join(', ')}) within ±${window}; re-read for fresh anchors.\n${snippet}`));
  }
  const reason = lo > hi ? `out of range; file has ${lines.length} lines` : `actual=${lineNo <= lines.length ? lineHash(lines[lineNo - 1].text) : 'EOF'}, 0 hits in ${lo}..${hi}`;
  throw new Error(capMessage(`WORKSPACE_EDIT_ANCHOR_MISMATCH: anchor ${lineNo}:${expectedHash} mismatch (${reason}).\n${snippet}`));
}

/** Find closest fuzzy line windows for helpful NOT_FOUND diagnostics. */
export function findClosestMatches(lines, queryText, { topK = 2, contextLines = 5, hintLine } = {}) {
  if (!lines.length || typeof queryText !== 'string' || !queryText.trim()) return [];
  const qLines = queryText.replace(/\r?\n$/, '').split(/\r?\n/);
  const qNonEmpty = qLines.map(l => l.trim()).filter(Boolean);
  if (!qNonEmpty.length) return [];
  const qLineGrams = qNonEmpty.map(ngrams), qFullGrams = ngrams(qNonEmpty.join('\n'));
  const winSize = Math.min(lines.length, Math.max(1, qLines.length));

  const anchors = new Set(lines.map((l, idx) => {
    const t = l.text.trim();
    if (!t) return null;
    const lg = ngrams(t);
    const score = Math.max(...qLineGrams.map(qg => diceSimilarity(lg, qg)));
    return score > 0.08 ? { idx, score } : null;
  }).filter(Boolean).sort((a, b) => b.score - a.score).slice(0, 32).map(x => x.idx));
  if (Number.isSafeInteger(hintLine) && hintLine >= 1 && hintLine <= lines.length) anchors.add(hintLine - 1);

  const starts = new Set();
  for (const a of anchors) for (let s = Math.max(0, a - winSize + 1); s <= Math.min(lines.length - winSize, a); s++) starts.add(s);
  const scored = [...starts].map(wStart => {
    const wEnd = wStart + winSize - 1;
    const score = diceSimilarity(qFullGrams, ngrams(lines.slice(wStart, wEnd + 1).map(l => l.text.trim()).filter(Boolean).join('\n')));
    return score > 0.12 ? { wStart, wEnd, score } : null;
  }).filter(Boolean).sort((a, b) => b.score - a.score || a.wStart - b.wStart);

  const picked = [];
  for (const c of scored) {
    if (picked.some(p => c.wStart <= p.endLine - 1 && c.wEnd >= p.startLine - 1)) continue;
    const cStart = Math.max(1, c.wStart + 1 - contextLines), cEnd = Math.min(lines.length, c.wEnd + 1 + contextLines);
    picked.push({
      startLine: lines[c.wStart].lineNo, endLine: lines[c.wEnd].lineNo,
      contextStart: lines[cStart - 1].lineNo, contextEnd: lines[cEnd - 1].lineNo,
      score: Number(c.score.toFixed(2)),
      snippet: formatAnchoredLines(lines, cStart, cEnd, { maxBytes: 1100 }).text,
    });
    if (picked.length >= topK) break;
  }
  return picked;
}

/** Format WORKSPACE_EDIT_NOT_FOUND with WSE-P0-06 transport-corruption hint when topScore >= 0.9. */
export function formatNotFoundMessage(index, currentVersion, closestMatches = []) {
  const verNote = currentVersion ? `currentVersion=${currentVersion}` : 'this version';
  const topScore = closestMatches[0]?.score ?? 0;
  const header = topScore >= 0.9
    ? `WORKSPACE_EDIT_NOT_FOUND: edits[${index}].old has a near-exact match (score=${topScore}) in ${verNote} — payload may be corrupted in transport; shrink the edit scope and resend cleanly (or use at: "N:hh-M:hh"):`
    : `WORKSPACE_EDIT_NOT_FOUND: edits[${index}].old does not occur in ${verNote}. Copy it exactly from closest matches below (or use at: "N:hh-M:hh"):`;
  return capMessage(header + closestMatches.map((m, i) =>
    `\n--- match ${i + 1} (lines ${m.startLine}-${m.endLine}, context ${m.contextStart}-${m.contextEnd}, score ${m.score}) ---\n${m.snippet}`,
  ).join(''), 3072);
}

function ambiguousError(index, match, lines, currentVersion) {
  const loc = match.hitLines.length ? ` (at lines ${match.hitLines.join(', ')})` : '';
  const ver = currentVersion ? ` (currentVersion=${currentVersion})` : '';
  const header = `WORKSPACE_EDIT_AMBIGUOUS: edits[${index}].old occurs ${match.count} times${loc}; add surrounding lines or use at: "N:hh-M:hh" so it is unique.${ver}`;
  const ranges = (match.hitRanges.length ? match.hitRanges : match.hitLines.map(ln => ({ startLine: ln, endLine: ln }))).slice(0, 4);
  if (!lines.length || !ranges.length) return new Error(header);
  const blocks = ranges.map((r, i) => {
    const s = Math.max(1, r.startLine - 1), e = Math.min(lines.length, Math.max(s, r.endLine + 1));
    return `\n--- occurrence ${i + 1} (lines ${r.startLine}-${r.endLine}, context ${s}-${e}) ---\n${formatAnchoredLines(lines, s, e, { maxBytes: 650 }).text}`;
  });
  if (match.count > ranges.length) blocks.push(`\n... (${match.count - ranges.length} more occurrence(s) omitted)`);
  return new Error(capMessage(header + blocks.join(''), 3072));
}

function tryLiteralMatch(slice, windowStart, lines, query, newString) {
  let start = slice.indexOf(query), adaptedCrlf = false, effective = query;
  if (start < 0 && query.includes('\n') && !query.includes('\r')) {
    const crlf = query.replaceAll('\n', '\r\n'), idx = slice.indexOf(crlf);
    if (idx >= 0) { start = idx; effective = crlf; adaptedCrlf = true; }
  }
  if (start < 0) return null;
  const hitLines = [], hitRanges = [];
  let count = 0;
  for (let pos = start; pos >= 0; pos = slice.indexOf(effective, pos + 1)) {
    count++;
    const abs = windowStart + pos, sLine = lineNumberForOffset(lines, abs);
    if (hitLines.length < 8) hitLines.push(sLine);
    if (hitRanges.length < 4) hitRanges.push({ startLine: sLine, endLine: lineNumberForOffset(lines, Math.max(abs, abs + effective.length - 1)) });
  }
  const firstAbs = windowStart + start;
  return { count, hitLines, hitRanges, start: firstAbs, end: firstAbs + effective.length, newString: adaptedCrlf ? newString.replace(/\r?\n/g, '\r\n') : newString };
}

function tryLineMatch(windowLines, query, newString, fileEol, allowIndentShift) {
  const hasEol = /\r?\n$/.test(query);
  const qLines = (hasEol ? query.replace(/\r?\n$/, '') : query).split(/\r?\n/);
  if (!qLines.length || qLines.length > windowLines.length || (allowIndentShift && !qLines.some(l => l.trim().length > 0))) return null;
  const oldIndent = allowIndentShift ? commonLeadingWs(qLines) : '';
  const qNorm = qLines.map(l => (allowIndentShift && l.trim().length === 0 ? '' : rstrip(l.slice(oldIndent.length))));
  const hits = [];
  for (let i = 0; i <= windowLines.length - qLines.length; i++) {
    const winSlice = windowLines.slice(i, i + qLines.length);
    if (allowIndentShift && winSlice.some((w, j) => (w.text.trim().length === 0) !== (qNorm[j] === ''))) continue;
    const winIndent = allowIndentShift ? commonLeadingWs(winSlice.map(l => l.text)) : '';
    if (!winSlice.every((w, j) => (allowIndentShift && w.text.trim().length === 0 ? '' : rstrip(w.text.slice(winIndent.length))) === qNorm[j])) continue;
    if (hasEol && winSlice[winSlice.length - 1].eol === '') continue;
    hits.push({ idx: i, winIndent });
  }
  if (!hits.length) return null;
  const { idx, winIndent } = hits[0], last = windowLines[idx + qLines.length - 1];
  let rep = normalizeEol(newString, fileEol);
  if (allowIndentShift) {
    const newHasEol = /\r?\n$/.test(newString);
    const newLines = (newHasEol ? newString.replace(/\r?\n$/, '') : newString).split(/\r?\n/);
    const nonEmptyNew = newLines.filter(l => l.trim().length > 0);
    const strip = nonEmptyNew.every(l => l.startsWith(oldIndent)) ? oldIndent : commonLeadingWs(nonEmptyNew);
    rep = newLines.map(l => (l.trim().length === 0 ? '' : winIndent + l.slice(strip.length))).join(fileEol) + (newHasEol ? fileEol : '');
  }
  return {
    count: hits.length,
    hitLines: hits.slice(0, 8).map(h => windowLines[h.idx].lineNo),
    hitRanges: hits.slice(0, 4).map(h => ({ startLine: windowLines[h.idx].lineNo, endLine: windowLines[h.idx + qLines.length - 1].lineNo })),
    start: windowLines[idx].start,
    end: hasEol ? last.fullEnd : last.contentEnd,
    newString: rep,
  };
}

function resolveLineRange(lines, fileEol, sLine, eLine, newString) {
  let start = lines[sLine - 1].start;
  let end = /\r?\n$/.test(newString) ? lines[eLine - 1].fullEnd : lines[eLine - 1].contentEnd;
  let rep = normalizeEol(newString, fileEol);
  if (newString === '') {
    if (lines[eLine - 1].eol === '' && sLine > 1) start = lines[sLine - 2].contentEnd;
    end = lines[eLine - 1].fullEnd;
    rep = '';
  }
  return { start, end, newString: rep };
}

function resolveAtEdit(lines, fileEol, at, newString, index, anchorWindow) {
  const spec = parseAnchorSpec(at);
  const startRes = relocateAnchor(lines, spec.startLine, spec.startHash, anchorWindow);
  if (spec.mode === 'after') {
    const target = lines[startRes.lineNo - 1];
    const body = newString === '' ? '' : target.eol === ''
      ? fileEol + normalizeEol(newString, fileEol)
      : normalizeEol(newString, fileEol) + (/\r?\n$/.test(newString) ? '' : fileEol);
    return { index, start: target.fullEnd, end: target.fullEnd, newString: body, lineStart: startRes.lineNo, lineEnd: startRes.lineNo, isInsert: true, relocated: startRes.relocated };
  }
  let endRes = startRes;
  if (spec.mode === 'range') {
    const shiftedEnd = spec.endLine + startRes.offset;
    if (shiftedEnd < startRes.lineNo || shiftedEnd > lines.length || lineHash(lines[shiftedEnd - 1].text) !== spec.endHash) {
      const clamped = Math.min(lines.length, Math.max(1, shiftedEnd));
      const snippet = formatAnchoredLines(lines, Math.max(1, clamped - 3), Math.min(lines.length, clamped + 3), { maxBytes: 700 }).text;
      const actual = shiftedEnd >= 1 && shiftedEnd <= lines.length ? lineHash(lines[shiftedEnd - 1].text) : 'EOF';
      throw new Error(capMessage(`WORKSPACE_EDIT_ANCHOR_MISMATCH: range end anchor ${spec.endLine}:${spec.endHash} expected at shifted line ${shiftedEnd} (offset=${startRes.offset}), actual=${actual}; re-read for fresh anchors.\n${snippet}`));
    }
    endRes = { lineNo: shiftedEnd, offset: startRes.offset, relocated: startRes.relocated };
  }
  return { index, ...resolveLineRange(lines, fileEol, startRes.lineNo, endRes.lineNo, newString), lineStart: startRes.lineNo, lineEnd: endRes.lineNo, relocated: startRes.relocated || endRes.relocated };
}

function resolveSingleEdit(original, lines, fileEol, edit, index, currentVersion, anchorWindow) {
  const e = edit ?? {};
  if (e.oldString !== undefined && e.old !== undefined) throw new TypeError(`edits[${index}] cannot pass both oldString and old`);
  if (e.newString !== undefined && e.new !== undefined) throw new TypeError(`edits[${index}] cannot pass both newString and new`);
  const oldString = e.oldString !== undefined ? e.oldString : e.old;
  const newString = e.newString !== undefined ? e.newString : e.new;
  const { at, startLine, endLine } = e;
  if (typeof newString !== 'string') throw new TypeError(`edits[${index}] requires string new`);
  if (at !== undefined) {
    if (oldString !== undefined || startLine !== undefined || endLine !== undefined) {
      const conflict = [oldString !== undefined && 'old', (startLine !== undefined || endLine !== undefined) && 'startLine/endLine'].filter(Boolean).join('/');
      throw new TypeError(`edits[${index}] cannot combine at with ${conflict}`);
    }
    return resolveAtEdit(lines, fileEol, at, newString, index, anchorWindow);
  }
  if (oldString !== undefined && (typeof oldString !== 'string' || !oldString)) throw new TypeError(`edits[${index}].old must be a non-empty string`);
  for (const [k, v] of [['startLine', startLine], ['endLine', endLine]]) {
    if (v !== undefined && (!Number.isSafeInteger(v) || v < 1)) throw new TypeError(`edits[${index}].${k} must be a positive integer`);
  }
  if (startLine !== undefined && endLine !== undefined && endLine < startLine) throw new TypeError(`edits[${index}].endLine (${endLine}) < startLine (${startLine})`);
  if (oldString === undefined && startLine === undefined) throw new TypeError(`edits[${index}] requires at or old`);

  const ver = currentVersion ? ` (currentVersion=${currentVersion})` : '';
  const assertRange = (s, end) => {
    if (!lines.length || s > lines.length || end > lines.length || end < s) {
      throw new Error(`WORKSPACE_EDIT_OUT_OF_RANGE: edits[${index}] line range ${s}..${end} exceeds file lines (1..${lines.length})${ver}`);
    }
  };
  if (oldString === undefined) {
    const eLine = endLine ?? startLine;
    assertRange(startLine, eLine);
    return { index, ...resolveLineRange(lines, fileEol, startLine, eLine, newString), lineStart: startLine, lineEnd: eLine };
  }

  let windowLines = lines, windowStart = 0, windowEnd = original.length;
  if (startLine !== undefined || endLine !== undefined) {
    const sLine = startLine ?? 1, eLine = endLine ?? lines.length;
    assertRange(sLine, eLine);
    windowLines = lines.slice(sLine - 1, eLine);
    windowStart = windowLines[0].start;
    windowEnd = windowLines[windowLines.length - 1].fullEnd;
  }

  const slice = original.slice(windowStart, windowEnd);
  let normalizedIndent = false;
  let match = tryLiteralMatch(slice, windowStart, lines, oldString, newString)
    ?? tryLineMatch(windowLines, oldString, newString, fileEol, false);
  if (!match) {
    match = tryLineMatch(windowLines, oldString, newString, fileEol, true);
    if (match) normalizedIndent = true;
  }
  if (match && match.count > 1) throw ambiguousError(index, match, lines, currentVersion);
  if (!match) {
    const closest = findClosestMatches(lines, oldString, { hintLine: startLine });
    const err = new Error(formatNotFoundMessage(index, currentVersion, closest));
    err.closestMatches = closest;
    throw err;
  }
  return {
    index, start: match.start, end: match.end, newString: match.newString,
    lineStart: lineNumberForOffset(lines, match.start),
    lineEnd: lineNumberForOffset(lines, Math.max(match.start, match.end - 1)),
    normalizedIndent,
  };
}

/** Normalize single-edit or edits-array payload into an array of edit descriptors. */
export function editList({ edits, at, oldString, old, newString, new: newAlias, startLine, endLine } = {}) {
  if (edits !== undefined) {
    if (Array.isArray(edits) && edits.length && [at, oldString, old, newString, newAlias, startLine, endLine].every(v => v === undefined)) return edits;
    throw new TypeError('provide a non-empty edits array (do not mix with top-level edit fields)');
  }
  const resolvedNew = newString !== undefined ? newString : newAlias;
  const resolvedOld = oldString !== undefined ? oldString : old;
  if (typeof resolvedNew === 'string' && (at !== undefined || (typeof resolvedOld === 'string' && resolvedOld) || Number.isSafeInteger(startLine))) {
    return [{ ...(at !== undefined && { at }), ...(resolvedOld !== undefined && { oldString: resolvedOld }), newString: resolvedNew, ...(startLine !== undefined && { startLine }), ...(endLine !== undefined && { endLine }) }];
  }
  throw new TypeError('edits must be a non-empty array of { at | old, new }');
}

/** Build a bounded contextual preview with fresh line anchors around applied ranges. */
export function buildContextPreview(text, ranges, maxBytesOrOpts = 700) {
  if (!ranges?.length) return undefined;
  const opts = typeof maxBytesOrOpts === 'number' ? { maxBytes: maxBytesOrOpts } : (maxBytesOrOpts ?? {});
  const maxBytes = opts.maxBytes ?? opts.maxChars ?? 700;
  const withHash = opts.withHash ?? true;
  if (!(maxBytes > 0)) return '';
  const newLines = indexLines(text);
  if (!newLines.length) return '(empty file)';
  const windows = ranges.map(r => {
    const sLine = r.startLine ?? lineNumberForOffset(newLines, r.newStart);
    const eLine = r.endLine ?? (r.newEnd > r.newStart ? lineNumberForOffset(newLines, r.newEnd - 1) : sLine);
    return { start: Math.max(1, sLine - 2), end: Math.min(newLines.length, eLine + 2) };
  }).sort((a, b) => a.start - b.start || a.end - b.end);

  const hunks = [windows[0]];
  for (let i = 1; i < windows.length; i++) {
    const prev = hunks[hunks.length - 1];
    if (windows[i].start <= prev.end + 2) prev.end = Math.max(prev.end, windows[i].end);
    else hunks.push({ ...windows[i] });
  }
  const fullHunks = hunks.map(h => formatAnchoredLines(newLines, h.start, h.end, { withHash }).text);
  const direct = fullHunks.join('\n...\n');
  if (utf8ByteLength(direct) <= maxBytes) return direct;

  const maxVis = Math.max(1, Math.min(hunks.length, Math.floor((maxBytes + 5) / 80)));
  const visible = hunks.slice(0, maxVis);
  const more = hunks.length > maxVis ? `\n... (+${hunks.length - maxVis} more)` : '';
  const avail = Math.max(0, maxBytes - (visible.length - 1) * 5 - utf8ByteLength(more));
  const alloc = waterFill(fullHunks.slice(0, maxVis).map(utf8ByteLength), avail, 24);
  const out = visible.map((h, i) => formatAnchoredLines(newLines, h.start, h.end, { maxBytes: alloc[i], withHash }).text).join('\n...\n') + more;
  if (utf8ByteLength(out) <= maxBytes) return out;
  return maxBytes <= 3 ? sliceUtf8Head(out, maxBytes) : `${sliceUtf8Head(out, maxBytes - 3)}...`;
}

/** Validate and atomically apply edits (at-anchor, line-range, and 3-level oldString). */
export function applyEditsDetailed(originalText, edits, { currentVersion = '', preview = true, anchorWindow = 50, withHash = true } = {}) {
  if (!Array.isArray(edits) || !edits.length) throw new TypeError('edits must be a non-empty array');
  const lines = indexLines(originalText);
  const fileEol = detectFileEol(originalText);
  const matches = edits.map((edit, idx) => resolveSingleEdit(originalText, lines, fileEol, edit, idx, currentVersion, anchorWindow))
    .sort((a, b) => (a.start - b.start) || (a.end - b.end) || (a.lineStart - b.lineStart) || (a.index - b.index));

  const parts = [], appliedRanges = [];
  let cursor = 0, outOffset = 0, prev = null, normalizedIndent = false;
  for (const m of matches) {
    const conflictInsert = prev && (
      (m.isInsert && prev.isInsert && prev.lineStart === m.lineStart) ||
      (m.isInsert && !prev.isInsert && m.lineStart >= prev.lineStart && m.lineStart <= prev.lineEnd) ||
      (!m.isInsert && prev.isInsert && prev.lineStart >= m.lineStart && prev.lineStart <= m.lineEnd)
    );
    if (m.start < cursor || conflictInsert) throw new Error(`WORKSPACE_EDIT_OVERLAP: edits[${m.index}] overlaps another edit; merge them into one.`);
    if (m.normalizedIndent) normalizedIndent = true;
    const prefix = originalText.slice(cursor, m.start);
    outOffset += prefix.length;
    const newStart = outOffset;
    parts.push(prefix, m.newString);
    outOffset += m.newString.length;
    appliedRanges.push({ newStart, newEnd: outOffset });
    cursor = m.end;
    prev = m;
  }

  const text = parts.join('') + originalText.slice(cursor);
  const changed = text !== originalText;
  const contextPreview = preview && changed ? buildContextPreview(text, appliedRanges, { withHash }) : undefined;
  return {
    text, changed, replacements: matches.length, appliedRanges, normalizedIndent,
    ...(contextPreview !== undefined && { contextPreview }),
    results: matches.map(({ index, lineStart, lineEnd, relocated, normalizedIndent: ni }) => ({
      index, ok: true, lineStart, lineEnd, ...(relocated && { relocated: true }), ...(ni && { normalizedIndent: true }),
    })),
  };
}

export const applyEdits = (originalText, edits, opts) => applyEditsDetailed(originalText, edits, opts).text;
