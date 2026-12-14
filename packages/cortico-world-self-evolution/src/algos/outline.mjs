import { indexLines, sliceUtf8Head, utf8ByteLength } from './lines.mjs';

const JS_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);
const SH_EXTS = new Set(['.sh', '.bash', '.zsh']);
const CONTROL_KW = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'do', 'try', 'finally', 'return']);
const REGEX_PREV_CH = new Set(['', '=', '(', ',', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '^', '~']);
const REGEX_PREV_KW = /(?:^|[^$\w])(?:return|throw|case|typeof|void|delete|yield|await|in|of|else)$/;
const CONT_TAIL_RE = /(?:=|=>|,|\(|\[|\?|:|\|\||&&|\?\?|[+\-*/|&])$/;
const formatRow = e => `${e.startLine === e.endLine ? `L${e.startLine}` : `L${e.startLine}-${e.endLine}`} ${e.kind} ${e.name}`;

function normalizeExt(ext = '') {
  const s = String(ext).trim().toLowerCase();
  const dot = s.lastIndexOf('.');
  return dot >= 0 ? s.slice(dot) : (s ? `.${s}` : '');
}

function canStartRegex(code) {
  const t = code.trimEnd();
  if (!t) return true;
  return REGEX_PREV_CH.has(t[t.length - 1]) || REGEX_PREV_KW.test(t);
}

function scanJsLine(raw, state) {
  let code = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i], next = raw[i + 1];
    if (state.inBlock) {
      if (ch === '*' && next === '/') { state.inBlock = false; i++; }
      continue;
    }
    if (state.inTpl) {
      if (ch === '\\') { i++; continue; }
      if (ch === '`') {
        state.inTpl = false;
        if (!state.tplStack.length) code += '"';
      } else if (ch === '$' && next === '{') {
        state.inTpl = false;
        state.tplStack.push(0);
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') { state.inBlock = true; i++; continue; }
    if (ch === '\'' || ch === '"') {
      for (i++; i < raw.length; i++) {
        if (raw[i] === '\\') i++;
        else if (raw[i] === ch) break;
      }
      code += '""';
      continue;
    }
    if (ch === '`') {
      if (!state.tplStack.length) code += '"';
      state.inTpl = true;
      continue;
    }
    if (ch === '/' && canStartRegex(code)) {
      let j = i + 1, inCls = false, closed = false;
      for (; j < raw.length; j++) {
        if (raw[j] === '\\') { j++; continue; }
        if (raw[j] === '[') inCls = true;
        else if (raw[j] === ']') inCls = false;
        else if (raw[j] === '/' && !inCls) { closed = true; break; }
      }
      if (closed) { code += '""'; i = j; continue; }
    }
    if (state.tplStack.length) {
      if (ch === '{') state.tplStack[state.tplStack.length - 1]++;
      else if (ch === '}') {
        if (state.tplStack[state.tplStack.length - 1] === 0) {
          state.tplStack.pop();
          state.inTpl = true;
          continue;
        }
        state.tplStack[state.tplStack.length - 1]--;
      }
    }
    code += ch;
  }
  return code;
}

function countParens(code, prev = 0) {
  let p = prev;
  for (const ch of code) {
    if (ch === '(' || ch === '[') p++;
    else if (ch === ')' || ch === ']') p = Math.max(0, p - 1);
  }
  return p;
}

function skipBalanced(str, start, open, close) {
  if (str[start] !== open) return -1;
  let depth = 0;
  for (let i = start; i < str.length; i++) {
    if (open === '<' && str[i] === '>' && i > start && str[i - 1] === '=') continue;
    if (str[i] === open) depth++;
    else if (str[i] === close && --depth === 0) return i + 1;
  }
  return -1;
}

function isFnExpr(expr) {
  let s = expr.trimStart();
  if (s.startsWith('async') && /^\s/.test(s.slice(5))) s = s.slice(5).trimStart();
  if (/^function\b/.test(s)) return true;
  if (/^[A-Za-z_$][\w$]*\s*=>/.test(s)) return true;
  let i = 0;
  if (s[i] === '<') {
    i = skipBalanced(s, i, '<', '>');
    if (i < 0) return false;
    while (i < s.length && /\s/.test(s[i])) i++;
  }
  if (s[i] !== '(') return false;
  i = skipBalanced(s, i, '(', ')');
  if (i < 0) return false;
  while (i < s.length && /\s/.test(s[i])) i++;
  if (s.startsWith('=>', i)) return true;
  if (s[i] !== ':') return false;
  let brace = 0, angle = 0, paren = 0, bracket = 0;
  for (i++; i < s.length; i++) {
    const ch = s[i];
    if (ch === '{') brace++;
    else if (ch === '}') { if (--brace < 0) return false; }
    else if (ch === '<') angle++;
    else if (ch === '>') {
      if (s[i - 1] === '=') {
        if (brace === 0 && paren === 0 && bracket === 0 && angle === 0) return true;
      } else if (angle > 0) angle--;
    }
    else if (ch === '(') paren++;
    else if (ch === ')') { if (--paren < 0) return false; }
    else if (ch === '[') bracket++;
    else if (ch === ']') { if (--bracket < 0) return false; }
    else if ((ch === '=' && s[i + 1] !== '>' || ch === ';') && brace === 0 && paren === 0 && bracket === 0 && angle === 0) return false;
  }
  return false;
}

function matchBraceDecl(trim, rawTrim, isShell, depth, cls) {
  if (isShell) {
    const m = /^(?:function\s+([A-Za-z_][\w-]*)(?:\s*\(\s*\))?|([A-Za-z_][\w-]*)\s*\(\s*\))\s*\{?/.exec(rawTrim);
    return m ? { kind: 'fn', name: m[1] || m[2], expectsBrace: true } : null;
  }
  if (depth === 0) {
    const fn = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/.exec(trim);
    if (fn) return { kind: 'fn', name: fn[1], expectsBrace: true };
    const cl = /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(trim);
    if (cl) return { kind: 'class', name: cl[1], isClass: true, expectsBrace: true };
    const ty = /^(?:export\s+)?(interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(trim);
    if (ty) return { kind: ty[1], name: ty[2], expectsBrace: ty[1] !== 'type' };
    const dc = /^(?:export\s+)?(const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(.+)/.exec(trim);
    if (dc) {
      return { kind: isFnExpr(dc[3]) ? 'fn' : dc[1], name: dc[2], expectsBrace: false };
    }
    return null;
  }
  if (cls && depth === cls.depth) {
    const mh = /^(?:(?:public|private|protected|static|async|get|set|readonly|override)\s+)*\*?\s*([A-Za-z_$#][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::[^{;]+)?\{/.exec(trim);
    if (mh && !CONTROL_KW.has(mh[1])) return { kind: 'method', name: `${cls.name}.${mh[1]}`, expectsBrace: true };
  }
  return null;
}

function scanBraceOutline(lines, isShell) {
  const entries = [], stack = [];
  const jsState = { inBlock: false, inTpl: false, tplStack: [] };
  let depth = 0, cls = null;
  for (const l of lines) {
    const code = isShell ? l.text.replace(/(^|\s)#.*$/, '') : scanJsLine(l.text, jsState);
    const trim = code.trim();
    const inJsMulti = !isShell && (jsState.inBlock || jsState.inTpl || jsState.tplStack.length > 0);
    const hit = trim ? matchBraceDecl(trim, l.text.trim(), isShell, depth, cls) : null;
    if (hit) {
      while (stack.length && !stack[stack.length - 1].opened && stack[stack.length - 1].baseDepth >= depth) stack.pop();
      const entry = { kind: hit.kind, name: hit.name, startLine: l.lineNo, endLine: l.lineNo };
      entries.push(entry);
      stack.push({ entry, baseDepth: depth, opened: false, isClass: Boolean(hit.isClass), expectsBrace: Boolean(hit.expectsBrace), paren: 0 });
    }
    let sawOpen = false;
    for (const ch of code) {
      if (ch === '{') { depth++; sawOpen = true; }
      else if (ch === '}') depth = Math.max(0, depth - 1);
    }
    for (let k = stack.length - 1; k >= 0; k--) {
      const top = stack[k];
      if (!top.opened && sawOpen && (depth > top.baseDepth || top.entry.startLine === l.lineNo)) {
        top.opened = true;
        if (top.isClass && !cls) cls = { name: top.entry.name, depth: top.baseDepth + 1 };
      }
      if (top.opened) {
        if (depth <= top.baseDepth && !inJsMulti) {
          top.entry.endLine = l.lineNo;
          if (top.isClass && cls?.name === top.entry.name) cls = null;
          stack.splice(k, 1);
        }
      } else {
        top.paren = countParens(code, top.paren);
        const done = trim.endsWith(';') || (!top.expectsBrace && !inJsMulti && top.paren === 0 && !CONT_TAIL_RE.test(trim));
        if (done) {
          if (trim || inJsMulti) top.entry.endLine = l.lineNo;
          stack.splice(k, 1);
        }
      }
    }
  }
  const last = lines[lines.length - 1]?.lineNo ?? 1;
  for (const rem of stack) if (rem.opened) rem.entry.endLine = last;
  return entries;
}

function scanPyLine(line, quote) {
  let i = 0;
  let delta = 0;
  const scanClose = q3 => {
    while (i < line.length) {
      if (line[i] === '\\') { i += 2; continue; }
      if (line.startsWith(q3, i)) { i += 3; return true; }
      i++;
    }
    return false;
  };
  if (quote && !scanClose(quote)) return { quote, delta: 0 };
  while (i < line.length) {
    const ch = line[i];
    if (ch === '#') break;
    if (ch === '\'' || ch === '"') {
      const q3 = ch.repeat(3);
      if (line.startsWith(q3, i)) { i += 3; if (!scanClose(q3)) return { quote: q3, delta }; continue; }
      for (i++; i < line.length; i++) {
        if (line[i] === '\\') i++;
        else if (line[i] === ch) { i++; break; }
      }
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') delta++;
    else if (ch === ')' || ch === ']' || ch === '}') delta--;
    i++;
  }
  return { quote: '', delta };
}

function scanPythonOutline(lines) {
  const entries = [], stack = [];
  let lastCode = 1, pyQuote = '', pyParen = 0;
  for (const l of lines) {
    if (pyQuote) {
      ({ quote: pyQuote } = scanPyLine(l.text, pyQuote));
      if (stack.length) lastCode = l.lineNo;
      continue;
    }
    const t = l.text.trim();
    if (!t || t.startsWith('#')) continue;
    const indent = /^([ \t]*)/.exec(l.text)[1].replace(/\t/g, '    ').length;
    if (pyParen === 0) {
      while (stack.length && indent <= stack[stack.length - 1].indent) stack.pop().entry.endLine = lastCode;
    }
    lastCode = l.lineNo;
    const scanned = scanPyLine(l.text, '');
    pyQuote = scanned.quote;
    const prevParen = pyParen;
    pyParen = Math.max(0, pyParen + scanned.delta);
    if (prevParen > 0) continue;
    const m = /^(?:(class)\s+|(?:async\s+)?(def)\s+)([A-Za-z_]\w*)(?:\s*[:(])/.exec(t);
    if (!m) continue;
    const top = stack[stack.length - 1];
    const parentCls = m[2] && top?.entry.kind === 'class' ? top : null;
    const entry = { kind: m[1] ? 'class' : 'fn', name: parentCls ? `${parentCls.entry.name}.${m[3]}` : m[3], startLine: l.lineNo, endLine: l.lineNo };
    entries.push(entry);
    stack.push({ indent, entry });
  }
  while (stack.length) stack.pop().entry.endLine = lastCode;
  return entries;
}

function scanMarkdownOutline(lines) {
  const entries = [], stack = [];
  let fence = '';
  for (const l of lines) {
    const t = l.text.trim();
    const fm = /^(`{3,}|~{3,})/.exec(t);
    if (fm) {
      if (!fence) fence = fm[1];
      else if (t[0] === fence[0] && fm[1].length >= fence.length && !t.slice(fm[1].length).trim()) fence = '';
      continue;
    }
    if (fence) continue;
    const h = /^(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/.exec(t);
    if (!h) continue;
    const level = h[1].length;
    while (stack.length && level <= stack[stack.length - 1].level) {
      const p = stack.pop().entry;
      p.endLine = Math.max(p.startLine, l.lineNo - 1);
    }
    const entry = { kind: `h${level}`, name: h[2].trim(), startLine: l.lineNo, endLine: l.lineNo };
    entries.push(entry);
    stack.push({ level, entry });
  }
  const total = lines[lines.length - 1]?.lineNo ?? 1;
  for (const item of stack) item.entry.endLine = total;
  return entries;
}

function scanJsonOutline(lines) {
  const entries = [];
  let depth = 0, active = null;
  for (const l of lines) {
    let key = null;
    for (const m of l.text.matchAll(/"((?:\\.|[^"\\])*)"(\s*:)?|([{}[\]])/g)) {
      if (m[1] !== undefined) {
        if (depth === 1 && m[2] && !active) {
          if (key !== null) entries.push({ kind: 'key', name: key, startLine: l.lineNo, endLine: l.lineNo });
          key = m[1];
        }
      } else if (m[3] === '{' || m[3] === '[') {
        if (depth === 1 && key !== null && !active) { active = { kind: 'key', name: key, startLine: l.lineNo, endLine: l.lineNo }; entries.push(active); key = null; }
        depth++;
      } else {
        depth = Math.max(0, depth - 1);
        if (depth === 1 && active) { active.endLine = l.lineNo; active = null; }
        else if (depth === 0 && key !== null && !active) { entries.push({ kind: 'key', name: key, startLine: l.lineNo, endLine: l.lineNo }); key = null; }
      }
    }
    if (key !== null && !active) entries.push({ kind: 'key', name: key, startLine: l.lineNo, endLine: l.lineNo });
  }
  return entries;
}

/** Extract structural symbol outline `{ kind, name, startLine, endLine }` for JS/TS/Py/Md/Sh/JSON. */
export function extractOutline(text, ext, { maxBytes = 4096, maxEntries = 80, startLine = 1 } = {}) {
  const lines = indexLines(String(text ?? ''));
  if (!lines.length) return [];
  const norm = normalizeExt(ext);
  let entries = JS_EXTS.has(norm) ? scanBraceOutline(lines, false)
    : SH_EXTS.has(norm) ? scanBraceOutline(lines, true)
    : norm === '.py' ? scanPythonOutline(lines)
    : (norm === '.md' || norm === '.markdown') ? scanMarkdownOutline(lines)
    : norm === '.json' ? scanJsonOutline(lines) : [];
  if (startLine > 1) entries = entries.filter(e => e.endLine >= startLine);
  if (entries.length > maxEntries) entries = entries.slice(0, maxEntries);
  if (maxBytes === undefined || maxBytes === Infinity) return entries;
  const bounded = [];
  for (let used = 0; bounded.length < entries.length; bounded.push(entries[bounded.length])) {
    const add = utf8ByteLength(formatRow(entries[bounded.length])) + (bounded.length ? 1 : 0);
    if (used + add > maxBytes) break;
    used += add;
  }
  return bounded;
}

/** Render compact plain-text outline (e.g. `L12-48 fn parseCalls`) strictly within maxBytes. */
export function formatOutline(entries, { maxBytes = 4096 } = {}) {
  if (!Array.isArray(entries) || !entries.length || maxBytes <= 0) return '';
  const rows = [];
  for (let i = 0, bytes = 0; i < entries.length; i++) {
    const row = formatRow(entries[i]);
    const add = utf8ByteLength(row) + (rows.length ? 1 : 0);
    if (bytes + add > maxBytes) {
      const more = `... (+${entries.length - i} more)`;
      if (bytes + utf8ByteLength(more) + (rows.length ? 1 : 0) <= maxBytes) rows.push(more);
      else if (rows.length) {
        rows.pop();
        const alt = `... (+${entries.length - i + 1} more)`;
        if (utf8ByteLength([...rows, alt].join('\n')) <= maxBytes) rows.push(alt);
      }
      break;
    }
    rows.push(row);
    bytes += add;
  }
  const out = rows.join('\n');
  return utf8ByteLength(out) <= maxBytes ? out : sliceUtf8Head(out, maxBytes);
}

const mdSlug = s => s.toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
const pickUnique = list => (list.length === 1 ? list[0] : null);

/** Look up symbol line range: exact, unique `.method` suffix, case-insensitive, or Markdown slug. */
export function findSymbolRange(entries, symbolName) {
  if (!Array.isArray(entries) || typeof symbolName !== 'string') return null;
  const q = symbolName.trim();
  if (!q) return null;

  const exact = entries.filter(e => e.name === q);
  let hit = exact.length ? exact[0] : pickUnique(entries.filter(e => e.name.endsWith(`.${q}`)));
  if (!hit) {
    const ql = q.toLowerCase();
    hit = pickUnique(entries.filter(e => e.name.toLowerCase() === ql))
      ?? pickUnique(entries.filter(e => e.name.toLowerCase().endsWith(`.${ql}`)));
  }
  if (!hit) {
    const qs = mdSlug(q);
    if (qs) hit = pickUnique(entries.filter(e => e.kind.startsWith('h') && mdSlug(e.name) === qs));
  }
  return hit ? { kind: hit.kind, name: hit.name, startLine: hit.startLine, endLine: hit.endLine } : null;
}
