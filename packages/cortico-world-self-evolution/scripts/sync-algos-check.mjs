import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ALGOS_DIR = join(ROOT, 'src', 'algos');

const REQUIRED_EXPORTS = {
  'lines.mjs': [
    'detectFileEol', 'normalizeEol', 'indexLines', 'lineNumberForOffset',
    'decodeTextSlice', 'lineHash', 'formatAnchoredLines', 'utf8ByteLength',
  ],
  'match.mjs': [
    'parseAnchorSpec', 'relocateAnchor', 'applyEditsDetailed', 'applyEdits',
    'findClosestMatches', 'formatNotFoundMessage', 'buildContextPreview', 'editList',
  ],
  'budget.mjs': [
    'waterFill', 'trimHeadTailBytes', 'formatSectionedOutput', 'readByteBudget',
  ],
  'outline.mjs': [
    'extractOutline', 'formatOutline', 'findSymbolRange',
  ],
  'glob.mjs': [
    'compileGlob', 'parsePathRange',
  ],
};

const FORBIDDEN_MODULES = new Set([
  'fs', 'fs/promises', 'child_process', 'os', 'net', 'http', 'https', 'http2',
  'dgram', 'tls', 'dns', 'cluster', 'worker_threads', 'vm', 'module',
]);
const GATEWAY_DEBT_PATTERNS = [/\\vert\{\}/, /repairVertPlaceholder/, /repairMarkdownAutolinks/, /repairShellPercentEscapes/];
const IMPORT_RE = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|^\s*export\s+(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^};]*\})\s+from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;

const files = readdirSync(ALGOS_DIR).filter(f => f.endsWith('.mjs')).sort();
for (const expected of Object.keys(REQUIRED_EXPORTS)) {
  assert.ok(files.includes(expected), `Missing required algorithm module: src/algos/${expected}`);
}

let totalLines = 0;
let forbiddenCount = 0;
const stats = [];

for (const file of files) {
  const fullPath = join(ALGOS_DIR, file);
  const src = readFileSync(fullPath, 'utf8');
  const lines = src.length ? src.split('\n').length - (src.endsWith('\n') ? 1 : 0) : 0;
  totalLines += lines;

  const imports = [];
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
    imports.push(spec);
    const bare = spec.replace(/^node:/, '');
    if (FORBIDDEN_MODULES.has(bare) || spec.startsWith('node:') || !spec.startsWith('./')) {
      forbiddenCount++;
      throw new Error(`Forbidden non-pure import "${spec}" in src/algos/${file}`);
    }
  }
  if (/\bprocess\.(?:binding|dlopen)\b/.test(src)) {
    forbiddenCount++;
    throw new Error(`Forbidden process binding in src/algos/${file}`);
  }

  for (const re of GATEWAY_DEBT_PATTERNS) {
    assert.ok(!re.test(src), `Gateway repair debt matched ${re} in src/algos/${file}`);
  }

  const mod = await import(pathToFileURL(fullPath).href);
  const required = REQUIRED_EXPORTS[file] ?? [];
  for (const sym of required) {
    assert.equal(typeof mod[sym], 'function', `Missing export ${sym}() in src/algos/${file}`);
  }
  stats.push({ file, lines, exports: Object.keys(mod).length, imports: imports.length });
}

console.log('=== cortico-world-self-evolution src/algos/ sync & zero-I/O check ===');
for (const s of stats) {
  console.log(`  src/algos/${s.file.padEnd(12)} ${String(s.lines).padStart(4)}L  exports=${s.exports}  relImports=${s.imports}`);
}
console.log(`  TOTAL                  ${String(totalLines).padStart(4)}L  forbiddenIO=${forbiddenCount}`);
