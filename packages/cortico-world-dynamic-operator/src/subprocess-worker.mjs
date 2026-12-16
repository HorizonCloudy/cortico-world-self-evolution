import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const useStdio = process.argv.includes('--stdio');
const writeRawStdout = process.stdout.write.bind(process.stdout);

if (useStdio) {
  // Keep stdout exclusively for JSON-RPC 2.0 NDJSON frames; redirect console logs to stderr
  const forwardToStderr = (...args) => {
    process.stderr.write(`${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`);
  };
  console.log = forwardToStderr;
  console.info = forwardToStderr;
  console.debug = forwardToStderr;
}

let worldInstance = null;
let toolMap = new Map();
const activeCalls = new Map();

function sendMessage(msg) {
  if (useStdio) {
    writeRawStdout(`${JSON.stringify(msg)}\n`);
    return;
  }
  if (typeof process.send === 'function' && process.connected) {
    process.send(msg);
  }
}

function sendResponse(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data = undefined) {
  sendMessage({
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

function sendNotification(method, params) {
  sendMessage({ jsonrpc: '2.0', method, params });
}

function discoverEnvPromptTemplate(world, modulePath) {
  try {
    const docs = world?.webUi?.('zh')?.promptDocs ?? [];
    for (const doc of docs) {
      if (doc?.role === 'envPrompt' && typeof doc.path === 'string' && existsSync(doc.path)) {
        return readFileSync(doc.path, 'utf8');
      }
    }
  } catch {
    // ignore optional webUi discovery errors
  }
  const candidates = [
    join(dirname(modulePath), 'ENV_PROMPT.md'),
    join(dirname(modulePath), '..', 'ENV_PROMPT.md'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return readFileSync(candidate, 'utf8');
      } catch {
        // ignore unreadable fallback
      }
    }
  }
  return '';
}

function buildWorldContext(params, def) {
  const defaultsCfg = typeof def?.defaults === 'function' ? def.defaults() : {};
  const mergedCfg = { ...defaultsCfg, enabled: true, ...(params.cfg ?? {}) };
  const secrets = params.secrets && typeof params.secrets === 'object' ? params.secrets : {};
  const dataDir = params.dataDir || process.cwd();
  const botDir = params.botDir || dataDir;
  const packageDir = params.packageDir || dirname(params.modulePath);
  const repoRoot = params.repoRoot || botDir;
  return {
    id: params.id ?? def?.id,
    cfg: mergedCfg,
    timezone: params.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    botName: params.botName || 'cortico-dynamic-operator',
    botDir,
    packageDir,
    dataDir,
    repoRoot,
    secret: (name) => (typeof secrets[name] === 'string' ? secrets[name] : (process.env[name] ?? '')),
    storeSecret: () => {},
    persist: (patch) => Object.assign(mergedCfg, patch ?? {}),
    restart: async () => {},
  };
}

function makeHostProxy(worldId) {
  const log = {
    debug: (msg) => sendNotification('worker/log', { level: 'debug', worldId, message: String(msg) }),
    info: (msg) => sendNotification('worker/log', { level: 'info', worldId, message: String(msg) }),
    warn: (msg) => sendNotification('worker/log', { level: 'warn', worldId, message: String(msg) }),
    error: (msg) => sendNotification('worker/log', { level: 'error', worldId, message: String(msg) }),
  };
  return {
    pushEvent: async (event, opts) => {
      sendNotification('host/pushEvent', { event, opts });
      return event;
    },
    pushDeferred: (event, opts) => {
      sendNotification('host/pushEvent', { event: { ...event, deferred: true }, opts });
    },
    reportUsage: (usage, opts) => {
      sendNotification('host/reportUsage', { usage, opts });
    },
    blob: () => null,
    log,
  };
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  if (method === 'world/init') {
    const mod = await import(pathToFileURL(params.modulePath).href);
    const exported = mod.default ?? mod;
    const hostProxy = makeHostProxy(params.id ?? exported?.id ?? 'worker');

    if (typeof exported?.create === 'function') {
      const ctx = buildWorldContext(params, exported);
      if (typeof exported.preflight === 'function') {
        await exported.preflight(ctx);
      }
      worldInstance = exported.create(ctx);
    } else if (typeof mod.createWorld === 'function') {
      worldInstance = mod.createWorld(hostProxy, params.cfg ?? {});
    } else if (typeof exported === 'function') {
      worldInstance = exported(hostProxy, params.cfg ?? {});
    } else {
      throw new Error(`Module "${params.modulePath}" does not export an API 6 WorldDefinition or createWorld()`);
    }

    await worldInstance.start(hostProxy);
    const rawTools = worldInstance.tools();
    toolMap = new Map(rawTools.map((t) => [t.name, t]));
    const envVars = typeof worldInstance.envPromptVars === 'function'
      ? await worldInstance.envPromptVars()
      : {};
    const envPromptTemplate = discoverEnvPromptTemplate(worldInstance, params.modulePath);

    sendResponse(id, {
      id: worldInstance.id,
      envVars: envVars === undefined ? {} : envVars,
      envPromptTemplate,
      tools: rawTools.map(({ name, description, parameters, tags }) => ({
        name,
        description: description ?? '',
        parameters: parameters ?? { type: 'object', properties: {} },
        tags: Array.isArray(tags) ? tags : ['read'],
      })),
    });
    return;
  }

  if (method === 'world/call') {
    const tool = toolMap.get(params.name);
    if (!tool) {
      sendError(id, -32601, `Unknown worker tool: ${params.name}`, { errorCode: 'ERR_UNKNOWN_TOOL' });
      return;
    }
    const callId = params.callId || String(id);
    const ac = new AbortController();
    activeCalls.set(callId, ac);
    try {
      const result = await tool.handler(params.args ?? {}, {
        role: 'world-operator',
        callId,
        signal: ac.signal,
        log: makeHostProxy(worldInstance?.id ?? 'worker').log,
      });
      sendResponse(id, { result });
    } finally {
      activeCalls.delete(callId);
    }
    return;
  }

  if (method === 'world/envPromptVars') {
    const envVars = typeof worldInstance?.envPromptVars === 'function'
      ? await worldInstance.envPromptVars()
      : {};
    sendResponse(id, { envVars });
    return;
  }

  if (method === 'world/stop') {
    for (const ac of activeCalls.values()) {
      ac.abort(new Error('WORLD_STOPPING'));
    }
    activeCalls.clear();
    if (worldInstance && typeof worldInstance.stop === 'function') {
      await worldInstance.stop();
    }
    worldInstance = null;
    toolMap.clear();
    sendResponse(id, { stopped: true });
    // taskkill /T needs a live root PID. The Windows host reaps us after the ACK.
    if (process.platform !== 'win32') setImmediate(() => process.exit(0));
    return;
  }

  sendError(id, -32601, `Unknown RPC method: ${String(method)}`);
}

async function dispatchMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return;

  if (msg.id === undefined) {
    // Notification
    if (msg.method === 'world/cancel') {
      const ac = activeCalls.get(msg.params?.callId);
      if (ac) ac.abort(new Error(msg.params?.reason || 'CANCELLED'));
    }
    return;
  }

  try {
    await handleRequest(msg);
  } catch (error) {
    sendError(
      msg.id,
      -32000,
      error instanceof Error ? error.message : String(error),
      error?.code ? { errorCode: error.code } : undefined,
    );
  }
}

if (useStdio) {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        void dispatchMessage(JSON.parse(line));
      } catch (error) {
        sendError(null, -32700, `Parse error: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  });
  process.stdin.on('end', () => {
    process.exit(0);
  });
} else {
  process.on('message', (msg) => {
    void dispatchMessage(msg);
  });
  process.on('disconnect', () => {
    process.exit(0);
  });
}
