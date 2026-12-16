#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { diffPreimage, listChanges, resolvePath, restorePreimage } from '../src/io/fsx.mjs';

function defaultStateDir() {
  if (process.env.WSE_STATE_DIR?.trim()) return resolvePath(process.cwd(), process.env.WSE_STATE_DIR);
  const cwd = process.cwd();
  if (existsSync(join(cwd, 'preimage'))) return cwd;
  if (existsSync(join(cwd, '.wse-state', 'preimage'))) return join(cwd, '.wse-state');
  return join(homedir(), '.local', 'state', 'wse');
}

function parseCliArgs(argv) {
  let stateDir;
  let missingStateDir = false;
  let unknownOpt = null;
  let limit = 20;
  let force = false;
  let help = false;
  const pos = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') { help = true; continue; }
    if (a === '--force') { force = true; continue; }
    if (a === '--state-dir') {
      const next = argv[i + 1];
      if (next === undefined || !next.trim() || next.startsWith('-')) {
        if (next === '-h' || next === '--help') { help = true; continue; }
        missingStateDir = true;
        continue;
      }
      stateDir = next;
      missingStateDir = false;
      i++;
      continue;
    }
    if (a.startsWith('--state-dir=')) {
      const val = a.slice('--state-dir='.length);
      if (!val.trim()) missingStateDir = true;
      else { stateDir = val; missingStateDir = false; }
      continue;
    }
    if (a === '--limit' || a === '-n') {
      if (i + 1 >= argv.length) { limit = NaN; continue; }
      limit = Number(argv[++i]);
      continue;
    }
    if (a.startsWith('--limit=')) { limit = Number(a.slice('--limit='.length)); continue; }
    if (a.startsWith('-')) { unknownOpt ??= a; continue; }
    pos.push(a);
  }
  if (help) return { help: true, stateDir: undefined, limit, pos };
  if (missingStateDir) throw new Error('Missing value for --state-dir');
  if (unknownOpt) throw new Error(`Unknown option: ${unknownOpt}`);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('--limit must be a positive integer');
  if (force && pos[0] !== 'undo') throw new Error('--force is only valid for undo');
  return { help, force, stateDir: stateDir ? resolvePath(process.cwd(), stateDir) : defaultStateDir(), limit, pos };
}

function usage() {
  return [
    'Usage: wse [--state-dir <dir>] <command>',
    '',
    'Commands:',
    '  changed [--limit N]    List recent preimage journal entries',
    '  diff <path-or-id>      Show unified diff between preimage and current file',
    '  undo <path-or-id> [--force]  Restore preimage (--force overwrites later changes)',
  ].join('\n');
}

async function main() {
  const { help, force, stateDir, limit, pos } = parseCliArgs(process.argv.slice(2));
  const [cmd, target] = pos;
  if (help || !cmd) {
    console.log(usage());
    process.exit(help ? 0 : 1);
  }

  if (cmd === 'changed') {
    const items = await listChanges(stateDir, { limit });
    if (!items.length) {
      console.log(`No preimage changes recorded (stateDir: ${stateDir}).`);
      return;
    }
    for (const e of items) {
      const sizeStr = `${e.existed ? e.prevSize : 'new'}->${e.newHash ? e.newSize : 'del'}B`;
      console.log(`${e.ts}  ${e.id}  ${e.status}  ${e.op.padEnd(5)}  ${sizeStr.padEnd(12)}  ${e.path}`);
    }
    return;
  }

  if (cmd === 'diff' || cmd === 'undo') {
    if (!target) throw new Error(`Missing <path-or-id> for ${cmd}`);
    if (cmd === 'diff') {
      const out = await diffPreimage(stateDir, target, { allowPending: true });
      process.stdout.write(out ? (out.endsWith('\n') ? out : `${out}\n`) : '(no changes)\n');
      return;
    }
    const res = await restorePreimage(stateDir, target, { force });
    const verb = res.action === 'removed' ? 'Removed' : 'Restored';
    console.log(`${verb} ${res.path} (from ${res.entry.status === 'pending' ? 'verified pending ' : ''}${res.entry.id}; undo id=${res.undoEntry.id})`);
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch(err => {
  console.error(err?.message ?? String(err));
  process.exit(1);
});
