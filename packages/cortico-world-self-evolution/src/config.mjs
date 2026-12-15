import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolvePath } from './io/fsx.mjs';

export const ID = 'workspace';
export const PERMS = Object.freeze(['read', 'write', 'execute']);
export const DEFAULT_MAX_LOG_BYTES = 512 * 1024 * 1024;
export const DEFAULT_WAIT_SEC = 10;
export const MAX_WAIT_SEC = 600;
export const DEFAULT_JOB_WAIT_SEC = 120;

const TOGGLES = Object.freeze({ read: 'allowRead', write: 'allowWrite', execute: 'allowExecute' });
const boolOpt = (v, k) => { if (typeof v !== 'boolean') throw new TypeError(`${k} must be a boolean`); return v; };

const V2_KEYS = ['mode', 'allowShell', 'allowExec', 'sandbox', 'sandboxMode', 'allowSkills', 'applyGate', 'workspaceRoot', 'allowedRoots'];

export function legacyConfigKeys(ctx) {
  const has = key => Object.hasOwn(ctx ?? {}, key) || Object.hasOwn(ctx?.cfg ?? {}, key);
  const keys = V2_KEYS.filter(has);
  // allowWrite is shared with 3.x and appears in defaults(). It cannot identify 2.x alone.
  if (keys.length && has('allowWrite')) keys.push('allowWrite');
  return keys;
}

/** Return default World configuration section for Cortico assembly. */
export function defaults() {
  return {
    enabled: false, root: '', stateDir: '', envDir: '', withHash: true, strictCritical: true,
    maxLogBytes: DEFAULT_MAX_LOG_BYTES, defaultWaitSec: DEFAULT_WAIT_SEC,
    loginShell: true, useScope: true, allowRead: true, allowWrite: true, allowExecute: true, permissions: [...PERMS],
  };
}

/** Parse and freeze World runtime configuration once at startup (no policy/sandbox fences). */
export function parseConfig(input = {}) {
  const ctx = input && typeof input === 'object' ? input : {};
  const cfg = ctx.cfg && typeof ctx.cfg === 'object' ? ctx.cfg : {};
  const pick = (k, fallback) => (ctx[k] !== undefined ? ctx[k] : (cfg[k] !== undefined ? cfg[k] : fallback));

  const nonEmpty = v => (typeof v === 'string' && !v.trim() ? undefined : v);

  const rawRoot = nonEmpty(ctx.rootDir) ?? nonEmpty(cfg.rootDir) ?? nonEmpty(cfg.root)
    ?? (ctx.repoRoot || (ctx.dataDir ? join(ctx.dataDir, 'workspace') : '') || ctx.botDir || process.cwd());
  const rootDir = resolvePath(process.cwd(), rawRoot);
  const rawState = nonEmpty(ctx.stateDir) ?? nonEmpty(cfg.stateDir) ?? nonEmpty(cfg.jobsDir)
    ?? (ctx.dataDir ? join(ctx.dataDir, 'wse-state')
      : (ctx.botDir ? join(ctx.botDir, 'wse-state') : join(homedir(), '.local', 'state', 'wse')));
  const stateDir = resolvePath(process.cwd(), rawState);
  const rawEnv = ctx.envDir !== undefined ? ctx.envDir
    : (typeof cfg.envDir === 'string' && cfg.envDir.trim() ? cfg.envDir : (ctx.botDir || rootDir));
  const envDir = rawEnv ? resolvePath(process.cwd(), rawEnv) : '';
  const dataDir = ctx.dataDir ? resolvePath(process.cwd(), ctx.dataDir) : '';

  const withHash = boolOpt(pick('withHash', true), 'withHash');
  const strictCritical = boolOpt(pick('strictCritical', true), 'strictCritical');
  const loginShell = boolOpt(pick('loginShell', true), 'loginShell');
  const useScope = boolOpt(pick('useScope', true), 'useScope');
  const maxLogBytes = pick('maxLogBytes', DEFAULT_MAX_LOG_BYTES);
  if (!Number.isFinite(maxLogBytes) || maxLogBytes < 0) throw new RangeError('maxLogBytes must be >= 0');

  const legacyWait = cfg.maxWaitMs !== undefined ? Math.min(MAX_WAIT_SEC, cfg.maxWaitMs / 1000) : DEFAULT_WAIT_SEC;
  const defaultWaitSec = pick('defaultWaitSec', legacyWait);
  if (!Number.isFinite(defaultWaitSec) || defaultWaitSec < 0 || defaultWaitSec > MAX_WAIT_SEC) {
    throw new RangeError(`defaultWaitSec must be between 0 and ${MAX_WAIT_SEC}`);
  }
  const rawTimeout = pick('defaultTimeoutSec', cfg.defaultTimeoutMs > 0 ? cfg.defaultTimeoutMs / 1000 : undefined);
  if (rawTimeout !== undefined && (!Number.isFinite(rawTimeout) || rawTimeout <= 0)) {
    throw new RangeError('defaultTimeoutSec must be > 0');
  }
  const permInput = pick('permissions', PERMS);
  if (!Array.isArray(permInput)) throw new TypeError('permissions must be an array');
  const permSet = new Set(permInput);
  const permissions = new Set(PERMS.filter(p => permSet.has(p) && boolOpt(pick(TOGGLES[p], true), TOGGLES[p])));

  return Object.freeze({
    id: ID, rootDir, stateDir, envDir, dataDir,
    withHash, strictCritical, maxLogBytes, defaultWaitSec, defaultTimeoutSec: rawTimeout, loginShell, useScope, permissions,
  });
}
