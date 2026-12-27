// App-server mode: `openzcode.cjs app-server --stdio`
// JSON-RPC 2.0 over stdio using @openzcode/shared v2.0 framing and contracts.
// Unifies all writes through CommandInbox and publishes authoritative per-session
// ProductProjection + conflated workspace topics via `v2/projection`, while
// keeping 100% backwards compatibility with all legacy RPC methods and `session/event`.
"use strict";

const path = require("node:path");
const os = require("node:os");
const { createRpc } = require("../rpc/jsonrpc");
const configStore = require("../config");
const { getStorage } = require("../storage");
const { dirs, ensureDirs } = require("../paths");
const { runAgentTurn, createPlanMode } = require("../agent/loop");
const { testProvider } = require("../llm/client");
const { SkillRegistry } = require("../skills");
const pluginRegistry = require("../plugins");
const commands = require("../commands");
const { McpManager, writeUserMcp, readMcpFile, userMcpPath } = require("../mcp/manager");
const automations = require("../automations");
const marketplace = require("../marketplace");
const computer = require("../computer");
const memory = require("../memory");
const { loadHooks } = require("../hooks");
const { createSubagents } = require("../subagent");
const { closeBrowser } = require("../agent/tools");
const { BrowserManager } = require("../browser");
const { VERSION, PROTOCOL_VERSION } = require("../version");
const {
  UNIFIED_PROTOCOL_VERSION,
  COMMAND_TYPES,
  createCommandEnvelope,
  workspaceKey,
} = require("../shared-ref");
const {
  ProjectionStore,
  extractTextFromParts,
  messagesToProjectionItems,
  writeRuntimeMeta,
  bumpPersistedLogEpoch,
} = require("../runtime/projection-store");
const { CommandInbox } = require("../runtime/command-inbox");
const { GoalRunner } = require("../runtime/goal-runner");
const { FileCheckpointStore } = require("../runtime/checkpoint");
const { getSandboxStatus } = require("../sandbox");

function resolveWorkspace(p) {
  const ws = p ? path.resolve(p) : dirs().workspace;
  return ws.replace(/^~(?=$|\/)/, os.homedir());
}

function runAppServer({ allowCrossWorkspace = false } = {}) {
  ensureDirs();
  process.title = "openzcode-app-server";
  const baseDir = dirs().base;
  const storage = getStorage();
  const defaultWorkspace = resolveWorkspace(process.env.OPENZCODE_WORKSPACE);
  const checkpointStore = new FileCheckpointStore({ configDir: baseDir });
  const goalRunner = new GoalRunner();

  const rpc = createRpc({ input: process.stdin, output: process.stdout });

  // Persist monotonically increasing logEpoch across restarts + lightweight session metadata (goal/mode/effort/autoDrain).
  const persistedMeta = bumpPersistedLogEpoch(baseDir);

  function saveRuntimeMetaFile() {
    writeRuntimeMeta(baseDir, persistedMeta);
  }

  function loadSessionMeta(sessionId) {
    return persistedMeta.sessions[sessionId] || null;
  }

  function saveSessionMeta(sessionId, meta) {
    persistedMeta.sessions[sessionId] = { ...(persistedMeta.sessions[sessionId] || {}), ...meta };
    saveRuntimeMetaFile();
  }

  function deleteSessionMeta(sessionId) {
    if (persistedMeta.sessions[sessionId]) {
      delete persistedMeta.sessions[sessionId];
      saveRuntimeMetaFile();
    }
  }

  /* ------------- workspace-keyed extension contexts ------------- */

  const workspaceContexts = new Map(); // workspaceKey -> { workspace, key, plugins, skills, mcp, hooks, ready }

  function createWorkspaceContext(ws) {
    const resolved = resolveWorkspace(ws);
    const key = workspaceKey(resolved);
    const ctx = {
      workspace: resolved,
      key,
      plugins: [],
      skills: new SkillRegistry({ workspace: resolved, plugins: [] }),
      mcp: new McpManager({ workspace: resolved, plugins: [], emit: () => {} }),
      hooks: null,
      ready: Promise.resolve(),
    };
    ctx.mcp.setEmit((e) => {
      if (e.type === "mcp_status") {
        if (!rpc.isClosed()) rpc.notify("mcp/status", { name: e.name, status: e.status, workspace: resolved });
      } else if (e.type === "log") {
        if (!rpc.isClosed()) rpc.notify("engine/log", { message: e.message, workspace: resolved });
      }
    });
    workspaceContexts.set(key, ctx);
    ctx.ready = refreshWorkspaceContext(resolved).catch(() => {});
    return ctx;
  }

  function getWorkspaceContext(ws) {
    const resolved = ws ? resolveWorkspace(ws) : defaultWorkspace;
    const key = workspaceKey(resolved);
    return workspaceContexts.get(key) || createWorkspaceContext(resolved);
  }

  function refreshWorkspaceContext(ws) {
    const resolved = ws ? resolveWorkspace(ws) : defaultWorkspace;
    const key = workspaceKey(resolved);
    let ctx = workspaceContexts.get(key);
    if (!ctx) {
      ctx = createWorkspaceContext(resolved);
      return ctx.ready;
    }
    ctx.plugins = pluginRegistry.discover({ workspace: resolved });
    ctx.skills.setContext({ workspace: resolved, plugins: ctx.plugins });
    ctx.mcp.setContext({ workspace: resolved, plugins: ctx.plugins });
    ctx.hooks = loadHooks({ workspace: resolved, plugins: ctx.plugins });
    return ctx.mcp.load().then((list) => {
      if (projectionStore) projectionStore.publishWorkspaceConfig(key);
      return list;
    });
  }

  /* ------------- authoritative projection store ------------- */

  function publicSession(s) {
    return {
      id: s.id,
      title: s.title,
      workspace: s.workspace,
      model: s.model,
      archived: Boolean(s.archived),
      createdAt: s.created_at,
      updatedAt: s.updated_at,
    };
  }

  let inbox = null;

  const projectionStore = new ProjectionStore({
    initialLogEpoch: persistedMeta.logEpoch,
    defaultWorkspace,
    onFrame: (frame) => {
      if (!rpc.isClosed()) rpc.notify("v2/projection", frame);
    },
    resolveSession: (sessionId) => (inbox ? inbox.hydrateSession(sessionId) : null),
    getSessionsForWorkspace: (wsKey) => {
      const targetKey = workspaceKey(wsKey || defaultWorkspace);
      return storage.listSessions({})
        .filter((s) => workspaceKey(s.workspace) === targetKey)
        .map((s) => {
          const snap = projectionStore.hasSession(s.id) ? projectionStore.getSessionSnapshot(s.id) : null;
          return {
            ...publicSession(s),
            phase: snap ? snap.phase : "idle",
            mode: snap ? snap.mode : undefined,
            effort: snap ? snap.effort : undefined,
            goal: snap ? snap.goal : null,
            revision: snap ? snap.revision : 0,
            logEpoch: snap ? snap.logEpoch : persistedMeta.logEpoch,
          };
        });
    },
    getWorkspaceConfig: (wsKey) => {
      const ctx = getWorkspaceContext(wsKey || defaultWorkspace);
      const cfg = configStore.publicConfig();
      return {
        workspace: ctx.workspace,
        config: cfg,
        providers: cfg.providers,
        defaultProviderId: cfg.defaultProviderId,
        permissionMode: cfg.permissionMode,
        effort: cfg.effort,
        mcp: ctx.mcp.list(),
        skills: ctx.skills.list(),
        commands: commands.list({ workspace: ctx.workspace, plugins: ctx.plugins }),
        plugins: ctx.plugins.map((p) => ({
          name: p.name,
          version: p.version,
          description: p.description,
          scope: p.scope,
          dir: p.dir,
          contributes: { skills: !!p.skillsDir, commands: !!p.commandsDir, mcp: !!p.mcpPath },
        })),
        hooks: ctx.hooks ? ctx.hooks.list() : [],
      };
    },
  });

  // Eagerly initialize the default workspace context once (zero extra cost for single-workspace use).
  const defaultCtx = createWorkspaceContext(defaultWorkspace);

  /* ------------- event -> legacy session/event + v2 projection bridge ------------- */

  const activeReasoning = new Map(); // sessionId -> { itemId, text }
  let reasoningSeq = 0;

  function emitEvent(sessionId, event) {
    if (!rpc.isClosed()) rpc.notify("session/event", { sessionId, event });
    if (!event || typeof event !== "object" || !projectionStore.hasSession(sessionId)) return;

    switch (event.type) {
      case "turn_started": {
        activeReasoning.delete(sessionId);
        projectionStore.commitDelta(sessionId, [
          { op: "phase", phase: "running" },
          { op: "live_text_reset", text: "" },
          { op: "error_set", error: null },
        ]);
        break;
      }
      case "compact_started": {
        projectionStore.commitDelta(sessionId, [{ op: "phase", phase: "compacting" }]);
        break;
      }
      case "compact_done": {
        const running = inbox?.isSessionRunning(sessionId);
        projectionStore.commitDelta(sessionId, [{ op: "phase", phase: running ? "running" : "idle" }]);
        break;
      }
      case "compact_error": {
        const running = inbox?.isSessionRunning(sessionId);
        projectionStore.commitDelta(sessionId, [
          { op: "error_set", error: { message: event.error || "compact failed" } },
          { op: "phase", phase: running ? "running" : "idle" },
        ]);
        break;
      }
      case "text_delta": {
        if (event.text) {
          projectionStore.commitDelta(
            sessionId,
            [{ op: "live_text_append", text: event.text }],
            { bumpRevision: false }
          );
        }
        break;
      }
      case "reasoning_delta": {
        if (event.text) {
          let r = activeReasoning.get(sessionId);
          if (!r) {
            reasoningSeq += 1;
            r = { itemId: `reasoning_${reasoningSeq}`, text: event.text };
            activeReasoning.set(sessionId, r);
            projectionStore.commitDelta(
              sessionId,
              [{
                op: "item_upsert",
                item: {
                  id: r.itemId,
                  kind: "reasoning",
                  role: "assistant",
                  text: r.text,
                  streaming: true,
                  createdAt: Date.now(),
                },
              }],
              { bumpRevision: false }
            );
          } else {
            r.text += event.text;
            projectionStore.commitDelta(
              sessionId,
              [{ op: "item_patch", id: r.itemId, patch: { text: r.text, streaming: true } }],
              { bumpRevision: false }
            );
          }
        }
        break;
      }
      case "message": {
        const ops = [];
        const r = activeReasoning.get(sessionId);
        if (r && event.message?.role === "assistant") {
          ops.push({ op: "item_patch", id: r.itemId, patch: { streaming: false } });
          activeReasoning.delete(sessionId);
        }
        if (event.message?.role === "assistant") {
          ops.push({ op: "live_text_reset", text: "" });
        }
        if (event.message && event.message.id) {
          ops.push({
            op: "item_upsert",
            item: {
              id: event.message.id,
              kind: event.message.role === "user" ? "user" : event.message.role === "assistant" ? "assistant" : "tool",
              role: event.message.role,
              parts: Array.isArray(event.message.parts) ? event.message.parts : [],
              text: extractTextFromParts(event.message.parts),
              createdAt: event.message.created_at || null,
            },
          });
        }
        if (ops.length) projectionStore.commitDelta(sessionId, ops);
        break;
      }
      case "session_updated": {
        if (event.title !== undefined) {
          projectionStore.commitDelta(sessionId, [{ op: "session_meta", title: event.title }]);
          const session = storage.getSession(sessionId);
          projectionStore.publishSessionsIndex(workspaceKey(session?.workspace || defaultWorkspace));
        }
        break;
      }
      case "tool_start": {
        projectionStore.commitDelta(sessionId, [{
          op: "item_upsert",
          item: {
            id: `tool_${event.id}`,
            kind: "tool_call",
            toolCallId: event.id,
            name: event.name,
            input: event.input,
            status: "running",
            createdAt: Date.now(),
          },
        }]);
        break;
      }
      case "tool_end": {
        projectionStore.commitDelta(sessionId, [{
          op: "item_patch",
          id: `tool_${event.id}`,
          patch: {
            status: event.ok ? "completed" : "failed",
            ok: !!event.ok,
            ms: event.ms ?? 0,
            output: event.output,
            hasImage: !!event.hasImage,
          },
        }]);
        break;
      }
      case "todo_updated": {
        if (Array.isArray(event.items)) {
          projectionStore.commitDelta(sessionId, [{ op: "todos_set", todos: event.items }]);
        }
        break;
      }
      case "usage": {
        projectionStore.commitDelta(sessionId, [{
          op: "usage_add",
          usage: {
            inputTokens: event.promptTokens ?? 0,
            outputTokens: event.completionTokens ?? 0,
            cacheReadTokens: event.cacheReadTokens ?? 0,
            cacheWriteTokens: event.cacheWriteTokens ?? 0,
            totalTokens: event.totalTokens ?? ((event.promptTokens ?? 0) + (event.completionTokens ?? 0)),
            costUsd: event.costUsd ?? 0,
          },
        }]);
        break;
      }
      case "turn_done": {
        const ops = [{ op: "live_text_reset", text: "" }];
        const r = activeReasoning.get(sessionId);
        if (r) {
          ops.push({ op: "item_patch", id: r.itemId, patch: { streaming: false } });
          activeReasoning.delete(sessionId);
        }
        if (event.ok) {
          ops.push({ op: "error_set", error: null });
          ops.push({ op: "phase", phase: "idle" });
        } else if (event.aborted) {
          ops.push({ op: "phase", phase: "idle" });
        } else {
          ops.push({ op: "error_set", error: { message: event.error || "turn failed" } });
          ops.push({ op: "phase", phase: "error" });
        }
        projectionStore.commitDelta(sessionId, ops);
        const session = storage.getSession(sessionId);
        projectionStore.publishSessionsIndex(workspaceKey(session?.workspace || defaultWorkspace));
        break;
      }
      case "checkpoint_rewound": {
        if (!rpc.isClosed()) rpc.notify("checkpoint/rewound", { sessionId, ...event });
        break;
      }
      default:
        break;
    }
  }

  /* ------------- unified plan / ask-user / subagents ------------- */

  const planMode = createPlanMode((sessionId) => inbox.getRuntimeState(sessionId));

  function askUser(sessionId, q, { signal } = {}) {
    return new Promise((resolve) => {
      const id = "q_" + Math.random().toString(36).slice(2, 10);
      const entry = inbox.registerInteraction(sessionId, {
        id,
        kind: "question",
        payload: { ...q },
        signal,
        onResolve: (resolution) => {
          if (resolution?.cancelled) {
            emitEvent(sessionId, { type: "question_resolved", id, answers: [], cancelled: true });
            resolve({ ok: false, output: "用户取消了提问。请调整方案或继续推进。" });
            return;
          }
          const chosen = Array.isArray(resolution?.answers) && resolution.answers.length
            ? resolution.answers
            : [resolution?.answer].filter(Boolean);
          emitEvent(sessionId, { type: "question_resolved", id, answers: chosen });
          resolve({
            ok: true,
            output: `用户选择了: ${chosen.join(", ") || "(其他/自定义回答)"}`,
          });
        },
        onTimeout: () => {
          resolve({ ok: false, output: "提问超时未回答。请基于最可能的假设继续, 并说明你的假设。" });
        },
        onAbort: () => {
          resolve({ ok: false, output: "已停止，取消提问。" });
        },
      });
      if (entry) {
        emitEvent(sessionId, { type: "question_request", id, ...q });
      }
    });
  }

  function subagentsForContext(wsCtx, sessionId, provider, cfg) {
    const runner = createSubagents({
      storage,
      workspace: wsCtx.workspace,
      getProvider: () => provider || configStore.getDefaultProvider(),
      getConfig: () => ({ ...cfg }),
      mcpManager: wsCtx.mcp,
      skills: wsCtx.skills,
      emit: (sid, event) => emitEvent(sid, event),
    });
    return {
      spawn: (task) => runner.spawn({
        ...task,
        emitParent: (event) => emitEvent(sessionId, event),
      }),
    };
  }

  /* ------------- unified CommandInbox ------------- */

  inbox = new CommandInbox({
    storage,
    projectionStore,
    getConfig: () => configStore.load(),
    getProvider: (idOrName) => (idOrName ? configStore.getProvider(idOrName) : configStore.getDefaultProvider()),
    resolveWorkspace,
    emitEvent,
    loadSessionMeta,
    saveSessionMeta,
    deleteSessionMeta,
    goalRunner,
    checkpointStore,
    runCompact: async ({ provider, storage: stg, sessionId, keepRecent, force }) => {
      const { summarize } = require("../compact");
      return summarize(provider, stg, sessionId, {
        keepRecent: keepRecent !== undefined ? Number(keepRecent) : 4,
        force: force !== false,
      });
    },
    runTurn: async ({ session, userText, attachments, provider, config, runtimeState, signal, markStarted }) => {
      const wsCtx = getWorkspaceContext(session.workspace);
      await wsCtx.ready;
      markStarted && markStarted();
      if (signal.aborted) {
        emitEvent(session.id, { type: "turn_done", ok: false, aborted: true, error: "已停止" });
        return { ok: false, aborted: true, error: "已停止" };
      }

      const pm = planMode.forSession(session.id, {
        signal,
        registerInteraction: (sid, opts) => inbox.registerInteraction(sid, opts),
        emit: (ev) => emitEvent(session.id, ev),
      });

      return runAgentTurn({
        session,
        userText,
        attachments,
        provider,
        config,
        storage,
        runtimeState,
        emit: (event) => emitEvent(session.id, event),
        permissionHandler: ({ id, tool, input, signal: permSignal }) =>
          new Promise((resolve, reject) => {
            const entry = inbox.registerInteraction(session.id, {
              id,
              kind: "permission",
              payload: { tool, input },
              signal: permSignal,
              onResolve: (resolution) => {
                if (resolution?.cancelled) {
                  resolve({ allow: false, always: false });
                  return;
                }
                resolve({ allow: !!resolution?.allow, always: !!resolution?.always });
              },
              onTimeout: () => {
                resolve({ allow: false, always: false });
              },
              onAbort: () => {
                reject(Object.assign(new Error("已停止"), { name: "AbortError" }));
              },
            });
            if (!entry) {
              reject(Object.assign(new Error("已停止"), { name: "AbortError" }));
            }
          }),
        signal,
        extensions: {
          mcpManager: wsCtx.mcp,
          skills: wsCtx.skills,
          automations: automationService,
          memory,
          hooks: wsCtx.hooks,
          checkpointStore,
          planMode: {
            forSession: (sid, opts = {}) => planMode.forSession(sid, {
              signal: opts.signal || signal,
              registerInteraction: (s, o) => inbox.registerInteraction(s, o),
              emit: opts.emit || ((ev) => emitEvent(session.id, ev)),
            }),
          },
          askUser: (sid, q, opts) => askUser(sid, q, opts),
          subagents: subagentsForContext(wsCtx, session.id, provider, config),
          onHistoryRewrite: () => {
            const msgs = storage.getMessages(session.id);
            projectionStore.rewriteSession(session.id, {
              items: messagesToProjectionItems(msgs),
              phase: "running",
            });
          },
        },
      });
    },
  });

  // Backwards-compatible turn launcher for automation scheduler (awaits turn completion).
  async function launchTurn(sessionId, text, { yolo = false, providerIdOrName, mode, effort } = {}) {
    const payload = { text };
    if (yolo) payload.mode = "full";
    else if (mode) payload.mode = mode;
    if (effort) payload.effort = effort;
    if (providerIdOrName) payload.providerId = providerIdOrName;

    const env = createCommandEnvelope({
      clientId: "automation",
      sessionId,
      type: COMMAND_TYPES.SEND_TEXT,
      payload,
    });
    const { ack, turnPromise } = await inbox.dispatchWithMeta(env);
    if (ack.status === "rejected" || ack.status === "failed") {
      throw new Error(ack.reason || "启动回合失败");
    }
    return turnPromise || { ok: true, queued: true };
  }

  /* ------------- automations service + scheduler ------------- */

  const automationService = automations.createService({
    storage,
    workspace: defaultWorkspace,
    launchTurn,
    emit: (e) => {
      if (!rpc.isClosed() && (e.type === "automation_started" || e.type === "automation_finished" || e.type === "automation_changed")) {
        rpc.notify("automation/status", e);
      }
    },
  });

  const SCHEDULER_TICK_MS = Math.max(1000, Number(process.env.OPENZCODE_AUTOMATION_TICK_MS) || 30000);
  const schedulerTimer = setInterval(() => {
    automationService.tickNow().catch((e) => console.error(`[automation] tick: ${e.message}`));
  }, SCHEDULER_TICK_MS);
  if (schedulerTimer.unref) schedulerTimer.unref();

  const guard = (fn) => async (params) => fn(params || {});

  /* ------------- v2.0 unified kernel RPC ------------- */

  rpc.on("v2/command", guard(async (p) => {
    const res = await inbox.dispatchWithMeta(p);
    if (res && res.data !== undefined) {
      return { ...res.ack, data: res.data };
    }
    return res.ack;
  }));

  rpc.on("v2/subscribe", guard((p) => projectionStore.subscribe(p, (frame) => {
    if (!rpc.isClosed()) rpc.notify("v2/projection", frame);
  })));

  rpc.on("v2/unsubscribe", guard((p) => ({
    ok: true,
    removed: projectionStore.unsubscribe(p.topic, p.subscriptionId),
  })));

  rpc.on("v2/snapshot", guard((p) => projectionStore.getSnapshot(p.topic)));

  /* ------------- lifecycle ------------- */

  rpc.on("initialize", guard(() => ({
    protocolVersion: PROTOCOL_VERSION,
    unifiedProtocolVersion: UNIFIED_PROTOCOL_VERSION,
    name: "openzcode-app-server",
    version: VERSION,
    workspace: defaultWorkspace,
    storage: storage.constructor.name,
  })));

  rpc.on("server/info", guard(() => ({
    name: "openzcode-app-server",
    version: VERSION,
    unifiedProtocolVersion: UNIFIED_PROTOCOL_VERSION,
    workspace: defaultWorkspace,
    providers: configStore.getProviders().length,
  })));

  /* ------------- config ------------- */

  function publishDefaultConfig() {
    projectionStore.publishWorkspaceConfig(defaultCtx.key);
  }

  rpc.on("config/get", guard(() => configStore.publicConfig()));

  rpc.on("config/setProvider", guard((p) => {
    if (p.id && (p.apiKey || "").includes("****")) {
      const existing = configStore.getProvider(p.id);
      if (existing) p.apiKey = existing.apiKey;
    }
    configStore.addProvider(p);
    publishDefaultConfig();
    return configStore.publicConfig();
  }));

  rpc.on("config/removeProvider", guard((p) => {
    configStore.removeProvider(p.idOrName);
    publishDefaultConfig();
    return configStore.publicConfig();
  }));

  rpc.on("config/setDefaultProvider", guard((p) => {
    configStore.setDefaultProvider(p.idOrName);
    publishDefaultConfig();
    return configStore.publicConfig();
  }));

  rpc.on("config/setOptions", guard((p) => {
    configStore.setOptions(p);
    publishDefaultConfig();
    return configStore.publicConfig();
  }));

  rpc.on("config/testProvider", guard(async (p) => {
    try {
      let prov = null;
      if (p.idOrName) prov = configStore.getProvider(p.idOrName);
      if (!prov && p.provider) prov = configStore.normalizeProvider(p.provider);
      if (!prov) throw new Error("未指定要测试的 provider");
      const r = await testProvider(prov);
      return { ok: true, models: r.models || [], message: `连接成功${r.models?.length ? `，可用模型 ${r.models.length} 个` : ""}` };
    } catch (e) {
      return { ok: false, message: e.message || String(e) };
    }
  }));

  /* ------------- sessions (forwarded to CommandInbox + ProjectionStore) ------------- */

  rpc.on("session/create", guard(async (p) => {
    const env = createCommandEnvelope({
      clientId: "legacy-rpc",
      type: COMMAND_TYPES.CREATE_SESSION,
      payload: {
        title: p.title || "新会话",
        workspace: resolveWorkspace(p.workspace),
        model: p.model,
        providerId: p.providerId,
        mode: p.mode,
        effort: p.effort,
      },
    });
    const { ack, data } = await inbox.dispatchWithMeta(env);
    if (ack.status !== "accepted" || !data?.session) {
      throw new Error(ack.reason || "创建会话失败");
    }
    return publicSession(data.session);
  }));

  rpc.on("session/list", guard((p) =>
    storage.listSessions({ workspace: p.workspace ? resolveWorkspace(p.workspace) : undefined }).map(publicSession)
  ));

  rpc.on("session/get", guard((p) => {
    const s = storage.getSession(p.sessionId);
    if (!s) throw new Error(`会话不存在: ${p.sessionId}`);
    return publicSession(s);
  }));

  rpc.on("session/messages", guard((p) => storage.getMessages(p.sessionId)));

  rpc.on("session/todos", guard((p) => storage.getTodos(p.sessionId)));

  rpc.on("session/delete", guard(async (p) => {
    const env = createCommandEnvelope({
      clientId: "legacy-rpc",
      sessionId: p.sessionId,
      type: COMMAND_TYPES.DELETE_SESSION,
      payload: {},
    });
    const ack = await inbox.dispatch(env);
    activeReasoning.delete(p.sessionId);
    if (ack.status !== "accepted") {
      throw new Error(ack.reason || "删除会话失败");
    }
    return { deleted: true };
  }));

  rpc.on("session/rename", guard((p) => {
    const sessionId = String(p.sessionId || "").trim();
    const title = String(p.title || "").trim().slice(0, 120);
    if (!sessionId) throw new Error("缺少 sessionId");
    if (!title) throw new Error("标题不能为空");
    const existing = storage.getSession(sessionId);
    if (!existing) throw new Error(`会话不存在: ${sessionId}`);
    storage.touchSession(sessionId, { title });
    const updated = storage.getSession(sessionId);
    if (projectionStore) {
      if (projectionStore.hasSession(sessionId)) {
        projectionStore.commitDelta(sessionId, [{ op: "session_meta", title }]);
      }
      projectionStore.publishSessionsIndex(workspaceKey(updated.workspace || defaultWorkspace));
    }
    return publicSession(updated);
  }));

  rpc.on("session/archive", guard((p) => {
    const sessionId = String(p.sessionId || "").trim();
    if (!sessionId) throw new Error("缺少 sessionId");
    const existing = storage.getSession(sessionId);
    if (!existing) throw new Error(`会话不存在: ${sessionId}`);
    const archived = p.archived !== false;
    const updated = storage.archiveSession(sessionId, archived);
    if (projectionStore) {
      projectionStore.publishSessionsIndex(workspaceKey(updated?.workspace || defaultWorkspace));
    }
    return publicSession(updated);
  }));

  rpc.on("session/deleteArchived", guard((p) => {
    const ws = p.workspace ? resolveWorkspace(p.workspace) : undefined;
    const res = storage.deleteArchivedSessions({ workspace: ws });
    if (projectionStore) {
      projectionStore.publishSessionsIndex(workspaceKey(ws || defaultWorkspace));
    }
    return res;
  }));

  rpc.on("usage/stats", guard((p) => storage.getUsageStats({ days: p?.days })));

  rpc.on("session/compact", guard(async (p) => {
    const env = createCommandEnvelope({
      clientId: "legacy-rpc",
      sessionId: p.sessionId,
      type: COMMAND_TYPES.COMPACT,
      payload: {
        keepRecent: p.keepRecent !== undefined ? Number(p.keepRecent) : 4,
        force: p.force !== false,
      },
    });
    const { ack, data } = await inbox.dispatchWithMeta(env);
    if (ack.status === "rejected" || ack.status === "failed") {
      throw new Error(ack.reason || "压缩会话失败");
    }
    return data || { compacted: false, reason: ack.reason };
  }));

  rpc.on("session/fork", guard(async (p) => {
    const env = createCommandEnvelope({
      clientId: "legacy-rpc",
      sessionId: p.sessionId,
      type: COMMAND_TYPES.FORK_SESSION,
      payload: {
        title: p.title,
        fromItemId: p.fromItemId,
      },
    });
    const { ack, data } = await inbox.dispatchWithMeta(env);
    if (ack.status !== "accepted" || !data?.session) {
      throw new Error(ack.reason || "fork 会话失败");
    }
    return publicSession(data.session);
  }));

  rpc.on("session/inputHistory", guard((p) => {
    const msgs = storage.getMessages(p.sessionId || "");
    if (p.sessionId && msgs.length) {
      const seen = new Set();
      const out = [];
      for (const m of msgs) {
        if (m.role !== "user") continue;
        const t = (m.parts || []).map((x) => x.text || "").join("").trim();
        if (t && !seen.has(t)) { seen.add(t); out.push(t); }
      }
      return { history: out.reverse().slice(0, 100) };
    }
    const sessions = storage.listSessions({}).slice(0, 30);
    const out = [];
    for (const s of sessions) {
      const first = storage.getMessages(s.id).find((m) => m.role === "user");
      const t = first ? (first.parts || []).map((x) => x.text || "").join("").trim() : "";
      if (t && !out.includes(t)) out.push(t);
    }
    return { history: out.slice(0, 100) };
  }));

  rpc.on("session/send", guard(async (p) => {
    const provider = p.providerIdOrName
      ? configStore.getProvider(p.providerIdOrName)
      : configStore.getDefaultProvider();

    const payload = { text: String(p.text ?? "") };
    if (p.yolo) payload.mode = "full";
    else if (p.mode) payload.mode = p.mode;
    if (p.effort) payload.effort = p.effort;
    if (p.providerIdOrName) payload.providerId = p.providerIdOrName;
    if (p.model) payload.model = p.model;
    if (Array.isArray(p.attachments)) payload.attachments = p.attachments;

    const env = createCommandEnvelope({
      clientId: "legacy-rpc",
      sessionId: p.sessionId,
      type: COMMAND_TYPES.SEND_TEXT,
      payload,
    });
    const { ack, data } = await inbox.dispatchWithMeta(env);
    return {
      started: ack.status === "accepted" && !data?.queued,
      queued: !!data?.queued,
      ack,
      provider: provider ? { id: provider.id, name: provider.name, model: provider.model } : null,
    };
  }));

  rpc.on("session/stop", guard(async (p) => {
    const env = createCommandEnvelope({
      clientId: "legacy-rpc",
      sessionId: p.sessionId,
      type: COMMAND_TYPES.STOP,
      payload: {},
    });
    const ack = await inbox.dispatch(env);
    return { stopped: true, ack };
  }));

  rpc.on("session/approve", guard(async (p) => {
    const sessionId = p.sessionId || inbox.findInteractionSession(p.id);
    if (!sessionId) return { resolved: false };
    const env = createCommandEnvelope({
      clientId: "legacy-rpc",
      sessionId,
      type: COMMAND_TYPES.RESOLVE_INTERACTION,
      payload: {
        interactionId: p.id,
        kind: "permission",
        allow: !!p.allow,
        always: !!p.always,
      },
    });
    const ack = await inbox.dispatch(env);
    return { resolved: ack.status === "accepted" };
  }));

  rpc.on("session/approvePlan", guard(async (p) => {
    const sessionId = p.sessionId || inbox.findInteractionSession(p.id);
    if (!sessionId) return { resolved: false };
    const env = createCommandEnvelope({
      clientId: "legacy-rpc",
      sessionId,
      type: COMMAND_TYPES.RESOLVE_INTERACTION,
      payload: {
        interactionId: p.id,
        kind: "plan",
        allow: !!p.allow,
      },
    });
    const ack = await inbox.dispatch(env);
    return { resolved: ack.status === "accepted" };
  }));

  rpc.on("session/answer", guard(async (p) => {
    const sessionId = p.sessionId || inbox.findInteractionSession(p.id);
    if (!sessionId) return { resolved: false };
    const payload = {
      interactionId: p.id,
      kind: "question",
    };
    if (Array.isArray(p.answers)) payload.answers = p.answers;
    if (typeof p.answer === "string") payload.answer = p.answer;
    const env = createCommandEnvelope({
      clientId: "legacy-rpc",
      sessionId,
      type: COMMAND_TYPES.RESOLVE_INTERACTION,
      payload,
    });
    const ack = await inbox.dispatch(env);
    return { resolved: ack.status === "accepted" };
  }));

  /* ------------- automations RPC ------------- */

  rpc.on("automation/create", guard((p) => automationService.create(p)));
  rpc.on("automation/list", guard((p) => automationService.list(p)));
  rpc.on("automation/get", guard((p) => {
    const a = automationService.get(p.id);
    if (!a) throw new Error(`自动化不存在: ${p.id}`);
    return a;
  }));
  rpc.on("automation/update", guard((p) => {
    const { id, ...fields } = p;
    return automationService.update(id, fields);
  }));
  rpc.on("automation/delete", guard((p) => automationService.remove(p.id)));
  rpc.on("automation/toggle", guard((p) => automationService.toggle(p.id)));
  rpc.on("automation/runs", guard((p) => automationService.runs(p.id)));
  rpc.on("automation/runNow", guard((p) => automationService.runNow(p.id)));

  /* ------------- extensions RPC: mcp / skills / commands / plugins ------------- */

  rpc.on("mcp/list", guard((p) => getWorkspaceContext(p.workspace).mcp.list()));

  rpc.on("mcp/reload", guard(async (p) => {
    const ctx = getWorkspaceContext(p.workspace);
    await refreshWorkspaceContext(ctx.workspace);
    return ctx.mcp.list();
  }));

  rpc.on("mcp/toggle", guard(async (p) => {
    const cfg = configStore.load();
    const disabled = new Set(cfg.disabledMcpServers || []);
    if (disabled.has(p.name)) disabled.delete(p.name);
    else disabled.add(p.name);
    cfg.disabledMcpServers = [...disabled];
    configStore.save(cfg);
    const ctx = getWorkspaceContext(p.workspace);
    await refreshWorkspaceContext(ctx.workspace);
    return ctx.mcp.list();
  }));

  rpc.on("mcp/saveUserConfig", guard(async (p) => {
    const servers = p.servers && typeof p.servers === "object" ? p.servers : {};
    writeUserMcp(servers);
    const ctx = getWorkspaceContext(p.workspace);
    await refreshWorkspaceContext(ctx.workspace);
    return { saved: userMcpPath(), list: ctx.mcp.list() };
  }));

  rpc.on("mcp/userConfig", guard(() => ({ path: userMcpPath(), servers: readMcpFile(userMcpPath()) })));

  rpc.on("mcp/call", guard((p) => getWorkspaceContext(p.workspace).mcp.callDirect(String(p.server), String(p.tool), p.args || {})));

  rpc.on("skills/list", guard((p) => getWorkspaceContext(p.workspace).skills.list()));

  rpc.on("memory/list", guard((p) => memory.listIndex(p.workspace ? resolveWorkspace(p.workspace) : defaultWorkspace)));
  rpc.on("memory/read", guard((p) => memory.read(p.workspace ? resolveWorkspace(p.workspace) : defaultWorkspace, String(p.name || ""))));
  rpc.on("memory/write", guard((p) => memory.write(p.workspace ? resolveWorkspace(p.workspace) : defaultWorkspace, String(p.name || ""), String(p.body || ""), String(p.description || ""))));
  rpc.on("hooks/list", guard((p) => {
    const ctx = getWorkspaceContext(p.workspace);
    return ctx.hooks ? ctx.hooks.list() : [];
  }));

  rpc.on("commands/list", guard((p) => {
    const ctx = getWorkspaceContext(p.workspace);
    return commands.list({ workspace: ctx.workspace, plugins: ctx.plugins });
  }));

  // Preserve explicit null when command does not match (jsonrpc.js keeps null intact).
  rpc.on("commands/expand", guard((p) => {
    const ctx = getWorkspaceContext(p.workspace);
    return commands.expand(String(p.text || ""), { workspace: ctx.workspace, plugins: ctx.plugins });
  }));

  rpc.on("plugin/list", guard((p) => {
    const ctx = getWorkspaceContext(p.workspace);
    return ctx.plugins.map((pl) => ({
      name: pl.name,
      version: pl.version,
      description: pl.description,
      scope: pl.scope,
      dir: pl.dir,
      contributes: { skills: !!pl.skillsDir, commands: !!pl.commandsDir, mcp: !!pl.mcpPath },
    }));
  }));

  rpc.on("plugin/install", guard(async (p) => {
    const ctx = getWorkspaceContext(p.workspace);
    const r = pluginRegistry.install(String(p.path), { workspace: ctx.workspace });
    await refreshWorkspaceContext(ctx.workspace);
    return { installed: r, list: ctx.mcp.list(), skills: ctx.skills.list() };
  }));

  rpc.on("plugin/remove", guard(async (p) => {
    const ctx = getWorkspaceContext(p.workspace);
    const r = pluginRegistry.remove(String(p.name), { workspace: ctx.workspace });
    await refreshWorkspaceContext(ctx.workspace);
    return { removed: r, list: ctx.mcp.list() };
  }));

  /* ------------- marketplace RPC ------------- */

  rpc.on("marketplace/list", guard(() => marketplace.listMarketplaces()));

  rpc.on("marketplace/install", guard(async (p) => {
    const all = await marketplace.listMarketplaces();
    let entry = null;
    for (const m of all) {
      entry = m.plugins.find((x) => x.name === p.name && (!p.marketplace || m.name === p.marketplace));
      if (entry) break;
    }
    if (!entry) throw new Error(`市场中未找到插件: ${p.name}`);
    const installed = await marketplace.installEntry(entry);
    const ctx = getWorkspaceContext(p.workspace);
    await refreshWorkspaceContext(ctx.workspace);
    return { installed, plugins: ctx.plugins.map((x) => ({ name: x.name, version: x.version, scope: x.scope })) };
  }));

  rpc.on("marketplace/addSource", guard((p) => { marketplace.addSource({ name: p.name, url: p.url, path: p.path }); return marketplace.sources(); }));
  rpc.on("marketplace/removeSource", guard((p) => marketplace.removeSource(p.name)));

  /* ------------- browser / computer / checkpoint / sandbox status ------------- */

  const appBrowser = new BrowserManager();
  rpc.on("browser/status", guard(() => appBrowser.status()));
  rpc.on("checkpoint/list", guard((p) => {
    if (p.sessionId) {
      const session = storage.getSession(p.sessionId);
      if (!session) return { checkpoints: [] };
      return {
        checkpoints: checkpointStore.listCheckpoints({
          workspace: session.workspace,
          sessionId: session.id,
        }),
      };
    }
    const hasWorkspace = p.workspace !== undefined && p.workspace !== null && String(p.workspace) !== "";
    const ws = hasWorkspace ? resolveWorkspace(p.workspace) : defaultWorkspace;
    if (
      hasWorkspace &&
      !allowCrossWorkspace &&
      workspaceKey(ws) !== workspaceKey(defaultWorkspace)
    ) {
      const err = new Error(
        `Access denied: checkpoint/list cannot query workspace outside defaultWorkspace (${ws})`
      );
      err.code = -32003;
      throw err;
    }
    return {
      checkpoints: checkpointStore.listWorkspaceCheckpoints({ workspace: ws }),
    };
  }));
  rpc.on("sandbox/status", guard(() => getSandboxStatus({ config: configStore.load() })));
  rpc.on("computer/status", guard(async () => ({
    ...(await computer.computerStatus()),
    ax: await computer.axStatus(),
  })));
  rpc.on("computer/app_state", guard((p) => computer.appState({ appHint: p.appHint })));
  rpc.on("computer/windows", guard(() => computer.listWindows()));
  rpc.on("computer/clipboard_read", guard(() => computer.clipboardGet()));
  rpc.on("computer/clipboard_write", guard((p) => computer.clipboardSet(String(p.text ?? ""))));

  /* ------------- shutdown ------------- */

  let shuttingDown = false;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(schedulerTimer);
    try { inbox.shutdown(); } catch {}
    for (const ctx of workspaceContexts.values()) {
      try { ctx.mcp.close(); } catch {}
    }
    try { projectionStore.unsubscribeAll(); } catch {}
    try { closeBrowser(); } catch {}
    try { storage.close(); } catch {}
    try { process.exit(0); } catch {}
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("end", shutdown);
  process.stdin.resume();

  return rpc;
}

module.exports = { runAppServer };
