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
  assert.equal(resolvePath(tmpdir(), 'sub/file.mjs'), join(tmpdir(), 'sub/file.mjs'));
  assert.equal(resolvePath(tmpdir(), homedir()), homedir());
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
  if (process.platform !== 'win32') assert.equal(Number((await stat(target)).mode & 0o777), 0o750);
  const st1 = await statFile(target);
  assert.equal(created.version, statVersion(st1));

  await atomicReplace(target, 'v2-longer\n', { expectedStat: st1 });
  assert.equal(await readFile(target, 'utf8'), 'v2-longer\n');
  if (process.platform !== 'win32') assert.equal(Number((await stat(target)).mode & 0o777), 0o750);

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

test('bin/wse.mjs prints searched stateDir when no preimage changes exist', async t => {
  const emptyState = join(makeTempDir(t), 'empty-state');
  const res = await execFileAsync(process.execPath, [CLI, '--state-dir', emptyState, 'changed']);
  assert.match(res.stdout, /No preimage changes recorded/);
  assert.ok(res.stdout.includes(emptyState), `expected stateDir in output: ${res.stdout}`);
});

test('atomicReplace writes WAL pending before rename, commits after rename, and isolates aborted/uncommitted records', async t => {
  const dir = makeTempDir(t);
  const stateDir = join(dir, 'state');
  const file = join(dir, 'wal.txt');
  const jFile = join(stateDir, 'preimage', 'journal.jsonl');

  await writeFile(file, 'initial-v1\n', 'utf8');

  // 1) Observe journal state INSIDE _rename before rename finishes
  let pendingDuringRename = null;
  const rOk = await atomicReplace(file, 'updated-v2\n', {
    stateDir,
    op: 'edit',
    _rename: async (src, dst) => {
      const raw = await readFile(jFile, 'utf8');
      const lines = raw.trim().split('\n').map(l => JSON.parse(l));
      pendingDuringRename = lines.at(-1);
      const { rename } = await import('node:fs/promises');
      return rename(src, dst);
    },
  });
  assert.equal(pendingDuringRename?.status, 'pending');
  assert.equal(pendingDuringRename?.id, rOk.preimage.id);
  assert.equal(rOk.preimage.status, 'committed');
  assert.equal(await readFile(file, 'utf8'), 'updated-v2\n');
  assert.equal((await readJournal(stateDir)).length, 1);

  // 2) Simulated rename failure cleans temp file, keeps original file intact, and marks WAL aborted
  await assert.rejects(
    atomicReplace(file, 'failed-v3\n', {
      stateDir,
      op: 'write',
      _rename: async () => {
        throw Object.assign(new Error('EIO: simulated rename failure'), { code: 'EIO' });
      },
    }),
    /simulated rename failure/,
  );
  assert.equal(await readFile(file, 'utf8'), 'updated-v2\n');
  const dirEntries = await (await import('node:fs/promises')).readdir(dir);
  assert.equal(dirEntries.some(n => n.startsWith('.wse-')), false);

  const committedOnly = await readJournal(stateDir);
  assert.equal(committedOnly.length, 1);
  assert.equal(committedOnly[0].id, rOk.preimage.id);

  const withAborted = await readJournal(stateDir, { includeAborted: true });
  assert.equal(withAborted.length, 2);
  assert.equal(withAborted[1].status, 'aborted');
  await assert.rejects(restorePreimage(stateDir, withAborted[1].id), /WSE_PREIMAGE_UNCOMMITTED/);
});

test('undo preserves later edits and missing files unless explicitly forced, and force is reversible', async t => {
  const state = makeTempDir(t);
  for (const existing of [true, false]) {
    const file = join(state, existing ? 'existing' : 'new');
    if (existing) await writeFile(file, 'A');
    const { preimage } = await atomicReplace(file, 'B', { stateDir: state });
    const target = existing ? file : preimage.id;
    const undo = (...args) => execFileAsync(process.execPath, [CLI, '--state-dir', state, 'undo', target, ...args]);
    await writeFile(file, 'C');
    await assert.rejects(undo(), err => err.code === 1 && /WORKSPACE_CONFLICT.*expected=.*actual=/.test(err.stderr));
    assert.equal(await readFile(file, 'utf8'), 'C');
    assert.equal((await listChanges(state, { path: file })).length, 1);
    await rm(file);
    await assert.rejects(restorePreimage(state, target), /WORKSPACE_CONFLICT.*actual=missing/);
    assert.equal(existsSync(file), false);
    await writeFile(file, 'C');
    const { stdout } = await undo('--force');
    if (existing) assert.equal(await readFile(file, 'utf8'), 'A');
    else assert.equal(existsSync(file), false);
    await restorePreimage(state, stdout.match(/undo id=([a-z0-9-]+)/)[1]);
    assert.equal(await readFile(file, 'utf8'), 'C');
  }
});

test('changed and undo resolve the latest pending rename by disk evidence, never an older commit', async t => {
  const stateDir = makeTempDir(t);
  const file = join(stateDir, 'pending.txt');
  await writeFile(file, 'A');
  await atomicReplace(file, 'B', { stateDir });
  const url = new URL('../../src/io/fsx.mjs', import.meta.url).href;
  const crash = `
    import { rename } from 'node:fs/promises';
    import { atomicReplace } from ${JSON.stringify(url)};
    await atomicReplace(process.argv[1], 'C', {
      stateDir: process.argv[2],
      async _rename(from, to) { await rename(from, to); process.exit(86); }
    });
  `;
  await assert.rejects(execFileAsync(process.execPath, ['--input-type=module', '-e', crash, file, stateDir]), { code: 86 });
  assert.equal(await readFile(file, 'utf8'), 'C');
  assert.equal((await readJournal(stateDir)).length, 1);
  const [pending] = await listChanges(stateDir, { path: file });
  assert.equal(pending.status, 'pending');
  const cli = (...args) => execFileAsync(process.execPath, [CLI, '--state-dir', stateDir, ...args]);
  assert.ok((await cli('changed', '--limit', '1')).stdout.includes(pending.id + '  pending'));
  for (const content of ['human', 'B']) {
    await writeFile(file, content);
    await assert.rejects(cli('undo', file, '--force'), err => err.code === 1 && /pending.*verify/.test(err.stderr));
    await assert.rejects(restorePreimage(stateDir, pending.id, { allowPending: true }), /WSE_PREIMAGE_UNCOMMITTED/);
    assert.equal(await readFile(file, 'utf8'), content);
  }
  await writeFile(file, 'C');
  assert.ok((await cli('undo', file)).stdout.includes('verified pending ' + pending.id));
  assert.equal(await readFile(file, 'utf8'), 'B');
  assert.equal((await readJournal(stateDir)).length, 3);
});

test('wse diff works without diff on PATH, including multiple hunks, deletion and final LF changes', async t => {
  const stateDir = makeTempDir(t);
  const file = join(stateDir, 'two changes.txt');
  const middle = Array.from({ length: 12 }, (_, i) => 'keep' + i).join('\n');
  await writeFile(file, 'old\n' + middle + '\nlast');
  const { preimage } = await atomicReplace(file, 'new\n' + middle + '\nlast\n', { stateDir });
  const { stdout } = await execFileAsync(process.execPath, [CLI, '--state-dir', stateDir, 'diff', file],
    { env: { ...process.env, PATH: stateDir }, windowsHide: true });
  assert.match(stdout, /^--- preimage\/.*\n\+\+\+ current\/two changes.txt\n/);
  assert.match(stdout, /@@ -1,4 \+1,4 @@\n-old\n\+new\n keep0/);
  assert.match(stdout, /@@ -11,4 \+11,4 @@[\s\S]*-last\n\\ No newline at end of file\n\+last\n/);
  await rm(file);
  assert.match(await diffPreimage(stateDir, preimage.id), /@@ -1,14 \+0,0 @@\n-old/);
});

test('critical Windows paths normalize and atomic replacement retries transient sharing conflicts', async t => {
  assert.ok(isCriticalPath('C:\\bot\\deployment-a\\config.json'));
  assert.ok(isCriticalPath('D:\\bot\\deployments\\demo\\config.json'));
  assert.equal(isCriticalPath('D:\\bot\\deployments\\demo\\notes.json'), false);
  assert.ok(isCriticalPath('D:\\providers\\demo\\.env'));
  const dir = makeTempDir(t);
  const path = join(dir, 'file.txt');
  await writeFile(path, 'before');
  const locks = ['EPERM', 'EBUSY'];
  await atomicReplace(path, 'after', {
    stateDir: dir, expectedStat: await statFile(path),
    async _rename(tmp, dest) {
      assert.equal(await readFile(dest, 'utf8'), 'before');
      if (locks.length) throw Object.assign(Error('lock'), { code: locks.shift() });
      const { rename } = await import('node:fs/promises');
      await rename(tmp, dest);
    },
  });
  assert.equal(await readFile(path, 'utf8'), 'after');
  assert.equal((await readJournal(dir)).length, 1);
});
