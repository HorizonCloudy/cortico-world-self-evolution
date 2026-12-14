import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const PEM_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g,
];
const IGNORED_KEYS = new Set(['PATH', 'HOME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'PWD', 'USER', 'LOGNAME', 'TZ', 'NODE_ENV', 'HOST', 'PORT']);
const PLACEHOLDER_RE = /^(?:true|false|null|none|undefined|changeme|example|placeholder|replace[_-]?me|your[_-][a-z0-9_-]+|todo[_-]?.*|<[^<>]{2,}>|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|([a-z0-9*_.-])\1{7,})$/i;

function parseEnvValue(raw) {
  const s = raw.trim();
  if (!s || s.startsWith('#')) return '';
  if (s[0] === '"' || s[0] === "'") {
    const q = s[0];
    for (let i = 1; i < s.length; i++) {
      if (q === '"' && s[i] === '\\') { i++; continue; }
      if (s[i] === q) return (!s.slice(i + 1).trim() || s.slice(i + 1).trim().startsWith('#')) ? s.slice(1, i) : '';
    }
  }
  return s.replace(/\s+#.*$/, '').trim();
}

const ENV_TEMPLATE_RE = /^\.env\.(?:example|sample|template|dist)(?:\.|$)|\.env\..*\.(?:example|sample|template)$/i;
const isEnvSecretFile = entry => entry.isFile() && (entry.name === '.env' || entry.name.startsWith('.env.')) && !ENV_TEMPLATE_RE.test(entry.name);

function addEnvDir(dir, out) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  for (const d of entries) {
    if (isEnvSecretFile(d)) out.add(join(dir, d.name));
  }
  try {
    for (const p of readdirSync(join(dir, 'providers'), { withFileTypes: true })) {
      if (!p.isDirectory()) continue;
      for (const d of readdirSync(join(dir, 'providers', p.name), { withFileTypes: true })) {
        if (isEnvSecretFile(d)) out.add(join(dir, 'providers', p.name, d.name));
      }
    }
  } catch { /* no providers dir */ }
  return true;
}

/** Collect exact secret values (>= 8 chars, non-placeholder) from .env and providers/*\/.env at startup. */
export function collectEnvSecretValues(source = {}, { minLength = 8 } = {}) {
  const opts = typeof source === 'string' || Array.isArray(source) ? { files: [source].flat() } : (source ?? {});
  const files = new Set();
  for (const dir of [opts.botDir, opts.rootDir, opts.dataDir].filter(Boolean)) addEnvDir(dir, files);
  for (const entry of opts.files ?? []) {
    if (typeof entry !== 'string' || !entry.trim()) continue;
    if (!addEnvDir(entry, files)) files.add(entry);
  }
  const values = new Set();
  for (const file of files) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const s = line.trim().replace(/^export\s+/, '');
      const eq = s.indexOf('=');
      if (!s || s.startsWith('#') || eq <= 0 || IGNORED_KEYS.has(s.slice(0, eq).trim().toUpperCase())) continue;
      const val = parseEnvValue(s.slice(eq + 1));
      if (val.length >= minLength && !PLACEHOLDER_RE.test(val)) values.add(val);
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/** Redact only PEM private key blocks and exact startup-collected .env secret values. */
export function redactSecrets(text, secretValues = []) {
  let out = String(text ?? '');
  for (const re of PEM_PATTERNS) out = out.replace(re, '[redacted]');
  for (const secret of secretValues) {
    if (typeof secret === 'string' && secret.length >= 8) out = out.replaceAll(secret, '[redacted]');
  }
  return out;
}
