import { DEFAULT_JOB_WAIT_SEC, DEFAULT_WAIT_SEC, MAX_WAIT_SEC, PERMS } from './config.mjs';

const str = { type: 'string' };
const neStr = { type: 'string', minLength: 1 };
const bool = { type: 'boolean' };
const obj = (properties, required = []) =>
  ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });

export const TOOL_SUMMARIES = Object.freeze({
  workspace_read: { zh: '读取带行哈希锚的文本文件（支持范围、#符号与大纲折叠）或列目录。', en: 'Read line-anchored text files (with ranges/#symbol/outline) or list directories.' },
  workspace_edit: { zh: '通过行哈希锚或唯一旧文本原子修改文件，返回新鲜锚点与语法检查。', en: 'Atomically edit a file via line-hash anchors or unique old text.' },
  workspace_write: { zh: '新建、整文件替换或追加写入文件（POSIX 支持 +x），附写后语法检查。', en: 'Create, replace, or append a file (optional POSIX +x) with syntax check.' },
  workspace_search: { zh: 'ripgrep 内容检索（返回分组 N:hh| 锚）或按修改时间列文件。', en: 'ripgrep search (grouped N:hh| anchors) or list newest files.' },
  workspace_run: { zh: '运行宿主脚本、多步巡检或持久会话（shell/python/node）。', en: 'Run host scripts, multi-step checks, or persistent shell/python/node sessions.' },
  workspace_job: { zh: '跟踪后台作业与会话：wait（支持 until 与 600s 上限）、tail、input、cancel、list。', en: 'Follow background jobs and sessions: wait (until & 600s cap), tail, input, cancel, or list.' },
});

export const WORKSPACE_EVENTS = Object.freeze([{
  type: 'workspace.job',
  trigger: 'flush',
  description: { zh: '后台命令已结束，携带作业 ID、状态与退出码。', en: 'A background command ended; includes job ID, status, and exit code.' },
}]);

const TOOL_PERM = Object.freeze({
  workspace_read: 'read', workspace_write: 'write', workspace_edit: 'write',
  workspace_search: 'read', workspace_run: 'execute', workspace_job: 'execute',
});

/** Single source of truth for the 6 self-evolution workspace tool schemas. */
export function getWorkspaceSpecs(cfg = {}) {
  const perms = cfg.permissions instanceof Set ? cfg.permissions : new Set(PERMS);
  const waitDef = Number.isFinite(cfg.defaultWaitSec) ? cfg.defaultWaitSec : DEFAULT_WAIT_SEC;

  const allSpecs = [
    {
      name: 'workspace_read', tags: ['read'], maxResultChars: 42_000,
      description: 'Read text files or list a directory. Every line comes back tagged `N:hh|text` (line number + 2-char hash) for use as edit anchors. A path may carry a range or symbol: `a.mjs:120-220`, `a.mjs:300-` (to end), `app.log:-80` (last 80 lines), `a.mjs#fn` or `a.mjs#Class.method` (symbol body). Oversized files return the head plus an outline of the rest; continue with a range or `#symbol`.',
      parameters: obj({
        paths: { type: 'array', minItems: 1, maxItems: 8, items: neStr },
        budget: { type: 'integer', minimum: 1, maximum: 40_960, description: 'Optional max UTF-8 result bytes.' },
      }, ['paths']),
    },
    {
      name: 'workspace_edit', tags: ['write'],
      description: 'Edit one file atomically (all edits apply or none). Each edit is either anchored: {at:"120:a3-134:9f", new} replaces those lines, {at:"88:1c+", new} inserts after line 88, new:"" deletes; or textual: {old, new} where old must occur exactly once (indent/trailing-space drift tolerated). Returns fresh tags around each change and a syntax check for code files.',
      parameters: obj({
        path: neStr,
        version: { ...neStr, description: 'Optional version from workspace_read. Rejects a changed file.' },
        edits: { type: 'array', minItems: 1, items: obj({ at: neStr, old: neStr, new: str }, ['new']) },
      }, ['path', 'edits']),
    },
    {
      name: 'workspace_write', tags: ['write'],
      description: 'Create or fully replace a file (parent folders are created). append:true appends instead; exec:true sets +x. To change part of an existing file use workspace_edit. Returns a syntax check for code files.',
      parameters: obj({ path: neStr, text: str, append: bool, exec: bool }, ['path', 'text']),
    },
    {
      name: 'workspace_search', tags: ['read'],
      description: 'ripgrep. With pattern: hits grouped by file as `N:hh|line` (usable as edit anchors). Without pattern: list files, newest first. Skips .git, node_modules, hidden and git-ignored files unless all:true (the result says how many were skipped). Searches running over the 10-second default wait move to a background job and auto-wake on exit.',
      parameters: obj({
        pattern: neStr, path: neStr, glob: neStr, literal: bool,
        context: { type: 'integer', minimum: 0, maximum: 10 },
        max: { type: 'integer', minimum: 1, maximum: 500, description: 'Max hits or listed files (default 60).' },
        filesOnly: bool, all: bool,
      }),
    },
    {
      name: 'workspace_run', tags: ['act'],
      description: 'Run host scripts (Linux/macOS bash, Windows PowerShell). Pass script or independent steps. Steps accept script or command + args and continue after failures. Use stdin for one-shot input. After wait seconds, follow the background job via workspace_job. Truncated output includes the full log path.',
      parameters: obj({
        script: neStr, stdin: str,
        session: { ...neStr, description: 'Persistent shell, python, node or <lang>:<name>. On Windows shell/bash/sh use PowerShell (powershell/pwsh).' },
        steps: { type: 'array', minItems: 1, maxItems: 12, items: obj({ label: neStr, script: neStr, command: neStr, args: { type: 'array', items: str }, stdin: str }) },
        cwd: neStr, env: { type: 'object', additionalProperties: str },
        wait: { type: 'integer', minimum: 0, maximum: MAX_WAIT_SEC, description: `Foreground seconds before backgrounding (default ${waitDef}; values above ${waitDef} are capped so long commands return a job id for workspace_job).` },
        timeout: { type: 'integer', minimum: 1, description: 'Hard timeout in seconds (default none).' },
      }),
    },
    {
      name: 'workspace_job', tags: ['act'],
      description: 'Follow a background command or persistent session. wait: block until it exits, until the `until` regex shows up in new output, or `wait` seconds pass. tail: last `lines` of output now. input: write `input` text to stdin of a running job or session. cancel: kill a job or close a session. list: all jobs and active sessions.',
      parameters: obj({
        action: { type: 'string', enum: ['wait', 'tail', 'cancel', 'list', 'input'] },
        id: neStr,
        input: { ...str, description: 'Text to write to stdin for action:"input" (newline appended automatically if missing).' },
        wait: { type: 'integer', minimum: 0, maximum: MAX_WAIT_SEC, description: `Seconds to wait (default ${DEFAULT_JOB_WAIT_SEC}, max ${MAX_WAIT_SEC}).` },
        until: { type: 'string', minLength: 1, maxLength: 256 },
        lines: { type: 'integer', minimum: 1, description: 'Tail lines (default 80).' },
      }, ['action']),
    },
  ];
  return allSpecs.filter(s => perms.has(TOOL_PERM[s.name]));
}

/** Build static describe.tools entries for Cortico extension catalog. */
export function describeWorkspaceTools() {
  return getWorkspaceSpecs().map(({ name, description, parameters, tags, maxResultChars }) => ({
    name, description, parameters, tags,
    ...(maxResultChars !== undefined && { maxResultChars }),
    summary: TOOL_SUMMARIES[name],
  }));
}
