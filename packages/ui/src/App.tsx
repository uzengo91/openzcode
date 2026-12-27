import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createOpenZCodeClient, type OpenZCodeClient } from "./transport/client";
import { resolveWorkspaceSwitch } from "./lib/commands";
import { LOCAL_PLATFORM_METHODS, TOPICS } from "./lib/shared";
import { matchesShortcut } from "./lib/shortcuts";
import { usePlatformStore } from "./store/platform";
import { useSessionStore } from "./store/session";
import { applyAppearanceToDom, useWorkbenchStore } from "./store/workbench";
import { TopBar } from "./components/TopBar";
import { Sidebar } from "./components/Sidebar";
import { ConversationPane } from "./components/ConversationPane";
import { Composer } from "./components/Composer";
import { SidePane } from "./components/SidePane";
import { Modals } from "./components/Modals";
import { ErrorBoundary } from "./components/ErrorBoundary";

export interface AppProps {
  client?: OpenZCodeClient;
}

export const App: React.FC<AppProps> = ({ client: injectedClient }) => {
  const client = useMemo(
    () => injectedClient ?? createOpenZCodeClient(),
    [injectedClient]
  );

  const sidebarWidth = useWorkbenchStore((s) => s.sidebarWidth);
  const sidePaneWidth = useWorkbenchStore((s) => s.sidePaneWidth);
  const sidePaneOpen = useWorkbenchStore((s) => s.sidePaneOpen);
  const theme = useWorkbenchStore((s) => s.theme);
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const setThemePreference = useWorkbenchStore((s) => s.setThemePreference);
  const uiFontSize = useWorkbenchStore((s) => s.uiFontSize);
  const codeFontSize = useWorkbenchStore((s) => s.codeFontSize);
  const setSidebarWidth = useWorkbenchStore((s) => s.setSidebarWidth);
  const setSidePaneWidth = useWorkbenchStore((s) => s.setSidePaneWidth);
  const pushToast = useWorkbenchStore((s) => s.pushToast);

  const [dragTarget, setDragTarget] = useState<"left" | "right" | null>(null);
  const dragStartRef = useRef<{ x: number; startWidth: number }>({ x: 0, startWidth: 0 });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.classList.remove("theme-zai-dark", "theme-zai-light");
    document.documentElement.classList.add(theme === "light" ? "theme-zai-light" : "theme-zai-dark");
  }, [theme]);

  useEffect(() => {
    if (themePreference !== "system" || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const onChange = () => {
      if (useWorkbenchStore.getState().themePreference === "system") {
        setThemePreference("system");
      }
    };
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    }
    mq.addListener?.(onChange);
    return () => mq.removeListener?.(onChange);
  }, [themePreference, setThemePreference]);

  useEffect(() => {
    applyAppearanceToDom(uiFontSize, codeFontSize);
  }, [uiFontSize, codeFontSize]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const wb = useWorkbenchStore.getState();
      const sc = wb.shortcuts;
      if (ev.key === "Escape" && wb.activeModal) {
        ev.preventDefault();
        wb.setActiveModal(null);
        return;
      }
      if (matchesShortcut(ev, sc.commandCenter)) {
        ev.preventDefault();
        wb.setActiveModal(wb.activeModal === "commandCenter" ? null : "commandCenter");
      } else if (matchesShortcut(ev, sc.newTask)) {
        ev.preventDefault();
        void useSessionStore.getState().createSession(client);
      } else if (matchesShortcut(ev, sc.fileSearch)) {
        ev.preventDefault();
        wb.requestFileSearchFocus();
      } else if (matchesShortcut(ev, sc.toggleSidePane)) {
        ev.preventDefault();
        wb.toggleSidePane();
      } else if (matchesShortcut(ev, sc.toggleTerminal)) {
        ev.preventDefault();
        wb.setActiveSideTab("terminal");
      } else if (matchesShortcut(ev, sc.openGitDiff)) {
        ev.preventDefault();
        wb.setActiveSideTab("diff");
      } else if (matchesShortcut(ev, sc.openTrajectory)) {
        ev.preventDefault();
        wb.setActiveModal(wb.activeModal === "trajectory" ? null : "trajectory");
      } else if (matchesShortcut(ev, sc.openUsage)) {
        ev.preventDefault();
        wb.openSettingsSection("usage");
      } else if (matchesShortcut(ev, sc.toggleTheme)) {
        ev.preventDefault();
        wb.toggleTheme();
      } else if (matchesShortcut(ev, sc.openSettings)) {
        ev.preventDefault();
        wb.setActiveModal(wb.activeModal === "settings" ? null : "settings");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    const cleanups: Array<() => void> = [];

    cleanups.push(
      client.on("projection", ({ topic, snapshot }) => {
        useSessionStore.getState().handleProjectionTopicUpdate(topic, snapshot);
      })
    );

    cleanups.push(
      client.on("engine/status", (status) => {
        useSessionStore.getState().setEngineStatus(status);
        if (status.state === "ready") {
          void useSessionStore.getState().refreshConfig(client).catch(() => {});
          void useSessionStore.getState().refreshSessions(client).catch(() => {});
          void useSessionStore.getState().refreshSlashCommands(client);
          void usePlatformStore.getState().refreshSandboxStatus(client);
          const wsKey = useSessionStore.getState().wsKey;
          if (wsKey) {
            void useSessionStore.getState().syncWorkspaceTopics(client, wsKey).catch(() => {});
          }
        }
      })
    );

    cleanups.push(
      client.on("session/event", ({ sessionId, event }) => {
        if (!event || typeof event !== "object") return;
        const type = String(event.type || "");
        const currentId = useSessionStore.getState().currentSessionId;
        if (type === "turn_started") {
          useSessionStore.getState().setSessionRunning(sessionId, true);
        } else if (type === "turn_done") {
          useSessionStore.getState().setSessionRunning(sessionId, false);
          void useSessionStore.getState().refreshSessions(client).catch(() => {});
          if (sessionId === currentId) {
            if (event.aborted) {
              pushToast("已停止当前任务", "info");
            } else if (!event.ok && event.error) {
              pushToast(`任务出错: ${String(event.error)}`, "error");
            }
            void usePlatformStore.getState().refreshCheckpoints(client, sessionId);
            void usePlatformStore.getState().refreshGit(client);
          }
        } else if (type === "skill_loaded" && event.name) {
          pushToast(`已加载技能 ${String(event.name)}`, "info");
        }
      })
    );

    cleanups.push(
      client.on(LOCAL_PLATFORM_METHODS.TERMINAL_DATA, ({ terminalId, data }) => {
        if (terminalId && typeof data === "string") {
          usePlatformStore.getState().appendTerminalData(terminalId, data);
        }
      })
    );

    cleanups.push(
      client.on(LOCAL_PLATFORM_METHODS.TERMINAL_EXIT, ({ terminalId, code, signal }) => {
        if (terminalId) {
          usePlatformStore.getState().markTerminalExited(terminalId, code ?? null, signal ?? null);
        }
      })
    );

    cleanups.push(
      client.on("connection", ({ connected, attempt, error }) => {
        if (!connected && attempt > 0 && error) {
          useSessionStore.getState().setEngineStatus({
            state: "restarting",
            message: `连接断开，第 ${attempt} 次重连中…`,
          });
        }
      })
    );

    client.connect();

    // Bootstrap workspace, config, sandbox status, sessions, conflated topics, and resume latest conversation.
    const bootstrap = async () => {
      try {
        const info = await client.getInfo();
        if (cancelled) return;
        const ws = typeof info.workspace === "string" ? info.workspace : "";
        const infoWsKey =
          typeof info.workspaceKey === "string" && info.workspaceKey.trim()
            ? info.workspaceKey.trim()
            : typeof info.workspaceIdentity === "string" && info.workspaceIdentity.trim()
              ? info.workspaceIdentity.trim()
              : undefined;
        if (ws) useSessionStore.getState().setWorkspace(ws, infoWsKey);
        if (client.mode === "electron") {
          useSessionStore.getState().setEngineStatus({
            state: info.engineReady ? "ready" : "starting",
          });
        } else {
          useSessionStore.getState().setEngineStatus({ state: "ready" });
        }
      } catch (err) {
        if (cancelled) return;
        useSessionStore.getState().setEngineStatus({
          state: "error",
          message: err instanceof Error ? err.message : String(err),
        });
      }

      if (cancelled) return;
      const activeWsKey = useSessionStore.getState().wsKey;

      await Promise.all([
        activeWsKey
          ? useSessionStore.getState().syncWorkspaceTopics(client, activeWsKey).catch(() => {})
          : Promise.resolve(),
        useSessionStore.getState().refreshConfig(client).catch(() => {}),
        useSessionStore.getState().refreshSessions(client).catch(() => {}),
        useSessionStore.getState().refreshSlashCommands(client),
        usePlatformStore.getState().refreshSandboxStatus(client),
        usePlatformStore.getState().loadDir(client, "."),
      ]);

      if (cancelled) return;
      const sessions = useSessionStore.getState().sessions;
      if (sessions.length > 0 && !useSessionStore.getState().currentSessionId) {
        await useSessionStore.getState().openSession(client, sessions[0].id).catch(() => {});
      }
    };

    void bootstrap();

    return () => {
      cancelled = true;
      for (const fn of cleanups) fn();
      void useSessionStore.getState().unsubscribeWorkspaceTopics(client).catch(() => {});
      if (!injectedClient) client.disconnect();
    };
  }, [client, injectedClient, pushToast]);

  // Global mouse handlers for resizable three-column splitters
  useEffect(() => {
    if (!dragTarget) return;
    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - dragStartRef.current.x;
      if (dragTarget === "left") {
        setSidebarWidth(dragStartRef.current.startWidth + dx);
      } else {
        setSidePaneWidth(dragStartRef.current.startWidth - dx);
      }
    };
    const onUp = () => setDragTarget(null);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
  }, [dragTarget, setSidebarWidth, setSidePaneWidth]);

  const handlePickWorkspace = useCallback(async () => {
    try {
      const res = await client.invoke<{ picked?: string; workspaceKey?: string }>(
        LOCAL_PLATFORM_METHODS.WORKSPACE_PICK,
        {}
      );
      if (!res?.picked) return;
      const currentWs = useSessionStore.getState().workspace;
      const next = resolveWorkspaceSwitch(currentWs, res.picked);
      if (!next.changed) return;

      const nextWsKey =
        typeof res.workspaceKey === "string" && res.workspaceKey.trim()
          ? res.workspaceKey.trim()
          : next.key;

      const prevTopic = useSessionStore.getState().subscribedTopic;
      if (prevTopic) await client.unsubscribeTopic(prevTopic);
      await useSessionStore.getState().unsubscribeWorkspaceTopics(client);

      client.setActiveWorkspaceKey?.(null);
      useSessionStore.getState().setWorkspace(next.workspace, nextWsKey);
      useSessionStore.getState().setCurrentSessionId(null);
      useSessionStore.getState().setSubscribedTopic(null);
      useSessionStore.getState().clearSnapshots();
      usePlatformStore.getState().resetWorkspaceCaches();
      useWorkbenchStore.getState().setActiveFilePath(null);

      await Promise.all([
        useSessionStore.getState().syncWorkspaceTopics(client, nextWsKey).catch(() => {}),
        useSessionStore.getState().refreshSessions(client).catch(() => {}),
        useSessionStore.getState().refreshSlashCommands(client),
        usePlatformStore.getState().loadDir(client, "."),
        usePlatformStore.getState().refreshGit(client),
      ]);
      const sessions = useSessionStore.getState().sessions;
      if (sessions.length > 0) {
        client.clearSnapshot(TOPICS.conversationTopic(sessions[0].id));
        await useSessionStore.getState().openSession(client, sessions[0].id).catch(() => {});
      }
      pushToast(`已切换工作区: ${next.workspace}`, "info");
    } catch {
      pushToast("Web 模式由服务端 --workspace 指定工作区", "info");
    }
  }, [client, pushToast]);

  return (
    <ErrorBoundary>
      <div className="ade-shell">
        <div className="ade-body">
          <Sidebar client={client} width={sidebarWidth} />
          <div
            className={`pane-resizer ${dragTarget === "left" ? "dragging" : ""}`}
            onMouseDown={(e) => {
              dragStartRef.current = { x: e.clientX, startWidth: sidebarWidth };
              setDragTarget("left");
            }}
            role="separator"
            aria-orientation="vertical"
            aria-label="调整左侧边栏宽度"
          />

          <main className="ade-center">
            <TopBar client={client} onPickWorkspace={() => void handlePickWorkspace()} />
            <ConversationPane client={client} />
            <Composer client={client} />
          </main>

          {sidePaneOpen && (
            <>
              <div
                className={`pane-resizer ${dragTarget === "right" ? "dragging" : ""}`}
                onMouseDown={(e) => {
                  dragStartRef.current = { x: e.clientX, startWidth: sidePaneWidth };
                  setDragTarget("right");
                }}
                role="separator"
                aria-orientation="vertical"
                aria-label="调整右侧工作台宽度"
              />
              <SidePane client={client} width={sidePaneWidth} />
            </>
          )}
        </div>
        <Modals client={client} />
      </div>
    </ErrorBoundary>
  );
};
