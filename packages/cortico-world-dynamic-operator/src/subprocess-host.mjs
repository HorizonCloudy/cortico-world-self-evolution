import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DynamicWorldError, ERR } from './errors.mjs';

const WORKER_PATH = fileURLToPath(new URL('./subprocess-worker.mjs', import.meta.url));
const MAX_STDERR_LINES = 40;

export async function killProcessTree(proc, platform = process.platform, run = execFile) {
  const pid = proc?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (platform === 'win32') {
    if (proc.exitCode != null || proc.signalCode != null) return;
    const killed = await new Promise(resolve => {
      run('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 },
        error => resolve(!error));
    });
    if (!killed) proc.kill();
  } else {
    try { process.kill(-pid, 'SIGKILL'); }
    catch { if (proc.exitCode == null && proc.signalCode == null) proc.kill('SIGKILL'); }
  }
}

function appendLogRing(ring, chunk) {
  const lines = String(chunk ?? '').split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    ring.push(line);
    if (ring.length > MAX_STDERR_LINES) ring.shift();
  }
}

/**
 * Wraps an external API 6 ESM World module in an isolated child process.
 * Communicates via JSON-RPC 2.0 over Node IPC or stdio NDJSON, and reaps
 * the worker tree after shutdown or when the grace period expires.
 */
export function createSubprocessWorldFactory({
  id,
  label,
  summary = '',
  modulePath,
  envPromptTemplate = '',
  experienceCard = null,
  toolNames = [],
  protected: isProtected = false,
  transport = 'ipc',
  stopGraceMs = 1_500,
  cwd = undefined,
  env = undefined,
  dataDir = undefined,
  botDir = undefined,
  packageDir = undefined,
  repoRoot = undefined,
  timezone = undefined,
  secrets = undefined,
  onProcessExit = () => {},
} = {}) {
  if (!id || typeof id !== 'string') {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, 'Subprocess world factory requires a string id');
  }
  if (!modulePath || typeof modulePath !== 'string') {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Subprocess world "${id}" requires modulePath`);
  }
  if (transport !== 'ipc' && transport !== 'stdio') {
    throw new DynamicWorldError(ERR.INVALID_CONFIG, `Unsupported subprocess transport "${transport}" for "${id}"`);
  }

  return {
    id,
    label: label ?? id,
    summary,
    toolNames: [...toolNames],
    protected: isProtected === true,
    envPromptTemplate,
    experienceCard,
    create({ cfg }) {
      let child = null;
      let toolSpecs = [];
      let envVars = {};
      let resolvedEnvPromptTemplate = envPromptTemplate;
      let exitInfo = null;
      let exited, stopping, killing;
      let forced = false;
      const reap = () => (killing ??= killProcessTree(child));
      const stderrTail = [];
      const pending = new Map();

      const rejectAll = (reason) => {
        for (const [reqId, waiter] of pending.entries()) {
          pending.delete(reqId);
          waiter.reject(new DynamicWorldError(ERR.SUBPROCESS_ERROR, reason));
        }
      };

      const sendRaw = (frame) => {
        if (!child) {
          throw new DynamicWorldError(ERR.SUBPROCESS_ERROR, `Subprocess worker for "${id}" is not running`);
        }
        if (transport === 'stdio') {
          if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
            throw new DynamicWorldError(ERR.SUBPROCESS_ERROR, `Subprocess stdin for "${id}" is closed`);
          }
          child.stdin.write(`${JSON.stringify(frame)}\n`);
          return;
        }
        if (!child.connected) {
          throw new DynamicWorldError(ERR.SUBPROCESS_ERROR, `Subprocess IPC for "${id}" is disconnected`);
        }
        child.send(frame);
      };

      const rpc = (method, params = {}, signal = undefined) => new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason instanceof Error ? signal.reason : new DynamicWorldError(ERR.WORLD_UNMOUNTING, 'Call aborted'));
          return;
        }
        const reqId = randomUUID();
        const cleanupAbort = () => {
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          const waiter = pending.get(reqId);
          if (!waiter) return;
          pending.delete(reqId);
          cleanupAbort();
          try {
            sendRaw({
              jsonrpc: '2.0',
              method: 'world/cancel',
              params: { callId: params.callId ?? reqId, reason: String(signal.reason ?? 'aborted') },
            });
          } catch {
            // ignore notification failure if child already closed
          }
          reject(signal.reason instanceof Error
            ? signal.reason
            : new DynamicWorldError(ERR.WORLD_UNMOUNTING, `Subprocess call "${method}" aborted`));
        };

        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
        }

        pending.set(reqId, {
          resolve: (val) => { cleanupAbort(); resolve(val); },
          reject: (err) => { cleanupAbort(); reject(err); },
        });

        try {
          sendRaw({ jsonrpc: '2.0', id: reqId, method, params });
        } catch (err) {
          pending.delete(reqId);
          cleanupAbort();
          reject(err);
        }
      });

      const handleIncoming = (msg, host) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.jsonrpc !== '2.0') return;

        // Notification from worker
        if (msg.id === undefined && typeof msg.method === 'string') {
          if (msg.method === 'host/pushEvent') {
            void Promise.resolve(host.pushEvent(msg.params?.event, msg.params?.opts)).catch(() => {});
          } else if (msg.method === 'host/reportUsage') {
            host.reportUsage(msg.params?.usage, msg.params?.opts);
          } else if (msg.method === 'worker/log') {
            const lvl = msg.params?.level;
            if (typeof host.log?.[lvl] === 'function') {
              host.log[lvl](msg.params.message);
            }
          }
          return;
        }

        const waiter = msg.id ? pending.get(msg.id) : null;
        if (!waiter) return;
        pending.delete(msg.id);
        if (msg.error) {
          const errCode = msg.error.data?.errorCode ?? ERR.SUBPROCESS_ERROR;
          waiter.reject(new DynamicWorldError(errCode, msg.error.message ?? 'Subprocess worker error'));
        } else {
          waiter.resolve(msg.result);
        }
      };

      const instance = {
        id,
        get envPromptTemplate() {
          return resolvedEnvPromptTemplate;
        },
        get pid() {
          return child?.pid ?? null;
        },
        get lastExitInfo() {
          return exitInfo;
        },
        envPromptVars: () => envVars,
        tools: () => toolSpecs.map((spec) => ({
          ...spec,
          handler: async (args, ctx) => {
            ctx?.signal?.throwIfAborted?.();
            const callId = ctx?.callId || randomUUID();
            const out = await rpc('world/call', { callId, name: spec.name, args }, ctx?.signal);
            return out?.result;
          },
        })),
        async start(host) {
          if (child) throw new DynamicWorldError(ERR.SUBPROCESS_ERROR, `Worker "${id}" already started`);
          stopping = killing = null;
          forced = false;
          stderrTail.length = 0;
          exitInfo = null;
          const workerFlag = transport === 'stdio' ? '--stdio' : '--ipc';
          const stdio = transport === 'stdio'
            ? ['pipe', 'pipe', 'pipe']
            : ['ignore', 'pipe', 'pipe', 'ipc'];

          const proc = spawn(process.execPath, [WORKER_PATH, workerFlag], {
            detached: process.platform !== 'win32',
            windowsHide: true,
            stdio,
            cwd: cwd || process.cwd(),
            env: env ? { ...process.env, ...env } : process.env,
          });
          child = proc;
          const closed = Promise.withResolvers();
          exited = closed.promise;
          const onError = error => rejectAll(`Worker "${id}": ${error.message}`);
          proc.on('error', onError);
          proc.stdin?.on('error', onError);
          proc.once('close', closed.resolve); // also emitted when spawn fails without exit

          if (transport === 'stdio') {
            let stdoutBuf = '';
            proc.stdout.setEncoding('utf8');
            proc.stdout.on('data', (chunk) => {
              stdoutBuf += chunk;
              let idx;
              while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
                const line = stdoutBuf.slice(0, idx).trim();
                stdoutBuf = stdoutBuf.slice(idx + 1);
                if (!line) continue;
                try {
                  handleIncoming(JSON.parse(line), host);
                } catch (err) {
                  appendLogRing(stderrTail, `Malformed worker stdout frame: ${err instanceof Error ? err.message : String(err)}`);
                }
              }
            });
          } else {
            proc.stdout?.setEncoding('utf8');
            proc.stdout?.on('data', (chunk) => appendLogRing(stderrTail, chunk));
            proc.on('message', (msg) => handleIncoming(msg, host));
          }

          proc.stderr?.setEncoding('utf8');
          proc.stderr?.on('data', (chunk) => appendLogRing(stderrTail, chunk));

          proc.once('exit', (code, signal) => {
            const detail = stderrTail.length ? `; stderr: ${stderrTail.slice(-5).join(' | ')}` : '';
            rejectAll(`Worker "${id}" exited (code=${code}, signal=${signal})${detail}`);
            exitInfo = {
              id,
              pid: proc.pid ?? null,
              pgid: process.platform !== 'win32' ? (proc.pid ?? null) : null,
              code,
              signal,
              killedByGroup: forced,
            };
            closed.resolve();
            onProcessExit(exitInfo);
          });

          try {
            const ready = await rpc('world/init', {
              id,
              modulePath,
              cfg,
              dataDir,
              botDir,
              packageDir,
              repoRoot,
              timezone,
              secrets,
            });
            toolSpecs = Array.isArray(ready?.tools) ? ready.tools : [];
            envVars = ready?.envVars ?? {};
            if (!resolvedEnvPromptTemplate && ready?.envPromptTemplate) {
              resolvedEnvPromptTemplate = ready.envPromptTemplate;
            }
          } catch (error) {
            await instance.stop();
            throw error;
          }
        },
        async forceStop() {
          if (!child) return;
          forced = true;
          await reap();
          await exited;
          await stopping;
        },
        stop() {
          if (stopping) return stopping;
          const proc = child;
          if (!proc) return Promise.resolve();
          stopping = (async () => {
            let timer;
            try {
              if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
                // On Windows the worker waits after its ACK so taskkill can still find descendants.
                const ack = rpc('world/stop');
                const graceful = process.platform === 'win32' ? ack : ack.then(() => exited);
                await Promise.race([
                  graceful.catch(() => { if (!exitInfo) forced = true; }),
                  exited,
                  new Promise(resolve => {
                    timer = setTimeout(() => { forced = true; resolve(); }, stopGraceMs);
                    timer.unref();
                  }),
                ]);
              }
              clearTimeout(timer);
              await reap();
              await exited;
            } finally {
              clearTimeout(timer);
              rejectAll(`Worker "${id}" stopped`);
              proc.stdin?.destroy();
              proc.stdout?.destroy();
              proc.stderr?.destroy();
              if (proc.connected) proc.disconnect();
              child = null;
            }
          })();
          return stopping;
        },
      };

      return instance;
    },
  };
}
