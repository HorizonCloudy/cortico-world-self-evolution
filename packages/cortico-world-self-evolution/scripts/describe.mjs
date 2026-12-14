import { readFile, writeFile } from 'node:fs/promises';
import world from '../src/world.mjs';

const { promptDocs } = world.create({ cfg: world.defaults() }).webUi('zh');
const prompts = await Promise.all(
  promptDocs
    .filter(doc => doc.role === 'envPrompt')
    .map(async ({ key, title, role, path }) => ({
      key,
      title,
      role,
      content: await readFile(path, 'utf8'),
    })),
);
const desc = typeof world.describe === 'function' ? world.describe() : world.describe;
const generated = JSON.stringify({ ...desc, prompts }, null, 2) + '\n';
const describeUrl = new URL('../describe.json', import.meta.url);

if (process.argv.includes('--check')) {
  let existing;
  try {
    existing = await readFile(describeUrl, 'utf8');
  } catch (error) {
    console.error(`describe.json is missing (${error.code}); run node scripts/describe.mjs to generate it.`);
    process.exitCode = 1;
  }
  if (existing !== undefined && existing !== generated) {
    console.error('describe.json is out of date; run node scripts/describe.mjs to regenerate it.');
    process.exitCode = 1;
  }
} else {
  await writeFile(describeUrl, generated);
}
