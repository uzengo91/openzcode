// Unified CommandInbox: single serialized write path for all session mutations.
// Handles validation, commandId idempotency, CAS (baseRevision/baseLogEpoch),
// queueing during running/compacting turns, autoDrain, priority sendQueuedNow,
// serialized compact, unified pendingInteractions (permission/question/plan),
// stop/delete cleanup, and goal persistence into ProductProjection.
"use strict";

const crypto = require("node:crypto");
const {
  COMMAND_TYPES,
  validateCommandEnvelope,
  createAck,
  normalizeMode,
  normalizeEffort,
  workspaceKey,
} = require("../shared-ref");
const { messagesToProjectionItems } = require("./projection-store");
const { GoalRunner, isGoalActive } = require("./goal-runner");

const DEFAULT_MAX_SEEN_COMMANDS = 2000;
const DEFAULT_INTERACTION_TIMEOUT_MS = 600000;

function newId(prefix) {
  return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
}

class CommandInbox {
  constructor({
    storage,
    projectionStore,
    getConfig,
    getProvider,
    resolveWorkspace,
    runTurn,
    runCompact,
    emitEvent,
    loadSessionMeta = null,
    saveSessionMeta = null,
    deleteSessionMeta = null,
    goalRunner = null,
    checkpointStore = null,
    maxSeenCommands = DEFAULT_MAX_SEEN_COMMANDS,
    defaultInteractionTimeoutMs = DEFAULT_INTERACTION_TIMEOUT_MS,
  }) {
    this.storage = storage;
    this.projectionStore = projectionStore;
    this.getConfig = getConfig;
    this.getProvider = getProvider;
    this.resolveWorkspace = resolveWorkspace || ((w) => w);
    this.runTurn = runTurn;
    this.runCompact = runCompact;
    this.emitEvent = emitEvent || (() => {});
    this.loadSessionMeta = loadSessionMeta;
    this.saveSessionMeta = saveSessionMeta;
    this.deleteSessionMeta = deleteSessionMeta;
    this.goalRunner = goalRunner || new GoalRunner();
    this.checkpointStore = checkpointStore || null;
    this.maxSeenCommands = maxSeenCommands;
    this.defaultInteractionTimeoutMs = defaultInteractionTimeoutMs;

    // sessionId -> runtime state
    this.states = new Map();
    // commandId -> ack (bounded FIFO for idempotency)
    this.seenCommands = new Map();
    // queueKey -> Promise (per-session serial execution chain)
    this.chains = new Map();
  }

  _recordSeen(commandId, ack) {
    if (!commandId) return;
    if (this.seenCommands.has(commandId)) {
      this.seenCommands.delete(commandId);
    }
    this.seenCommands.set(commandId, ack);
    while (this.seenCommands.size > this.maxSeenCommands) {
      const oldestKey = this.seenCommands.keys().next().value;
      this.seenCommands.delete(oldestKey);
    }
  }

  _getOrCreateState(session) {
    let st = this.states.get(session.id);
    if (st) return st;

    const cfg = this.getConfig ? this.getConfig() : {};
    const persisted = this.loadSessionMeta ? (this.loadSessionMeta(session.id) || {}) : {};
    const mode = normalizeMode(persisted.mode || cfg.permissionMode) || "ask";
    const effort = normalizeEffort(persisted.effort || cfg.effort) || "high";
    const autoDrain = persisted.autoDrain !== undefined ? !!persisted.autoDrain : true;
    const goal = persisted.goal !== undefined ? persisted.goal : null;
    const providerId = persisted.providerId !== undefined ? persisted.providerId : null;
    const model = persisted.model !== undefined ? persisted.model : (session.model || null);

    st = {
      sessionId: session.id,
      workspace: session.workspace,
      wsKey: workspaceKey(session.workspace),
      running: false,
      starting: false,
      compacting: false,
      stopRequested: false,
      interruptForPriority: false,
      priorityItem: null,
      abort: null,
      activePromise: null,
      queue: [],
      autoDrain,
      mode,
      effort,
      providerId,
      model,
      goal,
      alwaysAllowed: new Set(),
      plan: { active: mode === "plan", text: "", pendingApproval: null },
      pendingInteractions: new Map(), // id -> { id, kind, payload, resolve, reject, timer, cleanupAbort, onAbort }
    };
    this.states.set(session.id, st);

    if (!this.projectionStore.hasSession(session.id)) {
      const msgs = this.storage.getMessages(session.id);
      const todos = this.storage.getTodos(session.id);
      this.projectionStore.initSession({
        sessionId: session.id,
        workspace: session.workspace,
        title: session.title || "新会话",
        model,
        providerId,
        mode,
        effort,
        goal,
        autoDrain,
        items: messagesToProjectionItems(msgs),
        todos,
      });
    }
    return st;
  }

  hydrateSession(sessionId) {
    const session = this.storage.getSession(sessionId);
    if (!session) return null;
    const st = this._getOrCreateState(session);
    const msgs = this.storage.getMessages(sessionId);
    const todos = this.storage.getTodos(sessionId);
    return {
      sessionId: session.id,
      workspace: session.workspace,
      title: session.title || "新会话",
      model: st.model,
      providerId: st.providerId,
      mode: st.mode,
      effort: st.effort,
      goal: st.goal,
      autoDrain: st.autoDrain,
      items: messagesToProjectionItems(msgs),
      todos,
      queue: st.queue.map((q) => ({ ...q })),
      pendingInteractions: [...st.pendingInteractions.values()].map((x) => ({
        id: x.id,
        kind: x.kind,
        ...x.payload,
      })),
    };
  }

  _persistMeta(st) {
    if (!this.saveSessionMeta) return;
    this.saveSessionMeta(st.sessionId, {
      mode: st.mode,
      effort: st.effort,
      autoDrain: st.autoDrain,
      goal: st.goal,
      providerId: st.providerId,
      model: st.model,
    });
  }

  getRuntimeState(sessionId) {
    const session = this.storage.getSession(sessionId);
    if (!session) return null;
    return this._getOrCreateState(session);
  }

  isSessionRunning(sessionId) {
    const st = this.states.get(sessionId);
    return !!(st && (st.running || st.starting));
  }

  isSessionCompacting(sessionId) {
    const st = this.states.get(sessionId);
    return !!(st && st.compacting);
  }

  findInteractionSession(interactionId) {
    for (const [sessionId, st] of this.states.entries()) {
      if (st.pendingInteractions.has(interactionId)) return sessionId;
    }
    return null;
  }

  _recomputePhase(st, fallback = null) {
    if (st.compacting) return "compacting";
    if (st.pendingInteractions.size > 0) return "waiting_interaction";
    if (st.running || st.starting) return "running";
    return fallback || "idle";
  }

  _publicQueue(st) {
    return st.queue.map((item) => ({
      id: item.id,
      text: item.text,
      attachments: item.attachments || undefined,
      providerId: item.providerId || null,
      model: item.model || null,
      mode: item.mode || null,
      effort: item.effort || null,
      commandId: item.commandId || null,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt || item.createdAt,
    }));
  }

  registerInteraction(sessionId, {
    id,
    kind,
    payload = {},
    timeoutMs = this.defaultInteractionTimeoutMs,
    signal,
    onResolve,
    onTimeout,
    onAbort,
  }) {
    const session = this.storage.getSession(sessionId);
    if (!session) {
      throw new Error(`会话不存在: ${sessionId}`);
    }
    const st = this._getOrCreateState(session);
    const interactionId = id || newId(kind === "question" ? "q" : kind === "plan" ? "plan" : "perm");

    // If signal is already aborted, abort immediately without registering or creating timers.
    if (signal?.aborted) {
      if (onAbort) onAbort(signal.reason || new Error("已停止"));
      return null;
    }

    const cleanup = () => {
      const entry = st.pendingInteractions.get(interactionId);
      if (!entry) return null;
      st.pendingInteractions.delete(interactionId);
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      if (entry.cleanupAbort) {
        entry.cleanupAbort();
        entry.cleanupAbort = null;
      }
      if (kind === "plan" && st.plan.pendingApproval?.id === interactionId) {
        st.plan.pendingApproval = null;
      }
      return entry;
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          const entry = cleanup();
          if (!entry) return;
          this.projectionStore.commitDelta(sessionId, [
            { op: "interaction_remove", id: interactionId },
            { op: "phase", phase: this._recomputePhase(st) },
          ]);
          if (entry.onTimeout) entry.onTimeout();
        }, timeoutMs)
      : null;
    if (timer && typeof timer.unref === "function") timer.unref();

    let cleanupAbort = null;
    if (signal) {
      const abortListener = () => {
        const entry = cleanup();
        if (!entry) return;
        this.projectionStore.commitDelta(sessionId, [
          { op: "interaction_remove", id: interactionId },
          { op: "phase", phase: this._recomputePhase(st) },
        ]);
        if (entry.onAbort) entry.onAbort(signal.reason || new Error("已停止"));
      };
      signal.addEventListener("abort", abortListener, { once: true });
      cleanupAbort = () => {
        try { signal.removeEventListener("abort", abortListener); } catch {}
      };
    }

    const entry = {
      id: interactionId,
      kind,
      payload,
      timer,
      cleanupAbort,
      onResolve,
      onTimeout,
      onAbort,
      resolve: (resolution) => {
        const active = cleanup();
        if (!active) return false;
        this.projectionStore.commitDelta(sessionId, [
          { op: "interaction_remove", id: interactionId },
          { op: "phase", phase: this._recomputePhase(st) },
        ], { sourceCommandId: resolution?.sourceCommandId });
        if (active.onResolve) active.onResolve(resolution);
        return true;
      },
      abort: (reason) => {
        const active = cleanup();
        if (!active) return false;
        this.projectionStore.commitDelta(sessionId, [
          { op: "interaction_remove", id: interactionId },
          { op: "phase", phase: this._recomputePhase(st) },
        ], { sourceCommandId: reason?.sourceCommandId });
        if (active.onAbort) active.onAbort(reason);
        return true;
      },
    };

    st.pendingInteractions.set(interactionId, entry);
    if (kind === "plan") {
      st.plan.pendingApproval = { id: interactionId, planText: payload.plan || "" };
    }

    this.projectionStore.commitDelta(sessionId, [
      {
        op: "interaction_upsert",
        interaction: {
          id: interactionId,
          kind,
          ...payload,
          createdAt: Date.now(),
        },
      },
      { op: "phase", phase: "waiting_interaction" },
    ]);

    return entry;
  }

  _clearAllInteractions(st, reason, sourceCommandId) {
    const entries = [...st.pendingInteractions.values()];
    if (entries.length === 0) return 0;
    const ops = [];
    for (const entry of entries) {
      st.pendingInteractions.delete(entry.id);
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      if (entry.cleanupAbort) {
        entry.cleanupAbort();
        entry.cleanupAbort = null;
      }
      if (entry.kind === "plan" && st.plan.pendingApproval?.id === entry.id) {
        st.plan.pendingApproval = null;
      }
      ops.push({ op: "interaction_remove", id: entry.id });
      if (entry.onAbort) {
        try { entry.onAbort(reason); } catch {}
      }
    }
    ops.push({ op: "phase", phase: this._recomputePhase(st) });
    this.projectionStore.commitDelta(st.sessionId, ops, { sourceCommandId });
    return entries.length;
  }

  _ack(commandId, status, extra = {}) {
    return createAck({
      commandId,
      status,
      reason: extra.reason,
      revision: extra.revision,
      logEpoch: extra.logEpoch,
      sessionId: extra.sessionId,
    });
  }

  _metaFor(sessionId) {
    return this.projectionStore.getSessionMeta(sessionId) || {};
  }

  _enqueueChain(key, fn) {
    const prev = this.chains.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.chains.set(key, next);
    next.finally(() => {
      if (this.chains.get(key) === next) {
        this.chains.delete(key);
      }
    });
    return next;
  }

  /**
   * Dispatch a v2.0 command envelope. Always resolves to an ACK object.
   */
  async dispatch(rawEnvelope) {
    const { ack } = await this.dispatchWithMeta(rawEnvelope);
    return ack;
  }

  /**
   * Same as dispatch(), but also returns internal metadata such as `turnPromise`
   * and `data` (used by legacy RPC adapters and the automation scheduler).
   */
  async dispatchWithMeta(rawEnvelope) {
    const validation = validateCommandEnvelope(rawEnvelope);
    if (!validation.ok) {
      const safeCmdId =
        rawEnvelope && typeof rawEnvelope.commandId === "string" && rawEnvelope.commandId.trim()
          ? rawEnvelope.commandId.trim()
          : "invalid";
      return {
        ack: this._ack(safeCmdId, "rejected", { reason: validation.error }),
      };
    }

    const cmd = validation.value;
    if (this.seenCommands.has(cmd.commandId)) {
      const prev = this.seenCommands.get(cmd.commandId);
      return {
        ack: this._ack(cmd.commandId, "duplicate", {
          reason: "commandId already processed",
          sessionId: prev.sessionId,
          revision: prev.revision,
          logEpoch: prev.logEpoch,
        }),
      };
    }

    const chainKey = cmd.type === COMMAND_TYPES.CREATE_SESSION ? "__create__" : cmd.sessionId;
    return this._enqueueChain(chainKey, async () => {
      // Double-check duplicate inside the serialized chain.
      if (this.seenCommands.has(cmd.commandId)) {
        const prev = this.seenCommands.get(cmd.commandId);
        return {
          ack: this._ack(cmd.commandId, "duplicate", {
            reason: "commandId already processed",
            sessionId: prev.sessionId,
            revision: prev.revision,
            logEpoch: prev.logEpoch,
          }),
        };
      }

      let outcome;
      try {
        outcome = await this._execute(cmd);
      } catch (err) {
        const meta = cmd.sessionId ? this._metaFor(cmd.sessionId) : {};
        outcome = {
          ack: this._ack(cmd.commandId, "failed", {
            reason: err?.message || String(err),
            sessionId: cmd.sessionId || undefined,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }
      this._recordSeen(cmd.commandId, outcome.ack);
      return outcome;
    });
  }

  _checkCas(cmd, sessionId) {
    if (cmd.baseRevision === undefined && cmd.baseLogEpoch === undefined) return null;
    const meta = this._metaFor(sessionId);
    if (cmd.baseLogEpoch !== undefined && cmd.baseLogEpoch !== meta.logEpoch) {
      return this._ack(cmd.commandId, "stale", {
        reason: `logEpoch mismatch (expected ${meta.logEpoch}, got ${cmd.baseLogEpoch})`,
        sessionId,
        revision: meta.revision,
        logEpoch: meta.logEpoch,
      });
    }
    if (cmd.baseRevision !== undefined && cmd.baseRevision !== meta.revision) {
      return this._ack(cmd.commandId, "stale", {
        reason: `revision mismatch (expected ${meta.revision}, got ${cmd.baseRevision})`,
        sessionId,
        revision: meta.revision,
        logEpoch: meta.logEpoch,
      });
    }
    return null;
  }

  _extractLastAssistantText(sessionId) {
    try {
      const msgs = this.storage.getMessages(sessionId);
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === "assistant") {
          const text = (msgs[i].parts || [])
            .filter((part) => part && part.type === "text" && typeof part.text === "string")
            .map((part) => part.text)
            .join("");
          if (text) return text;
        }
      }
    } catch {}
    return "";
  }

  _applyGoalUpdate(st, rawGoal, sourceCommandId) {
    const norm = this.goalRunner.normalizeGoal(rawGoal, st.goal);
    if (!norm.ok) return norm;
    st.goal = norm.goal;
    this._persistMeta(st);
    this.projectionStore.commitDelta(st.sessionId, [
      { op: "goal_set", goal: st.goal },
    ], { sourceCommandId });
    this.emitEvent(st.sessionId, { type: "goal_updated", goal: st.goal });
    return norm;
  }

  _startTurn(st, item, { sourceCommandId } = {}) {
    // SYNCHRONOUS reservation BEFORE any await eliminates launchTurn TOCTOU races.
    const abort = new AbortController();
    st.running = true;
    st.starting = true;
    st.stopRequested = false;
    st.interruptForPriority = false;
    st.abort = abort;

    const effectiveMode = normalizeMode(item.mode || st.mode) || st.mode;
    const effectiveEffort = normalizeEffort(item.effort || st.effort) || st.effort;
    const explicitProviderId = item.providerId || null;
    const model = item.model || null;

    this.projectionStore.commitDelta(st.sessionId, [
      { op: "phase", phase: "running" },
      { op: "error_set", error: null },
      { op: "live_text_reset", text: "" },
    ], { sourceCommandId });

    const baseCfg = this.getConfig ? this.getConfig() : {};
    const cfg = {
      ...baseCfg,
      permissionMode: effectiveMode,
      effort: effectiveEffort,
    };

    const baseProvider = this.getProvider
      ? (explicitProviderId
          ? this.getProvider(explicitProviderId)
          : ((st.providerId ? this.getProvider(st.providerId) : null) || this.getProvider(null)))
      : null;
    const provider = baseProvider && model ? { ...baseProvider, model } : baseProvider;

    const turnPromise = Promise.resolve()
      .then(async () => {
        const session = this.storage.getSession(st.sessionId);
        if (!session) {
          return { ok: false, aborted: true, error: "会话已删除" };
        }
        const turnResult = await this.runTurn({
          session,
          userText: item.text,
          attachments: item.attachments,
          provider,
          config: cfg,
          runtimeState: st,
          signal: abort.signal,
          sourceCommandId,
          markStarted: () => {
            st.starting = false;
          },
        });

        // Evaluate active GoalRunner state after a normal turn completion.
        if (
          turnResult &&
          turnResult.ok &&
          !turnResult.aborted &&
          !abort.signal.aborted &&
          !st.stopRequested &&
          !st.interruptForPriority &&
          this.states.has(st.sessionId) &&
          isGoalActive(st.goal)
        ) {
          const goalRef = st.goal;
          const assistantText = typeof turnResult.assistantText === "string"
            ? turnResult.assistantText
            : this._extractLastAssistantText(st.sessionId);
          this.emitEvent(st.sessionId, { type: "goal_verifying", goal: goalRef });
          const evalRes = await this.goalRunner.evaluateAfterTurn({
            goal: goalRef,
            turnResult,
            assistantText,
            workspace: st.workspace,
            mode: effectiveMode,
            sandboxConfig: cfg,
            signal: abort.signal,
          });

          // Guard against concurrent stop/pause/clear/update during verification.
          if (
            evalRes.action !== "none" &&
            !abort.signal.aborted &&
            !st.stopRequested &&
            !st.interruptForPriority &&
            this.states.has(st.sessionId) &&
            st.goal === goalRef
          ) {
            st.goal = evalRes.goal;
            this._persistMeta(st);
            this.projectionStore.commitDelta(st.sessionId, [
              { op: "goal_set", goal: st.goal },
            ], { sourceCommandId });
            this.emitEvent(st.sessionId, {
              type: "goal_updated",
              goal: st.goal,
              action: evalRes.action,
              verification: evalRes.verification,
            });
            if (evalRes.action === "continue" && evalRes.nextPrompt) {
              const contItem = {
                id: newId("qi"),
                text: evalRes.nextPrompt,
                providerId: item.providerId || null,
                model: item.model || null,
                mode: item.mode || null,
                effort: item.effort || null,
                commandId: newId("goal"),
                isGoalContinuation: true,
                createdAt: Date.now(),
              };
              st.queue.unshift(contItem);
              this.projectionStore.commitDelta(st.sessionId, [
                { op: "queue_set", queue: this._publicQueue(st) },
              ], { sourceCommandId: contItem.commandId });
            }
          }
        }

        return turnResult;
      })
      .catch((err) => {
        const aborted = err?.name === "AbortError" || abort.signal.aborted;
        return { ok: false, aborted, error: err?.message || String(err) };
      })
      .finally(() => {
        const wasStopped = st.stopRequested;
        const priority = st.priorityItem;
        const interruptedForPriority = st.interruptForPriority;

        st.running = false;
        st.starting = false;
        st.interruptForPriority = false;
        if (st.abort === abort) st.abort = null;
        if (st.activePromise === turnPromise) st.activePromise = null;
        // Clear any leftover interactions owned by the finished turn (defensive).
        this._clearAllInteractions(st, new Error("回合已结束"));

        // Do not auto-drain if session was deleted or explicitly stopped.
        if (!this.states.has(st.sessionId) || !this.storage.getSession(st.sessionId)) return;
        if (wasStopped) return;

        if (interruptedForPriority && priority) {
          st.priorityItem = null;
          this._startTurn(st, priority, { sourceCommandId: priority.commandId });
          return;
        }
        if (st.autoDrain && st.queue.length > 0 && !st.compacting) {
          const nextItem = st.queue.shift();
          this.projectionStore.commitDelta(st.sessionId, [
            { op: "queue_set", queue: this._publicQueue(st) },
          ], { sourceCommandId: nextItem.commandId });
          this._startTurn(st, nextItem, { sourceCommandId: nextItem.commandId });
        }
      });

    st.activePromise = turnPromise;
    return turnPromise;
  }

  _drainIfIdle(st, sourceCommandId) {
    if (st.running || st.compacting || st.stopRequested) return null;
    if (st.priorityItem) {
      const item = st.priorityItem;
      st.priorityItem = null;
      return this._startTurn(st, item, { sourceCommandId: item.commandId || sourceCommandId });
    }
    if (st.autoDrain && st.queue.length > 0) {
      const nextItem = st.queue.shift();
      this.projectionStore.commitDelta(st.sessionId, [
        { op: "queue_set", queue: this._publicQueue(st) },
      ], { sourceCommandId: nextItem.commandId || sourceCommandId });
      return this._startTurn(st, nextItem, { sourceCommandId: nextItem.commandId || sourceCommandId });
    }
    return null;
  }

  async _execute(cmd) {
    const p = cmd.payload || {};

    if (cmd.type === COMMAND_TYPES.CREATE_SESSION) {
      const cfg = this.getConfig ? this.getConfig() : {};
      let rawWorkspace = p.workspace;
      if (typeof p.workspaceScope === "string" && p.workspaceScope.trim()) {
        rawWorkspace = p.workspaceScope.trim();
      } else if (
        p.workspaceScope &&
        typeof p.workspaceScope === "object" &&
        typeof p.workspaceScope.workspacePath === "string" &&
        p.workspaceScope.workspacePath.trim()
      ) {
        rawWorkspace = p.workspaceScope.workspacePath.trim();
      }
      const ws = this.resolveWorkspace(rawWorkspace);
      const mode = normalizeMode(p.mode || cfg.permissionMode) || "ask";
      const effort = normalizeEffort(p.effort || cfg.effort) || "high";
      const defaultProv = this.getProvider ? this.getProvider(p.providerId || null) : null;
      const model = p.model !== undefined ? p.model : (defaultProv?.model || null);
      const providerId = p.providerId !== undefined ? p.providerId : (defaultProv?.id || null);

      const session = this.storage.createSession({
        title: p.title || "新会话",
        workspace: ws,
        model,
      });
      const st = this._getOrCreateState(session);
      st.mode = mode;
      st.effort = effort;
      st.plan.active = mode === "plan";
      st.providerId = providerId;
      st.model = model;
      this._persistMeta(st);

      this.projectionStore.commitDelta(session.id, [
        { op: "config_set", mode, effort, providerId, model },
      ], { sourceCommandId: cmd.commandId });
      this.projectionStore.publishSessionsIndex(st.wsKey, { sourceCommandId: cmd.commandId });

      const meta = this._metaFor(session.id);
      return {
        ack: this._ack(cmd.commandId, "accepted", {
          sessionId: session.id,
          revision: meta.revision,
          logEpoch: meta.logEpoch,
        }),
        data: { session },
      };
    }

    const session = this.storage.getSession(cmd.sessionId);
    if (!session) {
      return {
        ack: this._ack(cmd.commandId, "rejected", {
          sessionId: cmd.sessionId,
          reason: `会话不存在: ${cmd.sessionId}`,
        }),
      };
    }

    const st = this._getOrCreateState(session);
    const casErr = this._checkCas(cmd, session.id);
    if (casErr) return { ack: casErr };

    switch (cmd.type) {
      case COMMAND_TYPES.SEND_TEXT: {
        const configOps = [];
        if (p.mode !== undefined) {
          const mode = normalizeMode(p.mode);
          if (mode && mode !== st.mode) {
            st.mode = mode;
            st.plan.active = mode === "plan";
            configOps.push({ op: "config_set", mode });
          }
        }
        if (p.effort !== undefined) {
          const effort = normalizeEffort(p.effort);
          if (effort && effort !== st.effort) {
            st.effort = effort;
            configOps.push({ op: "config_set", effort });
          }
        }
        if (configOps.length) {
          this._persistMeta(st);
          this.projectionStore.commitDelta(session.id, configOps, { sourceCommandId: cmd.commandId });
        }

        let trimmedText = String(p.text ?? "").trim();
        const goalCmd = this.goalRunner.parseCommand(trimmedText);
        if (goalCmd) {
          if (goalCmd.action === "status") {
            const meta = this._metaFor(session.id);
            const reason = st.goal
              ? `当前目标 [${st.goal.status}]: ${st.goal.text} (${st.goal.currentRound}/${st.goal.maxRounds})`
              : "当前未设置目标";
            return {
              ack: this._ack(cmd.commandId, "accepted", {
                reason,
                sessionId: session.id,
                revision: meta.revision,
                logEpoch: meta.logEpoch,
              }),
              data: { goal: st.goal },
            };
          }
          const updated = this._applyGoalUpdate(st, goalCmd.goalPayload, cmd.commandId);
          if (!updated.ok) {
            const meta = this._metaFor(session.id);
            return {
              ack: this._ack(cmd.commandId, "rejected", {
                reason: updated.error,
                sessionId: session.id,
                revision: meta.revision,
                logEpoch: meta.logEpoch,
              }),
            };
          }
          if (goalCmd.action === "pause" || goalCmd.action === "resume" || goalCmd.action === "clear") {
            const meta = this._metaFor(session.id);
            return {
              ack: this._ack(cmd.commandId, "accepted", {
                reason: goalCmd.action === "clear" ? "goal cleared" : `goal ${goalCmd.action}`,
                sessionId: session.id,
                revision: meta.revision,
                logEpoch: meta.logEpoch,
              }),
              data: { goal: st.goal },
            };
          }
          if (goalCmd.action === "set") {
            trimmedText = goalCmd.goalPayload.text;
          }
        }

        const item = {
          id: newId("qi"),
          text: trimmedText,
          attachments: Array.isArray(p.attachments) ? p.attachments : undefined,
          providerId: p.providerId || null,
          model: p.model || null,
          mode: p.mode || null,
          effort: p.effort || null,
          commandId: cmd.commandId,
          createdAt: Date.now(),
        };

        if (st.running || st.starting || st.compacting) {
          st.queue.push(item);
          this.projectionStore.commitDelta(session.id, [
            { op: "queue_set", queue: this._publicQueue(st) },
          ], { sourceCommandId: cmd.commandId });
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "accepted", {
              reason: "queued",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
            data: { queued: true, queueItem: item },
          };
        }

        const turnPromise = this._startTurn(st, item, { sourceCommandId: cmd.commandId });
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
          data: { queued: false },
          turnPromise,
        };
      }

      case COMMAND_TYPES.RENAME_SESSION: {
        const title = p.title.trim();
        if (session.title === title) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "noop", {
              reason: "title unchanged",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        this.storage.touchSession(session.id, { title });
        this.projectionStore.commitDelta(session.id, [
          { op: "session_meta", title },
        ], { sourceCommandId: cmd.commandId });
        this.projectionStore.publishSessionsIndex(st.wsKey, { sourceCommandId: cmd.commandId });
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }

      case COMMAND_TYPES.DELETE_SESSION: {
        st.stopRequested = true;
        st.queue = [];
        st.priorityItem = null;
        this._clearAllInteractions(st, new Error("会话已删除"), cmd.commandId);
        if (st.abort) {
          try { st.abort.abort(new Error("会话已删除")); } catch {}
        }
        st.running = false;
        st.starting = false;
        st.abort = null;
        st.alwaysAllowed.clear();
        this.states.delete(session.id);
        if (this.deleteSessionMeta) this.deleteSessionMeta(session.id);
        if (this.checkpointStore && typeof this.checkpointStore.deleteSessionCheckpoints === "function") {
          try {
            this.checkpointStore.deleteSessionCheckpoints({ workspace: session.workspace, sessionId: session.id });
          } catch {}
        }
        this.storage.deleteSession(session.id);
        this.projectionStore.deleteSession(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
          }),
        };
      }

      case COMMAND_TYPES.FORK_SESSION: {
        const allMsgs = this.storage.getMessages(session.id);
        let msgs = allMsgs;
        if (p.fromItemId) {
          const idx = allMsgs.findIndex((m) => m.id === p.fromItemId);
          if (idx < 0) {
            const meta = this._metaFor(session.id);
            return {
              ack: this._ack(cmd.commandId, "rejected", {
                reason: `未找到消息: ${p.fromItemId}`,
                sessionId: session.id,
                revision: meta.revision,
                logEpoch: meta.logEpoch,
              }),
            };
          }
          msgs = allMsgs.slice(0, idx + 1);
        }
        const title = (p.title || `fork: ${session.title}`).slice(0, 60);
        const forked = this.storage.createSession({
          workspace: session.workspace,
          title,
          model: st.model,
          parentId: session.id,
        });
        for (const m of msgs) {
          this.storage.appendMessage(forked.id, m.role, m.parts);
        }
        const forkedState = this._getOrCreateState(forked);
        forkedState.mode = st.mode;
        forkedState.effort = st.effort;
        forkedState.providerId = st.providerId;
        forkedState.model = st.model;
        forkedState.plan.active = st.mode === "plan";
        this._persistMeta(forkedState);
        this.projectionStore.publishSessionsIndex(forkedState.wsKey, { sourceCommandId: cmd.commandId });
        const meta = this._metaFor(forked.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: forked.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
          data: { session: forked },
        };
      }

      case COMMAND_TYPES.STOP: {
        const hadWork = st.running || st.starting || !!st.abort || st.pendingInteractions.size > 0;
        st.stopRequested = true;
        st.interruptForPriority = false;
        st.priorityItem = null;
        this._clearAllInteractions(st, new Error("用户停止"), cmd.commandId);
        if (st.abort) {
          try { st.abort.abort(new Error("用户停止")); } catch {}
        }
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, hadWork ? "accepted" : "noop", {
            reason: hadWork ? undefined : "session is idle",
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }

      case COMMAND_TYPES.COMPACT: {
        if (st.running || st.starting) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: "会话正在运行，禁止与 running turn 并发压缩消息",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        if (st.compacting) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: "会话正在压缩中",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }

        st.compacting = true;
        this.projectionStore.commitDelta(session.id, [
          { op: "phase", phase: "compacting" },
        ], { sourceCommandId: cmd.commandId });

        let compactRes;
        try {
          const provider = this.getProvider ? this.getProvider(st.providerId) : null;
          compactRes = await this.runCompact({
            provider,
            storage: this.storage,
            sessionId: session.id,
            keepRecent: p.keepRecent,
            force: p.force !== false,
          });
        } finally {
          st.compacting = false;
        }

        if (compactRes && compactRes.compacted) {
          const msgs = this.storage.getMessages(session.id);
          this.projectionStore.rewriteSession(session.id, {
            items: messagesToProjectionItems(msgs),
            phase: "idle",
            sourceCommandId: cmd.commandId,
          });
          this._drainIfIdle(st, cmd.commandId);
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "accepted", {
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
            data: compactRes,
          };
        }

        this.projectionStore.commitDelta(session.id, [
          { op: "phase", phase: this._recomputePhase(st, "idle") },
        ], { sourceCommandId: cmd.commandId });
        this._drainIfIdle(st, cmd.commandId);
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "noop", {
            reason: compactRes?.reason || "无需压缩",
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
          data: compactRes || { compacted: false },
        };
      }

      case COMMAND_TYPES.RETRY_TURN: {
        if (st.running || st.starting || st.compacting) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: "会话正在运行或压缩中，无法重试",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        const msgs = this.storage.getMessages(session.id);
        let lastUserIdx = -1;
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i].role === "user") { lastUserIdx = i; break; }
        }
        if (lastUserIdx < 0) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: "没有可重试的用户消息",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        const target = msgs[lastUserIdx];
        const retryText = (target.parts || []).filter((x) => x.type === "text").map((x) => x.text || "").join("").trim();
        if (!retryText) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: "上一条用户消息为空",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        const kept = msgs.slice(0, lastUserIdx).map((m) => ({ role: m.role, parts: m.parts, createdAt: m.created_at }));
        this.storage.replaceMessages(session.id, kept);
        this.projectionStore.rewriteSession(session.id, {
          items: messagesToProjectionItems(this.storage.getMessages(session.id)),
          phase: "idle",
          sourceCommandId: cmd.commandId,
        });
        const turnPromise = this._startTurn(st, { id: newId("qi"), text: retryText, commandId: cmd.commandId, createdAt: Date.now() }, { sourceCommandId: cmd.commandId });
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
          turnPromise,
        };
      }

      case COMMAND_TYPES.EDIT_USER_QUERY: {
        if (st.running || st.starting || st.compacting) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: "会话正在运行或压缩中，无法编辑历史消息",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        const msgs = this.storage.getMessages(session.id);
        const idx = msgs.findIndex((m) => m.id === p.itemId && m.role === "user");
        if (idx < 0) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: `未找到用户消息: ${p.itemId}`,
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        const kept = msgs.slice(0, idx).map((m) => ({ role: m.role, parts: m.parts, createdAt: m.created_at }));
        this.storage.replaceMessages(session.id, kept);
        this.projectionStore.rewriteSession(session.id, {
          items: messagesToProjectionItems(this.storage.getMessages(session.id)),
          phase: "idle",
          sourceCommandId: cmd.commandId,
        });
        const turnPromise = this._startTurn(st, { id: newId("qi"), text: p.text.trim(), commandId: cmd.commandId, createdAt: Date.now() }, { sourceCommandId: cmd.commandId });
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
          turnPromise,
        };
      }

      case COMMAND_TYPES.SEND_QUEUED_NOW: {
        const idx = st.queue.findIndex((q) => q.id === p.itemId);
        if (idx < 0) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: `未找到队列项: ${p.itemId}`,
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        const [item] = st.queue.splice(idx, 1);
        this.projectionStore.commitDelta(session.id, [
          { op: "queue_set", queue: this._publicQueue(st) },
        ], { sourceCommandId: cmd.commandId });

        if (!st.running && !st.starting && !st.compacting) {
          const turnPromise = this._startTurn(st, item, { sourceCommandId: cmd.commandId });
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "accepted", {
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
            turnPromise,
          };
        }

        if (st.compacting) {
          st.priorityItem = item;
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "accepted", {
              reason: "scheduled after compact",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }

        // Running: interrupt current turn and launch priority item immediately once settled.
        st.priorityItem = item;
        st.interruptForPriority = true;
        st.stopRequested = false;
        this._clearAllInteractions(st, new Error("插队发送"), cmd.commandId);
        if (st.abort) {
          try { st.abort.abort(new Error("插队发送")); } catch {}
        }
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            reason: "preempting current turn",
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }

      case COMMAND_TYPES.EDIT_QUEUE_ITEM: {
        const item = st.queue.find((q) => q.id === p.itemId);
        if (!item) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: `未找到队列项: ${p.itemId}`,
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        item.text = p.text.trim();
        item.updatedAt = Date.now();
        this.projectionStore.commitDelta(session.id, [
          { op: "queue_set", queue: this._publicQueue(st) },
        ], { sourceCommandId: cmd.commandId });
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }

      case COMMAND_TYPES.REORDER_QUEUE_ITEM: {
        const fromIdx = st.queue.findIndex((q) => q.id === p.itemId);
        if (fromIdx < 0) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: `未找到队列项: ${p.itemId}`,
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        const toIdx = Math.min(p.toIndex, st.queue.length - 1);
        if (toIdx === fromIdx) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "noop", {
              reason: "index unchanged",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        const [item] = st.queue.splice(fromIdx, 1);
        st.queue.splice(toIdx, 0, item);
        this.projectionStore.commitDelta(session.id, [
          { op: "queue_set", queue: this._publicQueue(st) },
        ], { sourceCommandId: cmd.commandId });
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }

      case COMMAND_TYPES.DELETE_QUEUE_ITEM: {
        const idx = st.queue.findIndex((q) => q.id === p.itemId);
        if (idx < 0) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: `未找到队列项: ${p.itemId}`,
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        st.queue.splice(idx, 1);
        this.projectionStore.commitDelta(session.id, [
          { op: "queue_set", queue: this._publicQueue(st) },
        ], { sourceCommandId: cmd.commandId });
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }

      case COMMAND_TYPES.SET_AUTO_DRAIN: {
        if (st.autoDrain === p.enabled) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "noop", {
              reason: "autoDrain unchanged",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        st.autoDrain = p.enabled;
        this._persistMeta(st);
        this.projectionStore.commitDelta(session.id, [
          { op: "auto_drain_set", enabled: p.enabled },
        ], { sourceCommandId: cmd.commandId });
        if (p.enabled) {
          this._drainIfIdle(st, cmd.commandId);
        }
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }

      case COMMAND_TYPES.SWITCH_MODEL_CONFIG: {
        let nextProviderId = st.providerId;
        let nextModel = st.model;
        if (p.providerId !== undefined) {
          const prov = this.getProvider ? this.getProvider(p.providerId) : null;
          if (!prov) {
            const meta = this._metaFor(session.id);
            return {
              ack: this._ack(cmd.commandId, "rejected", {
                reason: `未找到 provider: ${p.providerId}`,
                sessionId: session.id,
                revision: meta.revision,
                logEpoch: meta.logEpoch,
              }),
            };
          }
          nextProviderId = prov.id;
          if (p.model === undefined) nextModel = prov.model;
        }
        if (p.model !== undefined) {
          nextModel = p.model;
        }
        st.providerId = nextProviderId;
        st.model = nextModel;
        this._persistMeta(st);
        if (nextModel) this.storage.touchSession(session.id, { model: nextModel });
        this.projectionStore.commitDelta(session.id, [
          { op: "config_set", providerId: nextProviderId, model: nextModel },
        ], { sourceCommandId: cmd.commandId });
        this.projectionStore.publishSessionsIndex(st.wsKey, { sourceCommandId: cmd.commandId });
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }

      case COMMAND_TYPES.SWITCH_MODE: {
        const mode = normalizeMode(p.mode);
        if (st.mode === mode && st.plan.active === (mode === "plan")) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "noop", {
              reason: "mode unchanged",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        st.mode = mode;
        st.plan.active = mode === "plan";
        this._persistMeta(st);
        this.projectionStore.commitDelta(session.id, [
          { op: "config_set", mode },
        ], { sourceCommandId: cmd.commandId });
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }

      case COMMAND_TYPES.SET_EFFORT: {
        const effort = normalizeEffort(p.effort);
        if (st.effort === effort) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "noop", {
              reason: "effort unchanged",
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        st.effort = effort;
        this._persistMeta(st);
        this.projectionStore.commitDelta(session.id, [
          { op: "config_set", effort },
        ], { sourceCommandId: cmd.commandId });
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }

      case COMMAND_TYPES.RESOLVE_INTERACTION: {
        const entry = st.pendingInteractions.get(p.interactionId);
        if (!entry || entry.kind !== p.kind) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: entry
                ? `interaction kind mismatch (expected ${entry.kind}, got ${p.kind})`
                : `未找到待决交互: ${p.interactionId}`,
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        if (p.kind === "plan" && !p.cancelled) {
          st.plan.active = !p.allow;
          if (p.allow && st.mode === "plan") {
            st.mode = "ask";
            this._persistMeta(st);
            this.projectionStore.commitDelta(session.id, [
              { op: "config_set", mode: "ask" },
            ], { sourceCommandId: cmd.commandId });
          }
        }
        entry.resolve({ ...p, sourceCommandId: cmd.commandId });
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }

      case COMMAND_TYPES.SET_GOAL: {
        const updated = this._applyGoalUpdate(st, p.goal, cmd.commandId);
        if (!updated.ok) {
          const meta = this._metaFor(session.id);
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: updated.error,
              sessionId: session.id,
              revision: meta.revision,
              logEpoch: meta.logEpoch,
            }),
          };
        }
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
          data: { goal: st.goal },
        };
      }

      case COMMAND_TYPES.APPLY_FILE_REWIND: {
        const metaBefore = this._metaFor(session.id);
        if (!this.checkpointStore || typeof this.checkpointStore.applyRewind !== "function") {
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: "applyFileRewind 不可用（checkpoint 存储未配置）",
              sessionId: session.id,
              revision: metaBefore.revision,
              logEpoch: metaBefore.logEpoch,
            }),
          };
        }

        const res = this.checkpointStore.applyRewind({
          workspace: session.workspace,
          sessionId: session.id,
          checkpointId: p.checkpointId,
          files: p.files,
          dryRun: Boolean(p.dryRun),
        });
        if (!res.ok) {
          return {
            ack: this._ack(cmd.commandId, "rejected", {
              reason: res.error || "回滚失败",
              sessionId: session.id,
              revision: metaBefore.revision,
              logEpoch: metaBefore.logEpoch,
            }),
            data: res,
          };
        }

        if (!res.dryRun) {
          // Advance ProductProjection revision/updatedAt without mutating chat history.
          this.projectionStore.commitDelta(session.id, [
            { op: "session_meta", title: session.title },
          ], { sourceCommandId: cmd.commandId });
        }
        this.emitEvent(session.id, {
          type: "checkpoint_rewound",
          ...res,
        });

        const summary = res.dryRun
          ? `dryRun: will restore ${res.wouldRestore.length}, delete ${res.wouldDelete.length}`
          : `restored ${res.restored.length}, deleted ${res.deleted.length}`;
        const metaAfter = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "accepted", {
            reason: summary,
            sessionId: session.id,
            revision: metaAfter.revision,
            logEpoch: metaAfter.logEpoch,
          }),
          data: res,
        };
      }

      default: {
        const meta = this._metaFor(session.id);
        return {
          ack: this._ack(cmd.commandId, "rejected", {
            reason: `Unsupported command type: ${cmd.type}`,
            sessionId: session.id,
            revision: meta.revision,
            logEpoch: meta.logEpoch,
          }),
        };
      }
    }
  }

  shutdown() {
    for (const st of this.states.values()) {
      st.stopRequested = true;
      st.interruptForPriority = false;
      st.priorityItem = null;
      this._clearAllInteractions(st, new Error("app-server 关闭"));
      if (st.abort) {
        try { st.abort.abort(new Error("app-server 关闭")); } catch {}
      }
    }
  }
}

module.exports = { CommandInbox };
