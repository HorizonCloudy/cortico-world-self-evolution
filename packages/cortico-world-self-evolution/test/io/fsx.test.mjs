import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  atomicReplace, diffPreimage, isCriticalPath, listChanges,
  readJournal, recordPreimage, resolvePath, restorePreimage,
  statFile, statVersion, withPathLock,
} from '../../src/io/fsx.mjs';

const execFileAsync = promisify(execFile);
const CLI = resolve(import.meta.dirname, '../../bin/wse.mjs');

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wse-fsx-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('resolvePath expands ~, resolves relative paths, and isCriticalPath flags configs without blocking', () => {
  assert.equal(resolvePath('/work/root', 'sub/file.mjs'), '/work/root/sub/file.mjs');
  assert.equal(resolvePath('/work/root', '/etc/hosts'), '/etc/hosts');
  assert.equal(resolvePath('/work/root', '~/notes.txt'), join(homedir(), 'notes.txt'));
  assert.equal(resolvePath('/work/root', '~'), homedir());
  assert.throws(() => resolvePath('/work/root', '   '), TypeError);

  assert.equal(isCriticalPath('/srv/deployment-prod/config.json'), true);
  assert.equal(isCriticalPath('/srv/deployment/.env'), true);
  assert.equal(isCriticalPath('/etc/systemd/system/cortico.service'), true);
  assert.equal(isCriticalPath('/opt/demo-user/.config/systemd/user/worker.service'), true);
  assert.equal(isCriticalPath('/srv/app/src/index.mjs'), false);
});

test('withPathLock serializes same-path operations and releases cleanly on exception', async t => {
  const p = join(makeTempDir(t), 'seq.txt');
  const trace = [];

  const p1 = withPathLock(p, async () => {
    trace.push('1:start');
    await new Promise(r => setTimeout(r, 30));
    trace.push('1:end');
    return 1;
  });
  const p2 = withPathLock(p, async () => {
    trace.push('2:fail');
    throw new Error('boom');
  });
  const p3 = withPathLock(p, async () => {
    trace.push('3:after-fail');
    return 3;
  });

  assert.equal(await p1, 1);
  await assert.rejects(p2, /boom/);
  assert.equal(await p3, 3);
  assert.deepEqual(trace, ['1:start', '1:end', '2:fail', '3:after-fail']);
});

test('atomicReplace detects size+mtimeNs+ino conflicts without losing original file', async t => {
  const target = join(makeTempDir(t), 'nested', 'data.txt');

  const created = await atomicReplace(target, 'v1\n', { mode: 0o750 });
  assert.equal(await readFile(target, 'utf8'), 'v1\n');
  assert.equal(Number((await stat(target)).mode & 0o777), 0o750);
  const st1 = await statFile(target);
  assert.equal(created.version, statVersion(st1));

  await atomicReplace(target, 'v2-longer\n', { expectedStat: st1 });
  assert.equal(await readFile(target, 'utf8'), 'v2-longer\n');
  assert.equal(Number((await stat(target)).mode & 0o777), 0o750);

  await assert.rejects(atomicReplace(target, 'corrupt\n', { expectedStat: st1 }), /WORKSPACE_CONFLICT/);
  assert.equal(await readFile(target, 'utf8'), 'v2-longer\n');

  await assert.rejects(atomicReplace(target, 'overwrite\n', { expectedStat: null }), /WORKSPACE_CONFLICT/);
  assert.equal(await readFile(target, 'utf8'), 'v2-longer\n');
});

test('preimage journal records write/new/edit and supports diffPreimage and reversible restorePreimage', async t => {
  const dir = makeTempDir(t);
  const stateDir = join(dir, 'state');
  const existing = join(dir, 'app.txt');
  const brandNew = join(dir, 'new.txt');

  await writeFile(existing, 'line1\nline2\n', 'utf8');
  const e0 = await recordPreimage(stateDir, existing, 'line1\nline2-edited\n', 'edit');
  await writeFile(existing, 'line1\nline2-edited\n', 'utf8');
  assert.equal(e0.existed, true);
  assert.equal(e0.op, 'edit');

  const rNew = await atomicReplace(brandNew, 'hello new\n', { stateDir, op: 'write' });
  assert.equal(rNew.preimage.existed, false);
  assert.equal(rNew.preimage.prevHash, null);

  const r2 = await atomicReplace(existing, 'line1\nline3\n', { stateDir, op: 'write' });
  assert.equal(r2.preimage.existed, true);

  const journal = await readJournal(stateDir);
  assert.equal(journal.length, 3);
  const recent = await listChanges(stateDir, { limit: 2 });
  assert.equal(recent.length, 2);
  assert.equal(recent[0].id, r2.preimage.id);

  const d = await diffPreimage(stateDir, existing);
  assert.match(d, /-line2-edited/);
  assert.match(d, /\+line3/);

  const dNew = await diffPreimage(stateDir, brandNew);
  assert.match(dNew, /\+hello new/);

  const u1 = await restorePreimage(stateDir, existing);
  assert.equal(u1.action, 'restored');
  assert.equal(u1.undoEntry.op, 'undo');
  assert.equal(await readFile(existing, 'utf8'), 'line1\nline2-edited\n');

  // Undo the undo -> restores line3
  const u2 = await restorePreimage(stateDir, existing);
  assert.equal(u2.action, 'restored');
  assert.equal(await readFile(existing, 'utf8'), 'line1\nline3\n');

  // Undo new file creation -> removes brandNew, and undoing that restores brandNew
  const uNew1 = await restorePreimage(stateDir, brandNew);
  assert.equal(uNew1.action, 'removed');
  assert.equal(existsSync(brandNew), false);

  const uNew2 = await restorePreimage(stateDir, brandNew);
  assert.equal(uNew2.action, 'restored');
  assert.equal(await readFile(brandNew, 'utf8'), 'hello new\n');
});

test('bin/wse.mjs CLI changed / diff / undo work end-to-end', async t => {
  const dir = makeTempDir(t);
  const stateDir = join(dir, 'state');
  const file = join(dir, 'demo.mjs');

  await atomicReplace(file, 'export const v = 1;\n', { stateDir, op: 'write' });
  await atomicReplace(file, 'export const v = 2;\n', { stateDir, op: 'edit' });

  const changedOut = await execFileAsync(process.execPath, [CLI, '--state-dir', stateDir, 'changed', '--limit', '5']);
  assert.match(changedOut.stdout, /edit/);
  assert.match(changedOut.stdout, /demo\.mjs/);

  const diffOut = await execFileAsync(process.execPath, [CLI, 'diff', file], {
    env: { ...process.env, WSE_STATE_DIR: stateDir },
  });
  assert.match(diffOut.stdout, /-export const v = 1;/);
  assert.match(diffOut.stdout, /\+export const v = 2;/);

  const undoOut = await execFileAsync(process.execPath, [CLI, '--state-dir', stateDir, 'undo', file]);
  assert.match(undoOut.stdout, /Restored/);
  assert.equal(await readFile(file, 'utf8'), 'export const v = 1;\n');

  const entries = await listChanges(stateDir, { path: file });
  const createId = entries.at(-1).id;
  const undoCreate = await execFileAsync(process.execPath, [CLI, '--state-dir', stateDir, 'undo', createId]);
  assert.match(undoCreate.stdout, /Removed/);
  assert.equal(existsSync(file), false);

  // Boundary CLI argument parsing cases
  const helpRes = await execFileAsync(process.execPath, [CLI, '--help', '--limit=0']);
  assert.match(helpRes.stdout, /Usage: wse/);

  await assert.rejects(
    execFileAsync(process.execPath, [CLI, '--state-dir']),
    err => err.code === 1 && /Missing value for --state-dir/.test(err.stderr),
  );
  await assert.rejects(
    execFileAsync(process.execPath, [CLI, '--state-dir=']),
    err => err.code === 1 && /Missing value for --state-dir/.test(err.stderr),
  );
  await assert.rejects(
    execFileAsync(process.execPath, [CLI, 'bogus']),
    err => err.code === 1 && /Unknown command: bogus/.test(err.stderr),
  );
  await assert.rejects(
    execFileAsync(process.execPath, [CLI, 'diff']),
    err => err.code === 1 && /Missing <path-or-id> for diff/.test(err.stderr),
  );
});

test('W1: bin/wse.mjs prints searched stateDir when no preimage changes exist', async t => {
  const emptyState = join(makeTempDir(t), 'empty-state');
  const res = await execFileAsync(process.execPath, [CLI, '--state-dir', emptyState, 'changed']);
  assert.match(res.stdout, /No preimage changes recorded/);
  assert.ok(res.stdout.includes(emptyState), `expected stateDir in output: ${res.stdout}`);
});
