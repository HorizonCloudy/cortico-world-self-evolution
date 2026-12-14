const ANCHOR_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const UTF8_LOSSY = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });

/** Compute UTF-8 byte length of a JS string without allocating. */
export function utf8ByteLength(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xD800 && c <= 0xDBFF && (str.charCodeAt(i + 1) & 0xFC00) === 0xDC00) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

function sliceUtf8(str, maxBytes, fromEnd) {
  if (maxBytes <= 0 || !str) return '';
  let bytes = 0;
  let i = fromEnd ? str.length : 0;
  while (fromEnd ? i > 0 : i < str.length) {
    const c = str.charCodeAt(fromEnd ? i - 1 : i);
    const isSurrogate = fromEnd
      ? ((c & 0xFC00) === 0xDC00 && i >= 2 && (str.charCodeAt(i - 2) & 0xFC00) === 0xD800)
      : ((c & 0xFC00) === 0xD800 && i + 1 < str.length && (str.charCodeAt(i + 1) & 0xFC00) === 0xDC00);
    const step = isSurrogate ? 2 : 1;
    const charBytes = isSurrogate ? 4 : c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    i += fromEnd ? -step : step;
  }
  return fromEnd ? str.slice(i) : str.slice(0, i);
}

export const sliceUtf8Head = (str, maxBytes) => sliceUtf8(str, maxBytes, false);
export const sliceUtf8Tail = (str, maxBytes) => sliceUtf8(str, maxBytes, true);

/** Deterministic 2-char lowercase alphanumeric line hash (FNV-1a over 36x36 space). */
export function lineHash(lineText) {
  const s = String(lineText ?? '').replace(/\r?\n$/, '').replace(/\r$/, '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  h ^= h >>> 16;
  const idx = (h >>> 0) % 1296;
  return ANCHOR_CHARS[(idx / 36) | 0] + ANCHOR_CHARS[idx % 36];
}

export const detectFileEol = text => (text.includes('\r\n') ? '\r\n' : '\n');
export const normalizeEol = (text, eol) =>
  (eol === '\r\n' ? text.replace(/\r?\n/g, '\r\n') : text.replace(/\r\n/g, '\n'));

/** Index lines with 1-based lineNo, char offsets, text without EOL, and eol string. */
export function indexLines(text) {
  if (!text) return [];
  const lines = [];
  for (let pos = 0, lineNo = 1; pos < text.length; lineNo++) {
    const nl = text.indexOf('\n', pos);
    if (nl < 0) {
      const hasCr = text.endsWith('\r');
      const contentEnd = hasCr ? text.length - 1 : text.length;
      lines.push({ lineNo, start: pos, contentEnd, fullEnd: text.length, text: text.slice(pos, contentEnd), eol: hasCr ? '\r' : '' });
      break;
    }
    const isCrLf = nl > pos && text[nl - 1] === '\r';
    const contentEnd = isCrLf ? nl - 1 : nl;
    lines.push({ lineNo, start: pos, contentEnd, fullEnd: nl + 1, text: text.slice(pos, contentEnd), eol: isCrLf ? '\r\n' : '\n' });
    pos = nl + 1;
  }
  return lines;
}

/** Binary search 1-based line number from indexLines() entries or numeric start offsets. */
export function lineNumberForOffset(lineStarts, offset) {
  if (!lineStarts?.length) return 1;
  let lo = 0;
  let hi = lineStarts.length - 1;
  if (typeof lineStarts[0] === 'number') {
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(1, hi + 1);
  }
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const item = lineStarts[mid];
    if (offset < item.start) hi = mid - 1;
    else if (offset >= item.fullEnd) lo = mid + 1;
    else return item.lineNo;
  }
  return offset < lineStarts[0].start ? lineStarts[0].lineNo : lineStarts[lineStarts.length - 1].lineNo;
}

/** Decode a UTF-8 byte slice with NUL binary detection and optional partial-tail trimming. */
export function decodeTextSlice(buf, { partial = false, strict = false } = {}) {
  const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (view.includes(0)) throw new Error('WORKSPACE_BINARY_FILE');
  let trim = 0;
  if (partial && view.length && view[view.length - 1] >= 0x80) {
    let lead = view.length - 1;
    while (lead > 0 && view.length - 1 - lead < 3 && (view[lead] & 0xC0) === 0x80) lead--;
    const b = view[lead];
    const exp = b >= 0xF0 && b <= 0xF4 ? 4 : b >= 0xE0 && b <= 0xEF ? 3 : b >= 0xC2 && b <= 0xDF ? 2 : 0;
    if (exp > 0 && view.length - lead < exp) trim = view.length - lead;
  }
  const slice = trim ? view.subarray(0, view.length - trim) : view;
  try {
    return { text: UTF8_FATAL.decode(slice), consumedBytes: slice.length, invalidUtf8: false };
  } catch (cause) {
    if (strict) throw new Error('WORKSPACE_INVALID_UTF8: invalid UTF-8 byte sequence', { cause });
    return { text: UTF8_LOSSY.decode(slice), consumedBytes: slice.length, invalidUtf8: true };
  }
}

/** Render lines as `N:hh|text` (or `N|text` when withHash=false) within a UTF-8 byte budget. */
export function formatAnchoredLines(lines, startLine1Based = 1, endLine1Based = lines?.length ?? 0, { maxBytes = Infinity, withHash = true, clipLongLines } = {}) {
  const total = lines?.length ?? 0;
  const reqStart = Math.max(1, startLine1Based ?? 1);
  const reqEnd = Math.min(total, endLine1Based ?? total);
  if (!total || reqStart > total || reqEnd < reqStart) {
    return { text: '', startLine: total ? reqStart : 0, endLine: total ? reqStart - 1 : 0, truncated: false, nextStartLine: null, remainingLines: 0, bytes: 0 };
  }
  if (!(maxBytes > 0)) {
    return { text: '', startLine: reqStart, endLine: reqStart - 1, truncated: true, nextStartLine: reqStart, remainingLines: total - reqStart + 1, bytes: 0 };
  }
  const shouldClipLong = clipLongLines ?? ((reqEnd - reqStart + 1) > 3);
  const out = [];
  let bytes = 0;
  let actualEnd = reqStart - 1;
  let truncated = false;
  for (let ln = reqStart; ln <= reqEnd; ln++) {
    const item = lines[ln - 1];
    const lineText = typeof item === 'string' ? item : item.text;
    const lineNo = typeof item === 'string' ? ln : (item.lineNo ?? ln);
    const hash = withHash ? lineHash(lineText) : '';
    let displayText = lineText;
    if (shouldClipLong) {
      const lineBytes = utf8ByteLength(lineText);
      if (lineBytes > 400) {
        const head = sliceUtf8Head(lineText, 240);
        const omitted = lineBytes - utf8ByteLength(head);
        displayText = `${head}…[+${omitted} B]`;
      }
    }
    const row = withHash ? `${lineNo}:${hash}|${displayText}` : `${lineNo}|${displayText}`;
    const addBytes = utf8ByteLength(row) + (out.length ? 1 : 0);
    if (out.length > 0 && bytes + addBytes > maxBytes) { truncated = true; break; }
    if (out.length === 0 && addBytes > maxBytes) {
      const clipped = sliceUtf8Head(row, maxBytes);
      out.push(clipped);
      bytes = utf8ByteLength(clipped);
      if (clipped) actualEnd = ln;
      truncated = true;
      break;
    }
    out.push(row);
    bytes += addBytes;
    actualEnd = ln;
  }
  return {
    text: out.join('\n'),
    startLine: reqStart,
    endLine: actualEnd,
    truncated,
    nextStartLine: actualEnd < total ? actualEnd + 1 : null,
    remainingLines: Math.max(0, total - actualEnd),
    bytes,
  };
}
