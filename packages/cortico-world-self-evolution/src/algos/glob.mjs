function expandBraces(pattern) {
  let open = -1;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\') { i++; continue; }
    if (pattern[i] === '{') { open = i; break; }
  }
  if (open < 0) return [pattern];
  const parts = [];
  for (let i = open, depth = 0, start = open + 1; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') { i++; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      if (--depth === 0) {
        parts.push(pattern.slice(start, i));
        const prefix = pattern.slice(0, open);
        const suffix = pattern.slice(i + 1);
        return parts.flatMap(part => expandBraces(`${prefix}${part}${suffix}`));
      }
    } else if (ch === ',' && depth === 1) {
      parts.push(pattern.slice(start, i));
      start = i + 1;
    }
  }
  return [pattern];
}

function globAtomToRegexSource(glob) {
  const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  let out = '^';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '\\' && i + 1 < glob.length) out += esc(glob[++i]);
    else if (ch === '*') {
      if (glob[i + 1] === '*') {
        while (glob[i + 1] === '*') i++;
        out += glob[i + 1] === '/' ? (i++, '(?:.+/)?') : '.*';
      } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else if (ch === '[') {
      const end = glob.indexOf(']', i + 1);
      if (end > i + 1) {
        const body = glob.slice(i + 1, end);
        const cls = `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`;
        try {
          new RegExp(cls);
          out += cls;
          i = end;
          continue;
        } catch {
          // Invalid character class (e.g. [z-a]) degrades to literal '['
        }
      }
      out += '\\[';
    } else out += esc(ch);
  }
  return `${out}$`;
}

/** Compile a POSIX-style glob pattern (*, **, ?, [...], {a,b}) into a relative-path predicate. */
export function compileGlob(rawGlob) {
  if (typeof rawGlob !== 'string' || !rawGlob.trim()) throw new TypeError('glob must be a non-empty string');
  const norm = rawGlob.trim().replace(/^\.\//, '').replace(/\/+$/, '');
  const hasSlash = norm.includes('/');
  const regexes = expandBraces(norm).map(pat => {
    try { return new RegExp(globAtomToRegexSource(pat)); }
    catch (cause) { throw new TypeError(`invalid glob pattern: ${rawGlob}`, { cause }); }
  });
  return relPath => {
    const posix = relPath.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
    const target = hasSlash ? posix : posix.slice(posix.lastIndexOf('/') + 1);
    return regexes.some(re => re.test(target));
  };
}

const RANGE_SUFFIX_RE = /^(-\d+|\d+(?:-\d*)?)$/;

/** Parse `path[:range]` or `path#symbol` (Windows drive-letter safe). */
export function parsePathRange(spec) {
  if (typeof spec !== 'string' || !spec.trim()) throw new TypeError('path spec must be a non-empty string');
  let rest = spec.trim();
  let startLine;
  let endLine;
  const lastSep = Math.max(rest.lastIndexOf('/'), rest.lastIndexOf('\\'));
  const colon = rest.lastIndexOf(':');
  if (colon > 0 && !(colon === 1 && /^[A-Za-z]:/.test(rest)) && colon > lastSep && RANGE_SUFFIX_RE.test(rest.slice(colon + 1))) {
    const suffix = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (suffix.includes('-') && !suffix.startsWith('-')) {
      const [s, e] = suffix.split('-');
      startLine = Number(s);
      if (e !== '') endLine = Number(e);
    } else {
      startLine = Number(suffix);
      if (!suffix.startsWith('-')) endLine = startLine;
    }
    if (!Number.isSafeInteger(startLine) || startLine === 0 || (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < startLine))) {
      throw new TypeError(`invalid line range in path spec: ${spec}`);
    }
  }
  let symbol;
  const lastSep2 = Math.max(rest.lastIndexOf('/'), rest.lastIndexOf('\\'));
  let hash = rest.lastIndexOf('#');
  if (hash === rest.length - 1) hash = hash > 0 ? rest.lastIndexOf('#', hash - 1) : -1;
  if (hash > lastSep2 + 1 && hash < rest.length - 1) {
    const sym = rest.slice(hash + 1).trim();
    if (sym.length > 0 && !/[\r\n]/.test(sym)) {
      symbol = sym;
      rest = rest.slice(0, hash);
    }
  }
  return {
    path: rest,
    ...(symbol !== undefined && { symbol }),
    ...(startLine !== undefined && { startLine }),
    ...(endLine !== undefined && { endLine }),
  };
}
