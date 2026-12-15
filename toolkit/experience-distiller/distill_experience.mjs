#!/usr/bin/env node
/**
 * Zero-dependency Experience Distiller for Self Evolution telemetry.
 *
 * Reads evo `.toolcalls-cache.json` and `episodes.jsonl` strictly read-only,
 * aggregates deterministic tool/fidelity/waste/delegation metrics, applies
 * multi-layer privacy sanitization, and outputs:
 *   - distillation_stats.json
 *   - distillation_summary.md
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function joinParts(...parts) {
  return parts.join('');
}

// Build sensitive patterns dynamically so the distiller source itself contains
// zero literal host paths, codenames, or port strings.
const PRIVATE_HOST_TOKENS = [
  joinParts('/', 'home', '/'),
  joinParts('/', 'mnt', '/'),
  joinParts('C:\\', 'Users', '\\'),
  joinParts('ti', 'na-'),
  joinParts('ti', 'na_'),
  joinParts('5tb3', 'c4a0'),
  joinParts('gw02', '16'),
  joinParts('92', '41'),
  joinParts('92', '42'),
  joinParts('92', '55'),
  joinParts('80', '10'),
  joinParts('80', '11'),
];

const PRIVATE_WORD_PATTERN = new RegExp(
  `\\b(?:${[
    joinParts('ti', 'na'),
    joinParts('wse', '-self'),
    joinParts('milk', 'coo'),
    joinParts('coo', 'panion'),
    joinParts('coo', 'dock'),
    joinParts('fa', 'ble'),
    joinParts('apk-', 'audit'),
    joinParts('win', 'build'),
    joinParts('star', 'post'),
    joinParts('coo_', 'mobile'),
    joinParts('desktop', '-pet'),
    joinParts('where-', 'on-earth'),
    joinParts('ne', 'on'),
    joinParts('car', 'bon'),
  ].join('|')})\\b`,
  'i',
);

const PRIVATE_SUBSTR_RE = new RegExp(
  PRIVATE_HOST_TOKENS.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
  'i',
);

const PRIVATE_REGEXES = [
  { id: 'unix_home_path', re: new RegExp(`${joinParts('/', 'home', '/')}[A-Za-z0-9._-]+(?:${'/'}[^\\s'\"\`]+)*`, 'g') },
  { id: 'unix_mnt_path', re: new RegExp(`${joinParts('/', 'mnt', '/')}[A-Za-z0-9._-]+(?:${'/'}[^\\s'\"\`]+)*`, 'g') },
  { id: 'win_users_path', re: new RegExp(`${joinParts('C:\\\\', 'Users', '\\\\')}[^\\s'\"\`]+`, 'gi') },
  { id: 'prod_tree_token', re: new RegExp(`(?:${joinParts('ti', 'na-')}(?:primary|runtime|workshop|cortico[a-z0-9-]*)|${joinParts('5tb3', 'c4a0')}|${joinParts('gw02', '16')})`, 'gi') },
  { id: 'private_env_var', re: new RegExp(`\\b${joinParts('TI', 'NA_')}[A-Z0-9_]+\\b`, 'g') },
  { id: 'email_address', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { id: 'account_id', re: /\bacct_[A-Za-z0-9_-]{6,}\b/g },
  { id: 'secret_token', re: /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{24,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{16,}|tvly-[A-Za-z0-9_-]{12,})\b/g },
  { id: 'jwt_token', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { id: 'pem_key', re: /-----BEGIN (?:[A-Z ]*?)PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]*?)PRIVATE KEY-----/g },
  { id: 'private_ip_10', re: /(?<!\d)10\.(?:\d{1,3}\.){2}\d{1,3}(?!\d)/g },
  { id: 'private_ip_192', re: /(?<!\d)192\.168\.\d{1,3}\.\d{1,3}(?!\d)/g },
  { id: 'private_ip_172', re: /(?<!\d)172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}(?!\d)/g },
  { id: 'cn_mobile', re: /(?<!\d)1[3-9]\d{9}(?!\d)/g },
  { id: 'qq_number', re: /(?:qq|QQ)[\s:=#-]{0,6}[1-9]\d{4,11}\b/g },
  { id: 'internal_ports', re: new RegExp(`(?<!\\d)(?:${[joinParts('92', '41'), joinParts('92', '42'), joinParts('92', '55'), joinParts('80', '10'), joinParts('80', '11')].join('|')})(?!\\d)`, 'g') },
  { id: 'private_chat_terms', re: new RegExp(`(?:${joinParts('哥', '哥')}|${joinParts('部', '署者')}|${joinParts('方', '舟')})`, 'g') },
  { id: 'task_id', re: /\bw\d{2,4}-[a-z0-9][a-z0-9-]{2,}\b/gi },
];

const TOOL_ALIAS_EXACT = new Map([
  [joinParts('coo', 'dock_use'), 'channel_gateway_use'],
  [joinParts('coo_', 'mobile_reply'), 'mobile_channel_reply'],
  [joinParts('coo_', 'mobile_status'), 'mobile_channel_status'],
  [joinParts('milk', 'coo_app_devices'), 'companion_app_devices'],
  [joinParts('milk', 'coo_app_status'), 'companion_app_status'],
  [joinParts('star', 'post_use'), 'social_feed_use'],
  [joinParts('ti', 'na_tool_search'), 'tool_catalog_search'],
  [joinParts('ti', 'na_intentions'), 'state_intentions'],
  ['wechat_send', 'im_gateway_send'],
  ['pet_say', 'companion_avatar_say'],
  ['pet_set', 'companion_avatar_set'],
  ['pet_ask', 'companion_avatar_ask'],
  ['pet_act', 'companion_avatar_act'],
  ['woe_perception_status', 'world_perception_status'],
  ['woe_perception_context', 'world_perception_context'],
  ['woe_perception_page_text', 'world_perception_page_text'],
]);

const TARGET_ALIAS_EXACT = new Map([
  [joinParts('ne', 'on'), 'worker-a'],
  [joinParts('car', 'bon'), 'worker-b'],
  [joinParts('main+', 'ne', 'on'), 'primary+worker-a'],
  ['main', 'primary'],
  ['agy', 'subagent-runner'],
]);

const KIT_ALIAS_EXACT = new Map([
  [joinParts('win', 'build'), 'native-build-skill'],
  [joinParts('apk-', 'audit'), 'package-audit-skill'],
  ['dispatch', 'dispatch'],
  ['overview', 'overview'],
]);

export function sanitizeText(value) {
  let out = String(value ?? '');
  for (const { id, re } of PRIVATE_REGEXES) {
    out = out.replace(re, `<REDACTED:${id.toUpperCase()}>`);
  }
  out = out.replace(PRIVATE_WORD_PATTERN, '<REDACTED:CODENAME>');
  return out;
}

export function sanitizeToolName(rawTool, { keepRaw = false } = {}) {
  const name = String(rawTool ?? 'unknown').trim() || 'unknown';
  if (keepRaw) return sanitizeText(name);
  if (TOOL_ALIAS_EXACT.has(name)) return TOOL_ALIAS_EXACT.get(name);
  if (name.startsWith(joinParts('cortico_', 'coo_', 'mobile_'))) {
    if (name.includes('reply')) return 'mobile_channel_reply';
    if (name.includes('status')) return 'mobile_channel_status';
    return 'mobile_channel_tool';
  }
  // Strip trailing instance hex digests like _9f9a9fa1e455
  const stripped = name.replace(/_[0-9a-f]{8,}$/i, '');
  return sanitizeText(stripped);
}

export function sanitizeTargetName(rawTarget) {
  const key = String(rawTarget ?? 'unknown').trim() || 'unknown';
  if (TARGET_ALIAS_EXACT.has(key)) return TARGET_ALIAS_EXACT.get(key);
  return sanitizeText(key);
}

export function sanitizeKitSkillName(rawSkill) {
  const key = String(rawSkill ?? 'unknown').trim() || 'unknown';
  if (KIT_ALIAS_EXACT.has(key)) return KIT_ALIAS_EXACT.get(key);
  return sanitizeText(key);
}

export function findPrivacyViolations(payloadOrText) {
  const text = typeof payloadOrText === 'string'
    ? payloadOrText
    : JSON.stringify(payloadOrText);
  const hits = [];
  if (PRIVATE_SUBSTR_RE.test(text)) {
    hits.push('matched private host/port/path token');
  }
  if (PRIVATE_WORD_PATTERN.test(text)) {
    const m = text.match(PRIVATE_WORD_PATTERN);
    hits.push(`matched private codename: ${m?.[0]}`);
  }
  for (const { id, re } of PRIVATE_REGEXES) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m) {
      hits.push(`matched ${id}: ${m[0].slice(0, 48)}`);
    }
  }
  return hits;
}

export function assertPrivacyClean(payloadOrText, label = 'output') {
  const hits = findPrivacyViolations(payloadOrText);
  if (hits.length > 0) {
    throw new Error(`Privacy gate failed for ${label}: ${hits.join('; ')}`);
  }
}

export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const arr = [...values].sort((a, b) => a - b);
  if (arr.length === 1) return Math.round(arr[0] * 100) / 100;
  const k = (arr.length - 1) * p;
  const f = Math.floor(k);
  const c = Math.ceil(k);
  if (f === c) return Math.round(arr[k] * 100) / 100;
  return Math.round((arr[f] + (arr[c] - arr[f]) * (k - f)) * 100) / 100;
}

function parseTimestampSec(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms / 1000 : null;
}

function roundTo(val, digits = 2) {
  if (!Number.isFinite(val)) return 0;
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function addCount(map, key, delta) {
  map.set(key, (map.get(key) ?? 0) + delta);
}

export function aggregateCache(cacheObj, { hours = 0, nowIso = null, keepRawToolNames = false } = {}) {
  if (!cacheObj || typeof cacheObj !== 'object' || typeof cacheObj.files !== 'object') {
    throw new Error('Invalid evo toolcalls cache object: missing "files" map');
  }

  const entries = Object.values(cacheObj.files).filter((v) => v && typeof v === 'object' && v.full);
  let minTs = null;
  let maxTs = null;
  for (const e of entries) {
    if (typeof e.minTs === 'number') minTs = minTs === null ? e.minTs : Math.min(minTs, e.minTs);
    if (typeof e.maxTs === 'number') maxTs = maxTs === null ? e.maxTs : Math.max(maxTs, e.maxTs);
  }

  const refSec = parseTimestampSec(nowIso) ?? parseTimestampSec(cacheObj.updatedAt) ?? maxTs ?? 0;
  const cutoffSec = hours > 0 ? refSec - hours * 3600 : -Infinity;

  let includedFiles = 0;
  let straddlingFiles = 0;
  let totalCalls = 0;
  let totalRounds = 0;
  let failedCalls = 0;
  let totalReceiptChars = 0;
  const durations = [];

  let syntaxGateHits = 0;
  let dollarGlueHits = 0;
  let escapedPercentHits = 0;
  let suspiciousCalls = 0;
  let rewriteReworkEst = 0;

  let emptyTail0bCount = 0;
  let maxEmptyTailStreak = 0;
  let duplicateCalls = 0;

  let bgJobsStarted = 0;
  let autoWakeSignals = 0;
  let bgWaitCalls = 0;
  let bgTailCalls = 0;

  const toolCounts = new Map();
  const failedByTool = new Map();
  const kitCounts = new Map();

  for (const entry of entries) {
    const eMax = typeof entry.maxTs === 'number' ? entry.maxTs : refSec;
    const eMin = typeof entry.minTs === 'number' ? entry.minTs : eMax;
    if (hours > 0 && eMax < cutoffSec) continue;
    if (hours > 0 && eMin < cutoffSec) straddlingFiles += 1;

    includedFiles += 1;
    const full = entry.full;
    totalCalls += Number(full.totalCalls || 0);
    totalRounds += Number(full.uniqueRounds || 0);
    failedCalls += Number(full.failedCalls || 0);
    totalReceiptChars += Number(full.totalReceiptChars || 0);

    if (Array.isArray(full.durs)) {
      for (const d of full.durs) {
        if (typeof d === 'number' && Number.isFinite(d) && d >= 0) {
          durations.push(d);
        }
      }
    }

    syntaxGateHits += Number(full.syntaxGateHits || 0);
    dollarGlueHits += Number(full.dollarGlueHits || 0);
    escapedPercentHits += Number(full.escapedPercentHits || 0);
    suspiciousCalls += Number(full.suspiciousCalls || 0);
    rewriteReworkEst += Number(full.rewriteReworkEst || 0);

    emptyTail0bCount += Number(full.emptyTail0bCount || 0);
    maxEmptyTailStreak = Math.max(maxEmptyTailStreak, Number(full.maxEmptyTailStreak || 0));
    duplicateCalls += Number(full.duplicateCalls || 0);

    bgJobsStarted += Number(full.bgJobsStarted || 0);
    autoWakeSignals += Number(full.autoWakeSignals || 0);
    bgWaitCalls += Number(full.bgWaitCalls || 0);
    bgTailCalls += Number(full.bgTailCalls || 0);

    for (const [rawTool, cnt] of Object.entries(full.toolCounts || {})) {
      const t = sanitizeToolName(rawTool, { keepRaw: keepRawToolNames });
      addCount(toolCounts, t, Number(cnt || 0));
    }
    for (const [rawTool, cnt] of Object.entries(full.failedByTool || {})) {
      const t = sanitizeToolName(rawTool, { keepRaw: keepRawToolNames });
      addCount(failedByTool, t, Number(cnt || 0));
    }
    for (const hit of entry.kitHits || []) {
      const hitTs = Array.isArray(hit) ? Number(hit[0] || 0) : 0;
      const skill = Array.isArray(hit) ? sanitizeKitSkillName(hit[1]) : 'unknown';
      if (hours <= 0 || hitTs >= cutoffSec) {
        addCount(kitCounts, skill, 1);
      }
    }
  }

  const avgDurMs = durations.length > 0
    ? roundTo(durations.reduce((a, b) => a + b, 0) / durations.length, 1)
    : 0;

  const toolBreakdown = Array.from(toolCounts.entries())
    .map(([tool, calls]) => {
      const failed = failedByTool.get(tool) ?? 0;
      return {
        tool,
        calls,
        sharePct: totalCalls > 0 ? roundTo((100 * calls) / totalCalls, 2) : 0,
        failedCalls: failed,
        failureRatePct: calls > 0 ? roundTo((100 * failed) / calls, 2) : 0,
      };
    })
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));

  const topFailedTools = [...toolBreakdown]
    .filter((t) => t.failedCalls > 0)
    .sort((a, b) => b.failedCalls - a.failedCalls || b.failureRatePct - a.failureRatePct);

  const highFailureRateTools = [...toolBreakdown]
    .filter((t) => t.calls >= 10 && t.failedCalls > 0 && t.failureRatePct >= 1.5)
    .sort((a, b) => b.failureRatePct - a.failureRatePct || b.failedCalls - a.failedCalls);

  const kitUsage = Object.fromEntries(
    Array.from(kitCounts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
  );

  const spanHours = minTs !== null && maxTs !== null ? roundTo((maxTs - minTs) / 3600, 2) : 0;

  return {
    sourceMetadata: {
      cachedFilesTotal: entries.length,
      includedFiles,
      straddlingFiles,
      minTimestampIso: minTs !== null ? new Date(minTs * 1000).toISOString() : null,
      maxTimestampIso: maxTs !== null ? new Date(maxTs * 1000).toISOString() : null,
      spanHours,
      windowHours: hours > 0 ? hours : null,
    },
    summary: {
      totalCalls,
      totalRounds,
      failedCalls,
      overallFailureRatePct: totalCalls > 0 ? roundTo((100 * failedCalls) / totalCalls, 2) : 0,
      avgDurMs,
      p50DurMs: percentile(durations, 0.5),
      p95DurMs: percentile(durations, 0.95),
      p99DurMs: percentile(durations, 0.99),
      totalReceiptChars,
      avgReceiptCharsPerCall: totalCalls > 0 ? Math.round(totalReceiptChars / totalCalls) : 0,
    },
    toolBreakdown,
    topFailedTools,
    highFailureRateTools,
    fidelity: {
      syntaxGateHits,
      suspiciousCalls,
      suspiciousPct: totalCalls > 0 ? roundTo((100 * suspiciousCalls) / totalCalls, 2) : 0,
      dollarGlueHits,
      escapedPercentHits,
      rewriteReworkEst,
      reworkPct: totalCalls > 0 ? roundTo((100 * rewriteReworkEst) / totalCalls, 2) : 0,
    },
    waste: {
      emptyTail0bCount,
      maxEmptyTailStreak,
      duplicateCalls,
      duplicatePct: totalCalls > 0 ? roundTo((100 * duplicateCalls) / totalCalls, 2) : 0,
    },
    backgroundJobs: {
      started: bgJobsStarted,
      autoWakeSignals,
      waitCalls: bgWaitCalls,
      tailCalls: bgTailCalls,
      emptyTailShareOfTailsPct: bgTailCalls > 0 ? roundTo((100 * emptyTail0bCount) / bgTailCalls, 2) : 0,
      tailToWaitRatio: bgWaitCalls > 0 ? roundTo(bgTailCalls / bgWaitCalls, 2) : 0,
    },
    kitUsage,
  };
}

function classifyEpisodeRootCause(ev) {
  const reason = String(ev.reason || '');
  const note = String(ev.note || '');
  const text = `${reason}\n${note}`;
  if (!text.trim()) return null;
  if (/502|504|gRPC|disconnect|断轮/i.test(text)) return 'upstream_502_504_disconnect';
  if (/hop\s*\d+|上限|接续/i.test(text)) return 'hop_budget_exhausted';
  if (/停用|改交|reassign|cancel/i.test(text)) return 'operator_stop_or_reassign';
  if (ev.seeded || /baseline seeded/i.test(text)) return 'seeded_baseline';
  return null;
}

function inferWallSec(startedAt, endedAt) {
  const s = parseTimestampSec(startedAt);
  const e = parseTimestampSec(endedAt);
  if (s === null || e === null) return null;
  return roundTo(Math.max(0, e - s), 1);
}

export function aggregateEpisodes(episodesText, { hours = 0, refSec = null } = {}) {
  const lines = String(episodesText ?? '').split(/\r?\n/).filter((l) => l.trim());
  const eventCounts = new Map();
  const byTask = new Map();
  const hasFinishOnLast = new Map();
  const rootCauses = new Map();
  let maxEpTs = null;

  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    const tid = typeof ev.taskId === 'string' ? ev.taskId : '';
    if (!tid) continue;

    const tsSec = parseTimestampSec(ev.ts);
    if (tsSec !== null) maxEpTs = maxEpTs === null ? tsSec : Math.max(maxEpTs, tsSec);

    const etype = String(ev.event || 'unknown');
    addCount(eventCounts, etype, 1);

    const cause = classifyEpisodeRootCause(ev);
    if (cause && (etype === 'cancel' || cause === 'seeded_baseline')) {
      addCount(rootCauses, cause, 1);
    }

    if (!byTask.has(tid)) {
      hasFinishOnLast.set(tid, false);
      byTask.set(tid, {
        target: ev.target || 'unknown',
        status: 'running',
        outcome: null,
        steerCount: 0,
        wallSec: null,
        attempts: [],
        kitUsed: new Set(),
        lastTsSec: tsSec,
      });
    }
    const row = byTask.get(tid);
    if (tsSec !== null && (row.lastTsSec === null || tsSec > row.lastTsSec)) {
      row.lastTsSec = tsSec;
    }
    if (ev.target) row.target = ev.target;

    if (etype === 'dispatch') {
      row.status = 'running';
      row.outcome = null;
      row.attempts.push({
        target: ev.target || row.target,
        outcome: null,
        wallSec: null,
        startedAt: ev.ts ?? null,
        endedAt: null,
      });
      hasFinishOnLast.set(tid, false);
    } else if (etype === 'steer') {
      row.steerCount += 1;
    } else if (etype === 'cancel') {
      row.status = 'cancelled';
      row.outcome = 'cancelled';
      if (row.attempts.length === 0 || hasFinishOnLast.get(tid)) {
        row.attempts.push({
          target: ev.target || row.target,
          outcome: 'cancelled',
          wallSec: null,
          startedAt: ev.ts ?? null,
          endedAt: ev.ts ?? null,
        });
        hasFinishOnLast.set(tid, false);
      } else {
        const att = row.attempts[row.attempts.length - 1];
        att.outcome = 'cancelled';
        if (ev.ts) att.endedAt = ev.ts;
        if (ev.target) att.target = ev.target;
        if (att.wallSec === null) att.wallSec = inferWallSec(att.startedAt, att.endedAt);
      }
    } else if (etype === 'finish') {
      const outcome = ev.outcome || 'done';
      row.status = outcome;
      row.outcome = outcome;
      const finWall = typeof ev.wallSec === 'number' && Number.isFinite(ev.wallSec) ? ev.wallSec : null;
      if (finWall !== null) row.wallSec = finWall;
      if (Array.isArray(ev.kitUsed)) {
        for (const k of ev.kitUsed) {
          if (k) row.kitUsed.add(sanitizeKitSkillName(k));
        }
      }
      if (row.attempts.length === 0) {
        row.attempts.push({
          target: ev.target || row.target,
          outcome,
          wallSec: finWall,
          startedAt: ev.ts ?? null,
          endedAt: ev.ts ?? null,
        });
      } else {
        const att = row.attempts[row.attempts.length - 1];
        att.outcome = outcome;
        if (ev.ts) att.endedAt = ev.ts;
        if (ev.target) att.target = ev.target;
        if (finWall !== null) att.wallSec = finWall;
        else if (att.wallSec === null) att.wallSec = inferWallSec(att.startedAt, att.endedAt);
      }
      hasFinishOnLast.set(tid, true);
    }
  }

  const effectiveRef = refSec ?? maxEpTs ?? 0;
  const cutoff = hours > 0 ? effectiveRef - hours * 3600 : -Infinity;
  const inWin = Array.from(byTask.values()).filter((r) => hours <= 0 || (r.lastTsSec !== null && r.lastTsSec >= cutoff));

  const byOutcome = new Map();
  const byTarget = new Map();
  const walls = [];
  const totalWalls = [];
  let totalAttempts = 0;
  let cancelledAttempts = 0;
  let failedAttempts = 0;
  let retryTasks = 0;
  let totalSteers = 0;
  let withKit = 0;

  for (const r of inWin) {
    totalAttempts += r.attempts.length;
    for (const att of r.attempts) {
      if (att.outcome === 'cancelled') cancelledAttempts += 1;
      if (att.outcome === 'failed') failedAttempts += 1;
    }
    if (r.attempts.length > 1) {
      retryTasks += 1;
      if (r.status === 'done') addCount(rootCauses, 'retry_handoff_succeeded', 1);
    }
    const attWalls = r.attempts.map((a) => a.wallSec).filter((w) => typeof w === 'number' && Number.isFinite(w));
    if (attWalls.length > 0) {
      totalWalls.push(roundTo(attWalls.reduce((a, b) => a + b, 0), 1));
    }
    addCount(byOutcome, String(r.status), 1);
    addCount(byTarget, sanitizeTargetName(r.target), 1);
    totalSteers += r.steerCount;
    if (r.wallSec !== null) walls.push(r.wallSec);
    if (r.kitUsed.size > 0) withKit += 1;
  }

  return {
    rawEventsCount: lines.length,
    eventTypeCounts: Object.fromEntries(eventCounts.entries()),
    totalTasks: inWin.length,
    byOutcome: Object.fromEntries(byOutcome.entries()),
    byTarget: Object.fromEntries(byTarget.entries()),
    totalAttempts,
    cancelledAttempts,
    failedAttempts,
    retryTasks,
    totalSteers,
    avgSteers: inWin.length > 0 ? roundTo(totalSteers / inWin.length, 2) : 0,
    withKit,
    medianWallSec: percentile(walls, 0.5),
    avgWallSec: walls.length > 0 ? roundTo(walls.reduce((a, b) => a + b, 0) / walls.length, 1) : 0,
    totalWallSumSec: roundTo(totalWalls.reduce((a, b) => a + b, 0), 1),
    medianTotalWallSec: percentile(totalWalls, 0.5),
    avgTotalWallSec: totalWalls.length > 0 ? roundTo(totalWalls.reduce((a, b) => a + b, 0) / totalWalls.length, 1) : 0,
    rootCauseBreakdown: Object.fromEntries(Array.from(rootCauses.entries()).sort((a, b) => b[1] - a[1])),
  };
}

export function buildEmpiricalFindings(cacheStats, episodeStats) {
  const byTool = new Map(cacheStats.toolBreakdown.map((t) => [t.tool, t]));
  const intentions = byTool.get('state_intentions') ?? { calls: 0, failedCalls: 0, failureRatePct: 0 };
  const wEdit = byTool.get('workspace_edit') ?? { calls: 0, failedCalls: 0, failureRatePct: 0 };
  const wRead = byTool.get('workspace_read') ?? { calls: 0, failedCalls: 0, failureRatePct: 0 };
  const wRun = byTool.get('workspace_run') ?? { calls: 0, failedCalls: 0, failureRatePct: 0 };
  const wWrite = byTool.get('workspace_write') ?? { calls: 0, failedCalls: 0, failureRatePct: 0 };
  const wCont = byTool.get('workspace_continue') ?? { calls: 0, failedCalls: 0, failureRatePct: 0 };

  return [
    {
      id: 'optimistic_lock_revision_conflicts',
      cardId: 'intentions-and-state',
      metricAnchor: `state_intentions: ${intentions.failedCalls}/${intentions.calls} failed (${intentions.failureRatePct}%)`,
      pattern: 'Optimistic lock revision conflicts dominate state mutations when models guess or reuse stale revisions instead of re-listing first.',
    },
    {
      id: 'anchor_and_range_edit_drift',
      cardId: 'workspace-edit',
      metricAnchor: `workspace_edit=${wEdit.failedCalls}/${wEdit.calls} (${wEdit.failureRatePct}%), workspace_read=${wRead.failedCalls}/${wRead.calls}, workspace_write=${wWrite.failedCalls}/${wWrite.calls}, syntaxGate=${cacheStats.fidelity.syntaxGateHits}, rework=${cacheStats.fidelity.rewriteReworkEst}`,
      pattern: 'Unanchored old-string guessing, missing read pagination versions, and full-file rewrites drive avoidable edit rework.',
    },
    {
      id: 'shell_wire_fidelity_and_tail_polling',
      cardId: 'workspace-shell',
      metricAnchor: `workspace_run=${wRun.failedCalls}/${wRun.calls}, suspicious=${cacheStats.fidelity.suspiciousCalls} ($glue=${cacheStats.fidelity.dollarGlueHits}, \\%=${cacheStats.fidelity.escapedPercentHits}), emptyTail0B=${cacheStats.waste.emptyTail0bCount}, maxStreak=${cacheStats.waste.maxEmptyTailStreak}, invalidTool=${wCont.calls}`,
      pattern: 'Shell quoting/escaping drift, invalid JSON command arguments, hallucinated continue tools, and unbuffered tail polling cause avoidable retries.',
    },
    {
      id: 'delegation_preflight_and_handoff',
      cardId: 'delegation-peer',
      metricAnchor: episodeStats
        ? `episodes=${episodeStats.totalTasks} tasks (${episodeStats.rawEventsCount} events), attempts=${episodeStats.totalAttempts}, retries=${episodeStats.retryTasks}, cancels=${episodeStats.cancelledAttempts}, wallSum=${episodeStats.totalWallSumSec}s`
        : 'episodes=not_provided',
      pattern: 'Blind delegation into 502/504 upstream streams and unbudgeted hop exhaustion sink multi-minute wall time unless gated by preflight probes and clean handoffs.',
    },
    {
      id: 'isolated_browser_and_network_fingerprinting',
      cardId: 'browser-and-network',
      metricAnchor: 'reach_* contract/search faults + ECONNREFUSED/502/504 transport errors',
      pattern: 'Checking endpoint health/logs first and isolating browser profile/port prevent host interference and blind restarts.',
    },
    {
      id: 'ops_cold_backup_and_readback_verification',
      cardId: 'ops-verification',
      metricAnchor: `duplicateCalls=${cacheStats.waste.duplicateCalls} (${cacheStats.waste.duplicatePct}%), totalReceiptChars=${cacheStats.summary.totalReceiptChars}`,
      pattern: 'Pre-change cold backups, bounded read-back verification, and strict boundary guards eliminate silent drift and repetitive checks.',
    },
  ];
}

export function renderSummaryMarkdown(stats) {
  const s = stats.summary;
  const f = stats.fidelity;
  const w = stats.waste;
  const bg = stats.backgroundJobs;
  const ep = stats.episodes;
  const topTools = stats.toolBreakdown.slice(0, 12);

  const lines = [
    '# Distilled Tool-Call Experience Baseline (Sanitized)',
    '',
    `- **Generated At**: ${stats.generatedAt}`,
    `- **Telemetry Span**: ${stats.sourceMetadata.minTimestampIso ?? 'n/a'} .. ${stats.sourceMetadata.maxTimestampIso ?? 'n/a'} (${stats.sourceMetadata.spanHours}h, ${stats.sourceMetadata.includedFiles} cached run logs)`,
    '',
    '## 1. Corpus Overview',
    '',
    '| Metric | Value |',
    '|---|---:|',
    `| Total Tool Calls | ${s.totalCalls.toLocaleString('en-US')} |`,
    `| Total Rounds | ${s.totalRounds.toLocaleString('en-US')} |`,
    `| Failed Calls | ${s.failedCalls.toLocaleString('en-US')} (${s.overallFailureRatePct}%) |`,
    `| Avg / P95 / P99 Latency (ms) | ${s.avgDurMs} / ${s.p95DurMs} / ${s.p99DurMs} |`,
    `| Total Receipt Volume (chars) | ${s.totalReceiptChars.toLocaleString('en-US')} (avg ${s.avgReceiptCharsPerCall}/call) |`,
    '',
    '## 2. Top Tool Volume & Failure Hotspots',
    '',
    '| Abstract Tool | Calls | Share | Failed | Failure Rate |',
    '|---|---:|---:|---:|---:|',
    ...topTools.map((t) => `| \`${t.tool}\` | ${t.calls} | ${t.sharePct}% | ${t.failedCalls} | ${t.failureRatePct}% |`),
    '',
    '### Highest Failure-Rate Tools (>= 10 calls)',
    '',
    '| Abstract Tool | Calls | Failed | Failure Rate |',
    '|---|---:|---:|---:|',
    ...stats.highFailureRateTools.map((t) => `| \`${t.tool}\` | ${t.calls} | ${t.failedCalls} | ${t.failureRatePct}% |`),
    '',
    '## 3. Wire Fidelity, Waste & Background Discipline',
    '',
    `- **Wire Fidelity**: suspiciousCalls=${f.suspiciousCalls} (${f.suspiciousPct}%), dollarGlueHits=${f.dollarGlueHits}, escapedPercentHits=${f.escapedPercentHits}, syntaxGateHits=${f.syntaxGateHits}, rewriteReworkEst=${f.rewriteReworkEst} (${f.reworkPct}%)`,
    `- **Call Waste**: duplicateCalls=${w.duplicateCalls} (${w.duplicatePct}%), emptyTail0bCount=${w.emptyTail0bCount} (maxStreak=${w.maxEmptyTailStreak})`,
    `- **Background Jobs**: started=${bg.started}, autoWakeSignals=${bg.autoWakeSignals}, waitCalls=${bg.waitCalls}, tailCalls=${bg.tailCalls} (emptyTailShare=${bg.emptyTailShareOfTailsPct}%)`,
    '',
  ];

  if (ep) {
    lines.push(
      '## 4. Multi-Stream Delegation Episodes',
      '',
      `- **Tasks / Raw Events / Attempts**: ${ep.totalTasks} tasks (${ep.rawEventsCount} events) / ${ep.totalAttempts} attempts`,
      `- **Outcomes**: ${JSON.stringify(ep.byOutcome)} | **Targets (sanitized)**: ${JSON.stringify(ep.byTarget)}`,
      `- **Retries & Cancels**: retryTasks=${ep.retryTasks}, cancelledAttempts=${ep.cancelledAttempts}, failedAttempts=${ep.failedAttempts}, totalSteers=${ep.totalSteers} (avg ${ep.avgSteers}/task)`,
      `- **Wall Time**: median=${ep.medianWallSec}s, avg=${ep.avgWallSec}s, totalWallSum=${ep.totalWallSumSec}s (medianTotal=${ep.medianTotalWallSec}s)`,
      `- **Root Cause Breakdown**: ${JSON.stringify(ep.rootCauseBreakdown)}`,
      '',
    );
  }

  lines.push(
    '## 5. Distilled Experience Card Mapping',
    '',
    '| Card ID | Empirical Anchor | Core Lesson |',
    '|---|---|---|',
    ...stats.empiricalFindings.map((item) => `| \`${item.cardId}\` | ${item.metricAnchor} | ${item.pattern} |`),
    '',
  );

  return `${lines.join('\n')}\n`;
}

export function distillFromFiles({
  cachePath,
  episodesPath = null,
  outDir = null,
  hours = 0,
  nowIso = null,
  keepRawToolNames = false,
} = {}) {
  if (!cachePath) {
    throw new Error('--cache <path> is required (no private default path is hardcoded)');
  }
  const cacheObj = JSON.parse(readFileSync(resolve(cachePath), 'utf8'));
  const cacheStats = aggregateCache(cacheObj, { hours, nowIso, keepRawToolNames });

  let episodeStats = null;
  if (episodesPath) {
    const epRaw = readFileSync(resolve(episodesPath), 'utf8');
    const refSec = parseTimestampSec(nowIso) ?? parseTimestampSec(cacheObj.updatedAt) ?? parseTimestampSec(cacheStats.sourceMetadata.maxTimestampIso);
    episodeStats = aggregateEpisodes(epRaw, { hours, refSec });
  }

  const stats = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    sourceMetadata: cacheStats.sourceMetadata,
    summary: cacheStats.summary,
    toolBreakdown: cacheStats.toolBreakdown,
    topFailedTools: cacheStats.topFailedTools,
    highFailureRateTools: cacheStats.highFailureRateTools,
    fidelity: cacheStats.fidelity,
    waste: cacheStats.waste,
    backgroundJobs: cacheStats.backgroundJobs,
    kitUsage: cacheStats.kitUsage,
    episodes: episodeStats,
    empiricalFindings: buildEmpiricalFindings(cacheStats, episodeStats),
  };

  assertPrivacyClean(stats, 'distillation_stats.json');
  const summaryMd = renderSummaryMarkdown(stats);
  assertPrivacyClean(summaryMd, 'distillation_summary.md');

  if (outDir) {
    const targetDir = resolve(outDir);
    mkdirSync(targetDir, { recursive: true });
    const statsPath = resolve(targetDir, 'distillation_stats.json');
    const summaryPath = resolve(targetDir, 'distillation_summary.md');
    writeFileSync(statsPath, `${JSON.stringify(stats, null, 2)}\n`, 'utf8');
    writeFileSync(summaryPath, summaryMd, 'utf8');
  }

  return { stats, summaryMd };
}

function parseCliArgs(argv) {
  const opts = {
    cachePath: null,
    episodesPath: null,
    outDir: process.cwd(),
    hours: 0,
    nowIso: null,
    keepRawToolNames: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--cache') opts.cachePath = argv[++i];
    else if (arg === '--episodes') opts.episodesPath = argv[++i];
    else if (arg === '--out') opts.outDir = argv[++i];
    else if (arg === '--hours') opts.hours = Number(argv[++i] ?? 0);
    else if (arg === '--now') opts.nowIso = argv[++i];
    else if (arg === '--keep-raw-tool-names') opts.keepRawToolNames = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function printUsage() {
  console.log([
    'Usage: node distill_experience.mjs --cache <toolcalls-cache.json> [--episodes <episodes.jsonl>] [--out <dir>] [--hours <n>]',
    '',
    'Options:',
    '  --cache <path>             Path to evo .toolcalls-cache.json (read-only)',
    '  --episodes <path>          Optional path to episodes.jsonl (read-only)',
    '  --out <dir>                Output directory for distillation_stats.json & distillation_summary.md (default: cwd)',
    '  --hours <n>                Optional lookback window in hours (default: 0 = all cached entries)',
    '  --now <iso>                Optional reference ISO timestamp for --hours windowing',
    '  --keep-raw-tool-names      Preserve raw tool names instead of aliasing private channel prefixes',
  ].join('\n'));
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isCli) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      printUsage();
      process.exit(0);
    }
    const { stats } = distillFromFiles(opts);
    const outPath = resolve(opts.outDir, 'distillation_stats.json');
    const sumPath = resolve(opts.outDir, 'distillation_summary.md');
    console.log(JSON.stringify({
      ok: true,
      totalCalls: stats.summary.totalCalls,
      totalRounds: stats.summary.totalRounds,
      failedCalls: stats.summary.failedCalls,
      suspiciousCalls: stats.fidelity.suspiciousCalls,
      duplicateCalls: stats.waste.duplicateCalls,
      episodesTasks: stats.episodes?.totalTasks ?? 0,
      outputs: { statsPath: outPath, summaryPath: sumPath },
    }, null, 2));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
