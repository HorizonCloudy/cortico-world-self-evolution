import { readFile } from 'node:fs/promises';
import { decodeTextSlice, indexLines } from '../algos/lines.mjs';
import { applyEditsDetailed, editList, hasRangeInterior } from '../algos/match.mjs';
import { atomicReplace, checkLastRead, isCriticalPath, resolvePath, statFile, statVersion, withPathLock } from '../io/fsx.mjs';
import { checkSyntaxDetailed, precheckSyntaxDetailed } from '../io/verify.mjs';

const MAX_EDIT_BYTES = 8 * 1024 * 1024;

function capAnchor(line, max = 160) {
  return line.length <= max ? line : `${line.slice(0, max - 3)}...`;
}

function assertCleanTransport(ctx) {
  if (ctx?.integrity === 'resynced') {
    throw new Error('WORKSPACE_TRANSPORT_RESYNCED: turn tool call stream was resynced; re-read and retry cleanly');
  }
}

function validateVersionArg(version) {
  if (version !== undefined && (typeof version !== 'string' || !version.trim())) {
    throw new TypeError('version must be a non-empty string');
  }
}

async function replaceChecked(targetPath, displayPath, bytes, text, ctx, options) {
  const critical = isCriticalPath(targetPath, ctx);
  const strict = critical && (ctx.strictCritical ?? true);
  let check;
  if (strict) {
    check = await precheckSyntaxDetailed(targetPath, text, ctx.signal);
    if (check.status !== 'ok') {
      const reason = check.diagnostic ?? `syntax check skipped: ${check.reason}`;
      throw new Error(`WORKSPACE_SYNTAX_ERROR: ${displayPath} (${reason}) — critical file ${options.op} aborted`);
    }
  }
  const { preimage } = await atomicReplace(targetPath, bytes, { ...options, stateDir: ctx.stateDir, signal: ctx.signal });
  check ??= await checkSyntaxDetailed(targetPath, text, ctx.signal);
  return {
    syntaxErr: check.diagnostic,
    skipped: check.status === 'skipped' ? check.reason : null,
    backup: receiptBackupLine(critical, displayPath, preimage),
  };
}

function receiptBackupLine(critical, displayPath, preimage) {
  if (critical) {
    if (preimage?.id) {
      return `CRITICAL PATH BACKUP (${displayPath}): id=${preimage.id} — revert with \`wse undo ${preimage.id}\``;
    }
    return `CRITICAL PATH NOTICE (${displayPath}): modified without stateDir preimage backup`;
  }
  return preimage?.id ? `preimage: id=${preimage.id} (wse undo ${preimage.id})` : null;
}

/** Create or atomically replace/append a file, run syntax check, and flag critical paths. */
export async function workspaceWrite(args = {}, ctx = {}) {
  assertCleanTransport(ctx);
  const signal = ctx?.signal;
  signal?.throwIfAborted();

  const { path, text, append = false, exec, executable, overwrite, version } = args;
  const targetPath = resolvePath(ctx?.rootDir, path);
  const displayPath = path.trim();
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  if (typeof append !== 'boolean') throw new TypeError('append must be a boolean');
  if (exec !== undefined && typeof exec !== 'boolean') throw new TypeError('exec must be a boolean');
  if (executable !== undefined && typeof executable !== 'boolean') throw new TypeError('executable must be a boolean');
  if (overwrite !== undefined && typeof overwrite !== 'boolean') throw new TypeError('overwrite must be a boolean');
  validateVersionArg(version);

  const makeExec = process.platform !== 'win32' && (exec ?? executable ?? false);
  const mode = makeExec ? 0o755 : undefined;

  return withPathLock(targetPath, async () => {
    signal?.throwIfAborted();
    const st = await statFile(targetPath);
    if (st && !st.isFile()) throw new Error(`WORKSPACE_NOT_FILE: ${displayPath}`);
    const actualVer = statVersion(st);
    if (version !== undefined && actualVer !== version) {
      throw new Error(`WORKSPACE_CONFLICT: ${displayPath} changed (expected=${version}, actual=${actualVer})`);
    }

    let finalBytes;
    let finalText;
    if (append && st) {
      const prevBytes = await readFile(targetPath, { signal });
      finalBytes = Buffer.concat([prevBytes, Buffer.from(text, 'utf8')]);
      finalText = finalBytes.toString('utf8');
    } else {
      finalBytes = Buffer.from(text, 'utf8');
      finalText = text;
    }

    const { syntaxErr, skipped, backup } = await replaceChecked(targetPath, displayPath, finalBytes, finalText, ctx, {
      expectedStat: st, mode, op: append ? 'append' : 'write',
    });
    const lineCount = indexLines(finalText).length;
    const action = !st ? 'created' : (append ? 'appended' : 'replaced');
    const flags = [action, makeExec && '+x', syntaxErr && 'syntax error'].filter(Boolean).join(', ');
    const lines = [capAnchor(`WRITE ${displayPath} (${finalBytes.byteLength}B, ${lineCount} lines, ${flags})`)];
    if (syntaxErr) lines.push(`syntax: ${syntaxErr}`);
    if (skipped) lines.push(`syntax: skipped (${skipped})`);
    if (backup) lines.push(backup);
    return lines.join('\n');
  });
}

/** Atomically edit a file via line-hash anchors (`at`), line ranges, or 3-level `oldString` match. */
export async function workspaceEdit(args = {}, ctx = {}) {
  assertCleanTransport(ctx);
  const signal = ctx?.signal;
  signal?.throwIfAborted();

  const { path, edits, at, oldString, old, newString, new: newAlias, startLine, endLine, version, preview = true } = args;
  const targetPath = resolvePath(ctx?.rootDir, path);
  const displayPath = path.trim();
  validateVersionArg(version);
  if (typeof preview !== 'boolean') throw new TypeError('preview must be a boolean');
  const normalizedEdits = editList({ edits, at, oldString, old, newString, new: newAlias, startLine, endLine });
  const withHash = ctx?.withHash ?? true;

  return withPathLock(targetPath, async () => {
    signal?.throwIfAborted();
    const st = await statFile(targetPath);
    if (!st) throw new Error(`WORKSPACE_NOT_FOUND: ${displayPath}`);
    if (!st.isFile()) throw new Error(`WORKSPACE_NOT_FILE: ${displayPath}`);
    if (Number(st.size) > MAX_EDIT_BYTES) {
      throw new Error(`WORKSPACE_FILE_TOO_LARGE: ${displayPath} (${st.size}B exceeds ${MAX_EDIT_BYTES}B edit limit)`);
    }

    const currentVersion = statVersion(st);
    if (version !== undefined && version !== currentVersion) {
      throw new Error(`WORKSPACE_CONFLICT: ${displayPath} changed (expected=${version}, actual=${currentVersion})`);
    }

    const rawBytes = await readFile(targetPath, { signal });
    if (version === undefined && normalizedEdits.some(hasRangeInterior)) {
      await checkLastRead(ctx.stateDir, targetPath, rawBytes);
    }
    let original;
    try { ({ text: original } = decodeTextSlice(rawBytes, { strict: true })); }
    catch (err) {
      if (err?.message === 'WORKSPACE_BINARY_FILE') {
        throw new Error(`WORKSPACE_BINARY_FILE: ${displayPath} cannot be edited as text`, { cause: err });
      }
      throw err;
    }

    const edited = applyEditsDetailed(original, normalizedEdits, { currentVersion, preview, withHash });
    if (!edited.changed) {
      return capAnchor(`EDIT ${displayPath} (0 changes, ${indexLines(original).length} lines, unchanged)`);
    }

    const outBytes = Buffer.from(edited.text, 'utf8');
    const { syntaxErr, skipped, backup } = await replaceChecked(targetPath, displayPath, outBytes, edited.text, ctx, {
      expectedStat: st, op: 'edit',
    });
    const lineCount = indexLines(edited.text).length;
    const repLabel = edited.replacements === 1 ? '1 replacement' : `${edited.replacements} replacements`;
    const relocatedCount = edited.results.filter(r => r.relocated).length;
    const extras = [
      edited.normalizedIndent && 'indent-adjusted',
      relocatedCount > 0 && `${relocatedCount} relocated`,
      syntaxErr && 'syntax error',
    ].filter(Boolean).join(', ');

    const lines = [capAnchor(`EDIT ${displayPath} (${repLabel}, ${lineCount} lines${extras ? `, ${extras}` : ''})`)];
    if (syntaxErr) lines.push(`syntax: ${syntaxErr}`);
    if (skipped) lines.push(`syntax: skipped (${skipped})`);
    if (backup) lines.push(backup);
    if (edited.contextPreview !== undefined) lines.push(edited.contextPreview);
    return lines.join('\n');
  });
}
