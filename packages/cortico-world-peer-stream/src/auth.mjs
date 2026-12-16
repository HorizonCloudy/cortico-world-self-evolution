import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

function authError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function normalizeHost(host) {
  if (typeof host !== 'string') return '';
  return host.trim().replace(/^\[(.*)\]$/, '$1').toLowerCase();
}

export function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(normalizeHost(host));
}

export function assertLoopbackHost(host) {
  const normalized = normalizeHost(host);
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw authError(
      'NON_LOOPBACK_HOST_FORBIDDEN',
      `peer-stream only allows loopback hosts (127.0.0.1, ::1, localhost); got ${JSON.stringify(host)}`,
    );
  }
  return normalized;
}

export function assertLoopbackUrl(rawUrl, label = 'callbackUrl') {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw authError('INVALID_LOOPBACK_URL', `${label} must be a non-empty URL`);
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw authError('INVALID_LOOPBACK_URL', `${label} is not a valid URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw authError('INVALID_LOOPBACK_URL', `${label} must use http or https`);
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw authError(
      'NON_LOOPBACK_URL_FORBIDDEN',
      `${label} must target a loopback host; got ${parsed.hostname}`,
    );
  }
  return parsed;
}

export function assertNonEmptyToken(token, label = 'token') {
  if (typeof token !== 'string' || !token.trim()) {
    throw authError('TOKEN_REQUIRED', `${label} must be a non-empty string`);
  }
  if (/\s/.test(token.trim())) {
    throw authError('INVALID_TOKEN_FORMAT', `${label} must not contain whitespace`);
  }
  return token.trim();
}

export function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return '';
  const match = /^\s*Bearer\s+(\S+)\s*$/i.exec(authHeader);
  return match ? match[1] : '';
}

export function readTokenFile(filePath, { requirePrivateMode = true } = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw authError('TOKEN_FILE_REQUIRED', 'token file path must be non-empty');
  }
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw authError('INVALID_TOKEN_FILE', `token path is not a regular file: ${filePath}`);
  }
  if (requirePrivateMode && process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw authError(
      'INSECURE_TOKEN_FILE',
      `token file ${filePath} must restrict group/other access (expected 0600)`,
    );
  }
  return assertNonEmptyToken(readFileSync(filePath, 'utf8').trim(), `token file (${filePath})`);
}

export function loadOrCreateInboundToken(dir) {
  const path = join(dir, 'peer-stream.token');
  if (existsSync(path)) return readTokenFile(path);

  mkdirSync(dir, { recursive: true });
  const token = randomBytes(32).toString('hex');
  try {
    writeFileSync(path, `${token}\n`, { flag: 'wx', mode: process.platform === 'win32' ? undefined : 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') return readTokenFile(path);
    throw error;
  }
  return token;
}

export function redactSecrets(input, secrets = []) {
  let out = String(input ?? '');
  for (const secret of secrets) {
    if (typeof secret !== 'string') continue;
    const trimmed = secret.trim();
    if (!trimmed) continue;
    out = out.split(trimmed).join('[REDACTED]');
  }
  return out;
}
