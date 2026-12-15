import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import worldDef from '../src/world.mjs';

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DESCRIBE_PATH = resolve(PKG_DIR, 'describe.json');
const checkOnly = process.argv.includes('--check');

export function buildDescribeObject() {
  if (!worldDef?.describe) {
    throw new Error('Default world definition is missing "describe"');
  }
  const fakeCtx = {
    id: worldDef.id,
    cfg: worldDef.defaults(),
    timezone: 'UTC',
    botName: 'cortico-describe-check',
    botDir: PKG_DIR,
    packageDir: PKG_DIR,
    dataDir: PKG_DIR,
    repoRoot: PKG_DIR,
    secret: () => '',
    storeSecret: () => {},
    persist: () => {},
    restart: async () => {},
  };

  const instance = worldDef.create(fakeCtx);
  const liveTools = instance.tools().map(({ name, description, parameters }) => ({
    name,
    description,
    parameters,
  }));

  const declaredTools = new Map((worldDef.describe.tools ?? []).map((t) => [t.name, t]));
  for (const live of liveTools) {
    const decl = declaredTools.get(live.name);
    if (!decl) {
      throw new Error(`Live tool "${live.name}" is missing from describe.tools`);
    }
    if (decl.description !== live.description || !isDeepStrictEqual(decl.parameters, live.parameters)) {
      throw new Error(`Live tool "${live.name}" schema/description drifted from describe.tools`);
    }
  }

  const docs = (instance.webUi?.('zh')?.promptDocs ?? []).filter((d) => d.role === 'envPrompt');
  const seenKeys = new Set();
  const prompts = [];
  for (const doc of docs) {
    if (seenKeys.has(doc.key) || !existsSync(doc.path)) continue;
    seenKeys.add(doc.key);
    prompts.push({
      key: doc.key,
      title: doc.title,
      ...(doc.role ? { role: doc.role } : {}),
      content: readFileSync(doc.path, 'utf8'),
    });
  }

  const out = {
    tools: [...worldDef.describe.tools],
    events: [...(worldDef.describe.events ?? [])],
    ...(prompts.length > 0 ? { prompts } : {}),
  };
  return JSON.parse(JSON.stringify(out));
}

const generated = buildDescribeObject();

if (checkOnly) {
  if (!existsSync(DESCRIBE_PATH)) {
    console.error(`FAIL: ${DESCRIBE_PATH} does not exist. Run "npm run describe" to generate it.`);
    process.exit(1);
  }
  const onDisk = JSON.parse(readFileSync(DESCRIBE_PATH, 'utf8'));
  if (!isDeepStrictEqual(onDisk, generated)) {
    console.error(`FAIL: describe.json is out of sync with src/world.mjs / ENV_PROMPT.md. Run "npm run describe".`);
    process.exit(1);
  }
  console.log('OK: describe.json matches src/world.mjs and ENV_PROMPT.md.');
} else {
  writeFileSync(DESCRIBE_PATH, `${JSON.stringify(generated, null, 2)}\n`, 'utf8');
  console.log(`Generated ${DESCRIBE_PATH}`);
}
