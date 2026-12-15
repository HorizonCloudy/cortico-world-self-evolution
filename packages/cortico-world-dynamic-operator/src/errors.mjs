export const ERR = Object.freeze({
  INVALID_CONFIG: 'ERR_INVALID_CONFIG',
  INVALID_WORLD: 'ERR_INVALID_WORLD',
  UNKNOWN_WORLD: 'ERR_UNKNOWN_WORLD',
  PROTECTED_WORLD: 'ERR_PROTECTED_WORLD',
  TOOL_NAME_CONFLICT: 'ERR_TOOL_NAME_CONFLICT',
  WORLD_NOT_MOUNTED: 'ERR_WORLD_NOT_MOUNTED',
  WORLD_UNMOUNTING: 'ERR_WORLD_UNMOUNTING',
  UNKNOWN_TOOL: 'ERR_UNKNOWN_TOOL',
  WORLD_START_FAILED: 'ERR_WORLD_START_FAILED',
  WORLD_START_TIMEOUT: 'ERR_WORLD_START_TIMEOUT',
  WORLD_STOP_TIMEOUT: 'ERR_WORLD_STOP_TIMEOUT',
  HOST_LEASE_REVOKED: 'ERR_HOST_LEASE_REVOKED',
  INVALID_ACTION: 'ERR_INVALID_ACTION',
  INVALID_ARGS: 'ERR_INVALID_ARGS',
  SUBPROCESS_ERROR: 'ERR_SUBPROCESS_ERROR',
  CARD_LOAD_FAILED: 'ERR_CARD_LOAD_FAILED',
});

export class DynamicWorldError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'DynamicWorldError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function defaultNextAction(code, ctx = {}) {
  const id = ctx.id || '<id>';
  switch (code) {
    case ERR.UNKNOWN_WORLD:
      return 'Call world_operator({ action: "catalog" }) to inspect available World IDs.';
    case ERR.WORLD_NOT_MOUNTED:
      return `Mount first via world_operator({ action: "mount", id: "${id}" }) or use one-shot action: "exec".`;
    case ERR.UNKNOWN_TOOL:
      return `Inspect mounted sub-tools via world_operator({ action: "status" }) or mount "${id}" to see valid tool signatures.`;
    case ERR.PROTECTED_WORLD:
      return `"${id}" is a protected core/channel World and cannot be unmounted.`;
    case ERR.WORLD_UNMOUNTING:
      return `Wait briefly for "${id}" unmount to finish before remounting or calling tools.`;
    case ERR.WORLD_START_TIMEOUT:
    case ERR.WORLD_START_FAILED:
      return `Verify configuration/runtime prerequisites for "${id}" before retrying mount.`;
    case ERR.INVALID_ACTION:
      return 'Use one of: catalog, mount, call, exec, unmount, status.';
    case ERR.INVALID_ARGS:
      return 'Provide all required parameters for the selected action (e.g. id for mount/unmount, id+tool for call/exec).';
    default:
      return 'Check error details and retry with corrected parameters.';
  }
}

export function toStructuredError(error, ctx = {}) {
  const code = error instanceof DynamicWorldError && error.code
    ? error.code
    : (typeof error?.code === 'string' && error.code.startsWith('ERR_') ? error.code : ERR.SUBPROCESS_ERROR);
  const message = error instanceof Error ? error.message : String(error);
  const cardHint = ctx.experienceCard?.errorHints?.[code];
  const nextAction = cardHint || error?.details?.nextAction || defaultNextAction(code, ctx);
  const out = {
    ok: false,
    errorCode: code,
    message,
    nextAction,
  };
  if (ctx.id) out.worldId = ctx.id;
  if (ctx.tool) out.tool = ctx.tool;
  return out;
}
