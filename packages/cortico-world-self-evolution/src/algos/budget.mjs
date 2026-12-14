import { sliceUtf8Head, sliceUtf8Tail, utf8ByteLength } from './lines.mjs';

export const SINGLE_READ_BYTES = 12 * 1024;
export const EXPLICIT_RANGE_CAP_BYTES = 40 * 1024;
export const BATCH_READ_CAP_BYTES = 32 * 1024;

/** Fairly distribute totalBudget across lengths so shorter items stay intact. */
export function waterFill(lengths, totalBudget, minShare = 0) {
  if (!Array.isArray(lengths) || !lengths.length) return [];
  const cap = lengths.map(n => Math.max(0, Math.floor(Number(n) || 0)));
  if (!(totalBudget > 0)) return cap.map(() => 0);

  const ranked = cap.map((len, idx) => ({ idx, len })).sort((a, b) => a.len - b.len || a.idx - b.idx);
  const alloc = new Array(cap.length).fill(0);
  let remaining = Math.floor(totalBudget);

  for (let i = 0; i < ranked.length; i++) {
    const left = ranked.length - i;
    const share = Math.floor(remaining / left);
    if (ranked[i].len <= share) {
      alloc[ranked[i].idx] = ranked[i].len;
      remaining -= ranked[i].len;
      continue;
    }
    // Clamp any minShare floor to <= share so sum(alloc) never exceeds totalBudget.
    const extra = remaining % left;
    for (let j = i; j < ranked.length; j++) {
      const target = share + (j - i < extra ? 1 : 0);
      alloc[ranked[j].idx] = Math.min(ranked[j].len, Math.max(0, target));
    }
    break;
  }
  return alloc;
}

function countTextLines(text) {
  if (!text) return 0;
  let count = 0;
  for (let pos = 0; (pos = text.indexOf('\n', pos)) >= 0;) { count++; pos++; }
  return text.endsWith('\n') ? count : count + 1;
}

function formatOmittedLabel(middle) {
  const lines = Math.max(1, countTextLines(middle));
  const bytes = utf8ByteLength(middle);
  return lines <= 1 && bytes > 200 ? `${bytes} bytes omitted` : `${lines} lines omitted`;
}

/** Trim text to head + marker + tail strictly within maxBytes (UTF-8 & surrogate safe). */
export function trimHeadTailBytes(text, maxBytes, { headRatio = 0.6, marker } = {}) {
  const str = String(text ?? '');
  const totalBytes = utf8ByteLength(str);
  if (totalBytes <= maxBytes) return { text: str, truncated: false, bytes: totalBytes };
  if (maxBytes <= 0) return { text: '', truncated: true, bytes: 0 };

  const resolveMarker = (middle, hasHead, hasTail) => {
    if (typeof marker === 'function') {
      return String(marker({
        omittedBytes: utf8ByteLength(middle),
        omittedLines: countTextLines(middle),
        omittedChars: middle.length,
      }));
    }
    if (typeof marker === 'string') return marker;
    return `${hasHead ? '\n' : ''}[… ${formatOmittedLabel(middle)} …]${hasTail ? '\n' : ''}`;
  };

  const probe = resolveMarker(str, true, true);
  const probeBytes = utf8ByteLength(probe);
  if (maxBytes <= probeBytes + 16) {
    const clipped = headRatio <= 0 ? sliceUtf8Tail(str, maxBytes) : sliceUtf8Head(str, maxBytes);
    return { text: clipped, truncated: true, bytes: utf8ByteLength(clipped) };
  }

  const avail = maxBytes - probeBytes;
  const ratio = Math.max(0, Math.min(1, headRatio));
  let head = sliceUtf8Head(str, Math.floor(avail * ratio));
  let tail = sliceUtf8Tail(str, avail - Math.floor(avail * ratio));

  const headNl = head.lastIndexOf('\n');
  if (headNl > Math.floor(head.length * 0.5)) {
    head = head.slice(0, headNl);
    if (head.endsWith('\r')) head = head.slice(0, -1);
  }
  const tailNl = tail.indexOf('\n');
  if (tailNl >= 0 && tailNl < Math.floor(tail.length * 0.4)) tail = tail.slice(tailNl + 1);
  if (head.length + tail.length > str.length) tail = str.slice(head.length);

  let middle = str.slice(head.length, str.length - tail.length);
  let sep = resolveMarker(middle, head.length > 0, tail.length > 0);
  let sepBytes = utf8ByteLength(sep);
  let out = `${head}${sep}${tail}`;
  let outBytes = utf8ByteLength(out);

  if (outBytes > maxBytes) {
    if (sepBytes > maxBytes) {
      out = sliceUtf8Head(str, maxBytes);
    } else {
      const budgetLeft = maxBytes - sepBytes;
      if (utf8ByteLength(head) > budgetLeft) {
        head = sliceUtf8Head(head, Math.floor(budgetLeft * ratio));
        tail = sliceUtf8Tail(tail, budgetLeft - utf8ByteLength(head));
      } else {
        tail = sliceUtf8Tail(tail, budgetLeft - utf8ByteLength(head));
      }
      middle = str.slice(head.length, str.length - tail.length);
      sep = resolveMarker(middle, head.length > 0, tail.length > 0);
      out = utf8ByteLength(sep) + utf8ByteLength(head) + utf8ByteLength(tail) <= maxBytes
        ? `${head}${sep}${tail}`
        : sliceUtf8Head(`${head}${sep}${tail}`, maxBytes);
    }
    outBytes = utf8ByteLength(out);
  }
  return { text: out, truncated: true, bytes: outBytes };
}

function splitSections(text) {
  const matches = [...text.matchAll(/^=== [^\r\n]*$/gm)];
  if (matches.length < 2) return null;
  const sections = [];
  if (matches[0].index > 0) {
    const pre = text.slice(0, matches[0].index).replace(/\r?\n$/, '');
    if (pre.trim()) sections.push({ header: '', body: pre });
  }
  for (let i = 0; i < matches.length; i++) {
    const start = matches[i].index;
    const header = matches[i][0].replace(/\r$/, '');
    const eolLen = text[start + matches[i][0].length] === '\r' ? 2 : 1;
    const bodyStart = start + matches[i][0].length + eolLen;
    const nextStart = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const body = bodyStart <= nextStart ? text.slice(bodyStart, nextStart).replace(/\r?\n$/, '') : '';
    sections.push({ header, body });
  }
  return sections;
}

/** Water-fill and format multi-section (`=== label`) output strictly within maxBytes. */
export function formatSectionedOutput(text, maxBytes = 10 * 1024) {
  const sections = splitSections(String(text ?? ''));
  if (!sections) return null;

  let visible = sections;
  let notice = '';
  if (sections.length > 24) {
    visible = [...sections.slice(0, 10), ...sections.slice(-10)];
    notice = `[… ${sections.length - 20} sections omitted; see logPath …]`;
  }

  const overhead = (visible.length - 1) + (notice ? utf8ByteLength(notice) + 2 : 0) + 8;
  const totalBudget = Math.max(120, maxBytes - overhead);
  const rawTexts = visible.map(s => (s.header ? (s.body ? `${s.header}\n${s.body}` : s.header) : s.body));
  const alloc = waterFill(rawTexts.map(utf8ByteLength), totalBudget, 40);

  const rendered = visible.map((sec, i) => {
    const full = rawTexts[i];
    const budget = alloc[i];
    if (utf8ByteLength(full) <= budget) return full;
    if (!sec.header) return trimHeadTailBytes(sec.body, budget, { headRatio: 0.35 }).text;
    const headerBytes = utf8ByteLength(sec.header);
    if (budget <= headerBytes + 20) return sliceUtf8Head(full, Math.max(16, budget));
    const trimmed = trimHeadTailBytes(sec.body, budget - headerBytes - 1, { headRatio: 0.35 }).text;
    return `${sec.header}\n${trimmed}`;
  });

  const joined = notice
    ? [...rendered.slice(0, 10), notice, ...rendered.slice(10)].join('\n')
    : rendered.join('\n');
  return utf8ByteLength(joined) <= maxBytes ? joined : sliceUtf8Head(joined, maxBytes);
}

/** Compute workspace_read UTF-8 byte budget (12 KB single, 40 KB range cap, 32 KB batch cap). */
export function readByteBudget({ pathCount = 1, explicitRange = false, requestedMaxBytes } = {}) {
  if (!Number.isSafeInteger(pathCount) || pathCount < 1) {
    throw new TypeError('pathCount must be a positive safe integer');
  }
  if (requestedMaxBytes !== undefined) {
    if (!Number.isSafeInteger(requestedMaxBytes) || requestedMaxBytes < 1) {
      throw new TypeError('requestedMaxBytes must be a positive safe integer');
    }
    const cap = pathCount === 1 && explicitRange ? EXPLICIT_RANGE_CAP_BYTES : BATCH_READ_CAP_BYTES;
    return Math.min(cap, requestedMaxBytes);
  }
  if (pathCount === 1) {
    return explicitRange ? EXPLICIT_RANGE_CAP_BYTES : SINGLE_READ_BYTES;
  }
  return Math.min(BATCH_READ_CAP_BYTES, 8 * 1024 + 6 * 1024 * pathCount);
}
