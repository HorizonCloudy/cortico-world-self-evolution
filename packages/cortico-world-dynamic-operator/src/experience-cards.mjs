import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { DynamicWorldError, ERR } from './errors.mjs';

const CARD_EXTENSIONS = new Set(['.json', '.md', '.markdown']);

export function estimateTokens(text) {
  const input = String(text ?? '');
  let cjk = 0;
  let other = 0;
  for (const ch of input) {
    const code = ch.codePointAt(0);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x30ff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 0.6 + other * 0.3);
}

export function renderPromptTemplate(template, vars = {}) {
  if (!template) return '';
  return String(template)
    .replace(/\{\{\s*([\w.]+)\s*(?:\|([^}]*))?\}\}/g, (whole, name, fallback) => {
      if (!Object.prototype.hasOwnProperty.call(vars, name)) return whole;
      const val = vars[name] ?? '';
      if (val !== '') return String(val);
      return fallback === undefined ? '' : fallback.trim();
    })
    .trim();
}

export function truncateText(text, maxChars, suffix = '…[truncated]') {
  const raw = String(text ?? '');
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : raw.length;
  if (raw.length <= limit) return raw;
  if (limit === 0) return '';
  if (limit <= suffix.length) return raw.slice(0, limit);
  return `${raw.slice(0, limit - suffix.length)}${suffix}`;
}

function asStringArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.map((v) => String(v ?? '').trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split('\n')
      .map((line) => line.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').trim())
      .filter(Boolean);
  }
  return [];
}

function normalizeErrorHints(rawHints) {
  if (!rawHints || typeof rawHints !== 'object' || Array.isArray(rawHints)) return {};
  const out = {};
  for (const [k, v] of Object.entries(rawHints)) {
    const key = String(k).trim();
    const val = String(v ?? '').trim();
    if (key && val) out[key] = val;
  }
  return out;
}

export function normalizeExperienceCard(raw, fallbackWorldId = '') {
  if (!raw) return null;
  if (typeof raw === 'string') {
    return parseExperienceCardMarkdown(raw, fallbackWorldId);
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DynamicWorldError(ERR.CARD_LOAD_FAILED, 'Experience Card must be an object or Markdown string');
  }
  const worldId = String(raw.worldId ?? raw.world_id ?? raw.id ?? fallbackWorldId ?? '').trim();
  const title = String(raw.title ?? '').trim();
  const whenToUse = String(raw.whenToUse ?? raw.when_to_use ?? '').trim();
  const antiPatterns = asStringArray(raw.antiPatterns ?? raw.anti_patterns);
  const preFlightChecks = asStringArray(raw.preFlightChecks ?? raw.pre_flight_checks);
  const goldenRecipe = String(raw.goldenRecipe ?? raw.golden_recipe ?? '').trim();
  const exitRule = String(raw.exitRule ?? raw.exit_rule ?? '').trim();
  const errorHints = normalizeErrorHints(raw.errorHints ?? raw.error_hints);
  const oneShot = raw.oneShot && typeof raw.oneShot === 'object' && typeof raw.oneShot.tool === 'string'
    ? { tool: raw.oneShot.tool, args: raw.oneShot.args ?? {} }
    : (raw.one_shot && typeof raw.one_shot === 'object' && typeof raw.one_shot.tool === 'string'
      ? { tool: raw.one_shot.tool, args: raw.one_shot.args ?? {} }
      : null);

  return {
    ...(worldId ? { worldId } : {}),
    ...(title ? { title } : {}),
    whenToUse,
    antiPatterns,
    preFlightChecks,
    goldenRecipe,
    oneShot,
    exitRule,
    errorHints,
  };
}

function stripFrontmatter(markdown) {
  const trimmed = String(markdown ?? '').replace(/^\uFEFF/, '');
  const match = trimmed.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: trimmed };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/);
    if (!kv) continue;
    meta[kv[1]] = kv[2].replace(/^['"]|['"]$/g, '');
  }
  return { meta, body: match[2] };
}

function classifyHeading(headingText) {
  const h = headingText.toLowerCase().trim();
  if (/when\s*to\s*use|when_to_use|适用时机|何时使用/.test(h)) return 'whenToUse';
  if (/anti[-\s]?patterns?|anti_patterns|防坑|禁忌|负面清单|不要做/.test(h)) return 'antiPatterns';
  if (/pre[-\s]?flight|pre_flight|前置检查|前置核验/.test(h)) return 'preFlightChecks';
  if (/golden\s*recipe|golden_recipe|1[-\s]?shot|最小成功配方|配方|示例/.test(h)) return 'goldenRecipe';
  if (/exit\s*rule|exit_rule|收尾|卸载纪律|退出/.test(h)) return 'exitRule';
  if (/error\s*hints?|error_hints|错误速查|错误恢复/.test(h)) return 'errorHints';
  return null;
}

function extractBullets(lines) {
  return lines
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('```'))
    .map((l) => l.replace(/^(?:[-*]|\d+\.)\s+/, '').trim())
    .filter(Boolean);
}

function extractParagraph(lines) {
  const cleaned = lines
    .map((l) => l.trim())
    .filter((l) => l && !/^```/.test(l));
  return cleaned.map((l) => l.replace(/^(?:[-*])\s+/, '')).join(' ').trim();
}

export function parseExperienceCardMarkdown(markdownText, fallbackWorldId = '') {
  const { meta, body } = stripFrontmatter(markdownText);
  const lines = body.split(/\r?\n/);
  let title = meta.title ?? '';
  const sections = {
    whenToUse: [],
    antiPatterns: [],
    preFlightChecks: [],
    goldenRecipe: [],
    exitRule: [],
    errorHints: [],
  };
  let current = null;

  for (const line of lines) {
    const h1 = line.match(/^#\s+(.+?)\s*$/);
    if (h1 && !title) {
      title = h1[1].trim();
      continue;
    }
    const h2 = line.match(/^#{2,3}\s+(.+?)\s*$/);
    if (h2) {
      current = classifyHeading(h2[1]);
      continue;
    }
    if (current) sections[current].push(line);
  }

  const errorHints = {};
  for (const item of extractBullets(sections.errorHints)) {
    const kv = item.match(/^`?([A-Z0-9_]+)`?\s*[:：]\s*(.+)$/);
    if (kv) errorHints[kv[1]] = kv[2].trim();
  }

  return normalizeExperienceCard({
    worldId: meta.worldId ?? meta.world_id ?? meta.id ?? fallbackWorldId,
    title,
    whenToUse: meta.whenToUse ?? extractParagraph(sections.whenToUse),
    antiPatterns: extractBullets(sections.antiPatterns),
    preFlightChecks: extractBullets(sections.preFlightChecks),
    goldenRecipe: meta.goldenRecipe ?? extractParagraph(sections.goldenRecipe),
    exitRule: meta.exitRule ?? extractParagraph(sections.exitRule),
    errorHints,
  }, fallbackWorldId);
}

export function loadExperienceCardFile(filePath, fallbackWorldId = '') {
  const resolved = resolve(filePath);
  const ext = extname(resolved).toLowerCase();
  const stem = basename(resolved, ext);
  const fallbackId = fallbackWorldId || stem;
  let raw;
  try {
    raw = readFileSync(resolved, 'utf8');
  } catch (error) {
    throw new DynamicWorldError(
      ERR.CARD_LOAD_FAILED,
      `Failed to read Experience Card "${resolved}": ${error instanceof Error ? error.message : String(error)}`,
      { path: resolved },
    );
  }
  if (ext === '.json') {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new DynamicWorldError(
        ERR.CARD_LOAD_FAILED,
        `Invalid JSON in Experience Card "${resolved}": ${error instanceof Error ? error.message : String(error)}`,
        { path: resolved },
      );
    }
    return normalizeExperienceCard(parsed, fallbackId);
  }
  if (ext === '.md' || ext === '.markdown') {
    return parseExperienceCardMarkdown(raw, fallbackId);
  }
  throw new DynamicWorldError(ERR.CARD_LOAD_FAILED, `Unsupported Experience Card extension "${ext}" for "${resolved}"`);
}

export function loadExperienceCardsFromDir(dirPath) {
  const resolved = resolve(dirPath);
  let entries;
  try {
    const st = statSync(resolved);
    if (!st.isDirectory()) {
      throw new Error('Not a directory');
    }
    entries = readdirSync(resolved).sort((a, b) => a.localeCompare(b));
  } catch (error) {
    throw new DynamicWorldError(
      ERR.CARD_LOAD_FAILED,
      `Failed to scan Experience Cards directory "${resolved}": ${error instanceof Error ? error.message : String(error)}`,
      { path: resolved },
    );
  }
  const cards = new Map();
  for (const name of entries) {
    const ext = extname(name).toLowerCase();
    if (!CARD_EXTENSIONS.has(ext)) continue;
    const fullPath = join(resolved, name);
    if (name.toLowerCase() === 'index.json') {
      try {
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8'));
        if (
          parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          Array.isArray(parsed.cards) &&
          !parsed.worldId &&
          !parsed.world_id &&
          !parsed.id &&
          !parsed.antiPatterns &&
          !parsed.goldenRecipe
        ) {
          continue;
        }
      } catch {
        // Fall through to loadExperienceCardFile so malformed JSON fails cleanly
      }
    }
    const card = loadExperienceCardFile(fullPath);
    if (card?.worldId) {
      cards.set(card.worldId, card);
    }
  }
  return cards;
}

function sampleValueForSchema(propSchema, propName) {
  if (!propSchema || typeof propSchema !== 'object') return `<${propName}>`;
  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) return propSchema.enum[0];
  if (propSchema.default !== undefined) return propSchema.default;
  switch (propSchema.type) {
    case 'integer':
    case 'number':
      return typeof propSchema.minimum === 'number' ? propSchema.minimum : 1;
    case 'boolean':
      return true;
    case 'array':
      return [];
    case 'object':
      return {};
    case 'string':
    default:
      return `<${propName}>`;
  }
}

export function formatToolSignature(tool, { includeDescription = true, maxDescChars = 80 } = {}) {
  const params = tool?.parameters ?? {};
  const props = params.properties && typeof params.properties === 'object' ? params.properties : {};
  const required = new Set(Array.isArray(params.required) ? params.required : []);
  const sigParts = Object.entries(props).map(([name, schema]) => {
    const reqMark = required.has(name) ? '!' : '?';
    const typeName = Array.isArray(schema?.enum)
      ? schema.enum.slice(0, 4).join('|')
      : (schema?.type ?? 'any');
    return `${name}${reqMark}:${typeName}`;
  });
  const sig = `${tool.name}(${sigParts.join(', ')})`;
  if (!includeDescription || !tool.description) return `- ${sig}`;
  const desc = truncateText(String(tool.description).replace(/\s+/g, ' ').trim(), maxDescChars, '…');
  return `- ${sig} — ${desc}`;
}

export function synthesizeOneShotExample(worldId, tools = [], card = null) {
  if (card?.oneShot?.tool) {
    return `world_operator(${JSON.stringify({
      action: 'call',
      id: worldId,
      tool: card.oneShot.tool,
      args: card.oneShot.args ?? {},
    })})`;
  }
  if (card?.goldenRecipe) {
    return card.goldenRecipe;
  }
  const first = tools[0];
  if (!first) return `world_operator(${JSON.stringify({ action: 'status' })})`;
  const props = first.parameters?.properties ?? {};
  const required = Array.isArray(first.parameters?.required) ? first.parameters.required : [];
  const sampleArgs = {};
  const keys = required.length > 0 ? required : Object.keys(props).slice(0, 2);
  for (const key of keys) {
    sampleArgs[key] = sampleValueForSchema(props[key], key);
  }
  return `world_operator(${JSON.stringify({
    action: 'call',
    id: worldId,
    tool: first.name,
    args: sampleArgs,
  })})`;
}

export function formatExperienceCard(card, { maxAntiPatterns = 4, maxChecks = 3 } = {}) {
  if (!card) return '';
  if (typeof card === 'string') return card.trim();
  const lines = ['[Experience Card]'];
  if (card.whenToUse) lines.push(`- When: ${card.whenToUse}`);
  if (Array.isArray(card.antiPatterns) && card.antiPatterns.length > 0) {
    for (const item of card.antiPatterns.slice(0, maxAntiPatterns)) {
      lines.push(`- Do NOT: ${item}`);
    }
  }
  if (Array.isArray(card.preFlightChecks) && card.preFlightChecks.length > 0) {
    for (const item of card.preFlightChecks.slice(0, maxChecks)) {
      lines.push(`- Check: ${item}`);
    }
  }
  if (card.goldenRecipe) lines.push(`- Recipe: ${card.goldenRecipe}`);
  if (card.exitRule) lines.push(`- Exit: ${card.exitRule}`);
  return lines.join('\n');
}

/**
 * Weak-model parity 3-part mount receipt assembler:
 * 1) [World ENV_PROMPT]
 * 2) [Sub-Tools & 1-Shot Example]
 * 3) [Experience Card]
 * Guaranteed to fit within `maxChars` without dropping core actionability when possible.
 */
export function assembleMountReceipt({
  worldId,
  label = '',
  envPrompt = '',
  tools = [],
  experienceCard = null,
  maxChars = 2400,
} = {}) {
  const budget = Number.isFinite(maxChars) ? Math.max(64, Math.floor(maxChars)) : 2400;
  const normalizedCard = experienceCard ? normalizeExperienceCard(experienceCard, worldId) : null;

  const rawEnv = String(envPrompt ?? '').trim() || `${label || worldId} mounted.`;
  const oneShot = synthesizeOneShotExample(worldId, tools, normalizedCard);

  const buildToolsSection = (includeDescription, maxDescChars) => {
    const toolLines = tools.length > 0
      ? tools.map((t) => formatToolSignature(t, { includeDescription, maxDescChars }))
      : ['- (no sub-tools declared)'];
    return `[Sub-Tools & 1-Shot Example]\n${toolLines.join('\n')}\n1-shot: ${oneShot}`;
  };

  const buildCardSection = (maxAntiPatterns, maxChecks) => {
    if (normalizedCard) {
      return formatExperienceCard(normalizedCard, { maxAntiPatterns, maxChecks });
    }
    return `[Experience Card]\n- Exit: Call world_operator({ action: "unmount", id: "${worldId}" }) once done.`;
  };

  let toolsText = buildToolsSection(true, 80);
  let cardText = buildCardSection(4, 3);
  let envText = `[World ENV_PROMPT]\n${rawEnv}`;

  const joinAll = () => [envText, toolsText, cardText].filter(Boolean).join('\n\n');
  let assembled = joinAll();
  let truncated = false;

  if (assembled.length > budget) {
    truncated = true;
    // Step 1: Trim ENV_PROMPT first to protect actionable tool signatures & Experience Card
    const nonEnvLen = toolsText.length + cardText.length + 4;
    const envHeader = '[World ENV_PROMPT]\n';
    const availableForEnv = Math.max(0, budget - nonEnvLen - envHeader.length);
    if (availableForEnv >= 40) {
      envText = `${envHeader}${truncateText(rawEnv, availableForEnv)}`;
    } else {
      envText = `${envHeader}${truncateText(rawEnv, Math.max(24, Math.floor(budget * 0.25)))}`;
    }
    assembled = joinAll();
  }

  if (assembled.length > budget) {
    // Step 2: Compact tool descriptions
    toolsText = buildToolsSection(false, 0);
    assembled = joinAll();
  }

  if (assembled.length > budget) {
    // Step 3: Compact Experience Card secondary items
    cardText = buildCardSection(2, 1);
    const nonEnvLen = toolsText.length + cardText.length + 4;
    const envHeader = '[World ENV_PROMPT]\n';
    const availableForEnv = Math.max(24, budget - nonEnvLen - envHeader.length);
    envText = `${envHeader}${truncateText(rawEnv, availableForEnv)}`;
    assembled = joinAll();
  }

  if (assembled.length > budget) {
    // Step 4: Hard final clamp preserving invariant text.length <= maxChars
    assembled = truncateText(assembled, budget);
  }

  return {
    text: assembled,
    chars: assembled.length,
    tokens: estimateTokens(assembled),
    maxChars: budget,
    truncated,
    sections: {
      envPrompt: envText,
      toolSignatures: toolsText,
      experienceCard: cardText,
    },
  };
}
