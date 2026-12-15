import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('both READMEs separate package network behavior from shell access in Chinese and English', async () => {
  for (const file of ['../../README.md', '../../../../README.md']) {
    const doc = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.match(doc, /cortico-world-self-evolution.*零外部运行时依赖.*无内置遥测.*无主动外连。.*workspace_run.*shell 命令.*当前宿主账户.*相同的网络访问权限/);
    assert.match(doc, /cortico-world-self-evolution.*no external runtime dependencies.*no built-in telemetry.*no outbound connections\. Shell commands.*workspace_run.*same network access as the current host account/i);
  }
});
