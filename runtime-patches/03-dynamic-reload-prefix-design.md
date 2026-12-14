# Dynamic System Prefix Reload (`POST /api/session/reload-prefix`) Design & Minimal Integration Guide

## 1. Problem Statement

When a Cortico World's `ENV_PROMPT.md`, `envPromptVars()`, World visibility, or persona `systemSegments` change at runtime, an already-active conversation session still holds the old leading `system` record(s) in `core.session.records`. Restarting the process drops in-memory state and interrupts active background streams; clearing the session wipes conversation history.

Cortico solves this without restarting or clearing history by rebuilding **only the leading `system` segment(s)** at a safe turn boundary while keeping all subsequent `user`, `assistant`, and tool records intact.

## 2. Reference Architecture (Observed in Cortico Core)

### Layer 1: Core Loop Safe-Boundary Maintenance (`src/core/loop.ts`)

1. **`MainLoop.reloadSystemPrefix(): Promise<void>`**
   - Captures `generation = this.generation` and guards against stale loop generations (`if (!this.active(generation)) return Promise.resolve()`).
   - Coalesces concurrent callers via `this.prefixReloadPromise`.
   - Waits on `this.safeBoundary()`:
     - If `!this.processingBatch`, resolves immediately.
     - If a batch is currently running, pushes a resolver into `this.releaseAtBoundary`, which `flushBoundaryMaintenance()` releases at the end of the batch.
   - Runs `this.enqueueMaintenance(() => this.performSystemPrefixReload(generation), generation)`.

2. **`MainLoop.performSystemPrefixReload(generation)`**
   ```ts
   private async performSystemPrefixReload(generation: number): Promise<void> {
     const { session, log } = this.d;
     const sysMsg = await this.buildSystem();
     if (!this.active(generation)) return;
     const snapshot = [...session.records];
     let tailStart = 0;
     while (tailStart < snapshot.length && hasRole(snapshot[tailStart], 'system')) tailStart++;
     session.reset([sysMsg, ...snapshot.slice(tailStart)]);
     this.d.transcript?.boundary('prefix-reload', { keptMessages: snapshot.length - tailStart });
     log.emit('warn', 'session system prefix reloaded', {
       event: 'prefix-reload',
       data: { keptMessages: snapshot.length - tailStart },
     });
   }
   ```

### Layer 2: Bot Control Wiring (`src/bot.ts`)

Expose a `sessionControl.reloadPrefix(language)` dependency to the web server:

```ts
sessionControl: {
  reloadPrefix: async (language) => {
    await core.loop.reloadSystemPrefix();
    return botText(language).visibility.prefixReloaded(
      Math.max(0, core.session.records.length - 1),
    );
  },
},
```

### Layer 3: HTTP Control Endpoint (`src/web/server.ts`)

Expose `POST /api/session/reload-prefix`:

```ts
app.post('/api/session/reload-prefix', (req: Request, res: Response) => {
  void (async () => {
    const src = this.deps.sessionControl;
    if (!src) {
      res.status(503).json({ error: serverText(this.languageOf(req)).prefixReloadUnavailable });
      return;
    }
    try {
      const result = await src.reloadPrefix(this.languageOf(req));
      this.deps.log.warn('session system prefix reloaded (manual)');
      res.json({ ok: true, result });
    } catch (err) {
      this.deps.log.error('failed to reload session system prefix', { error: String(err) });
      if (!res.headersSent) res.status(500).json({ error: String(err) });
    }
  })();
});
```

### Layer 4: Web UI Drift Detection & Trigger (`src/web/client/features/worlds/index.ts`)

- After `POST /api/worlds/visibility`, if `out.driftedWorlds?.length` is non-empty, the client automatically calls `POST /api/session/reload-prefix`.
- When prefix drift is detected in the page header (`page.prefixDrifted`), a one-click `reloadPrefix` button lets the operator apply updated `ENV_PROMPT.md` / visibility changes immediately.

## 3. Synergy with Self Evolution & Peer Stream

- **`cortico-world-self-evolution`**: When switching model providers (e.g. fenced-wire gateway vs native provider) or changing `workspace.root`, calling `POST /api/session/reload-prefix` immediately re-renders `ENV_PROMPT.md` (`workspace.root` and `workspace.syntaxHint`) without breaking long-running `systemd-service` background jobs or active REPL sessions.
- **`cortico-world-peer-stream`**: Note that `peer.activeTask` / `peer.epoch` are also delivered inside each wake event (`[主脑指令 kind=... task=... hop=...]`); `reload-prefix` updates the static/semi-static `ENV_PROMPT.md` header cleanly without wiping task history.

## 4. Operational Notes & Rollback

1. **Prompt-cache trade-off**: Replacing the leading `system` record invalidates KV/prompt-prefix cache once at the reload boundary. Trigger it on configuration/visibility/provider switches, not per-turn.
2. **Batch safety**: Never call `session.reset(...)` directly from an HTTP handler; always route through `safeBoundary()` + `enqueueMaintenance()` so an active tool round is never split.
3. **Rollback**: Removing the `POST /api/session/reload-prefix` route and `sessionControl.reloadPrefix` restores standard session behavior (requiring `/clear` or process restart for prefix changes to take effect).
