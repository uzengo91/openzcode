import React, { useEffect, useMemo, useRef, useState } from "react";
import type { OpenZCodeClient } from "../transport/client";
import { formatShortcutLabel } from "../lib/shortcuts";
import { usePlatformStore } from "../store/platform";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import type { SettingsSectionId } from "../types";
import { IconSearch } from "./Icons";

interface CommandCenterModalProps {
  client: OpenZCodeClient;
  onClose: () => void;
}

interface PaletteEntry {
  id: string;
  group: string;
  label: string;
  subtitle?: string;
  shortcut?: string;
  keywords?: string;
  run: () => void | Promise<void>;
}

const SETTINGS_ENTRIES: Array<{ id: SettingsSectionId; label: string; keywords: string }> = [
  { id: "appearance", label: "设置 · 外观与字号", keywords: "theme font light dark system" },
  { id: "providers", label: "设置 · 模型与 Provider", keywords: "model api key openai anthropic glm" },
  { id: "mcp", label: "设置 · MCP 服务器", keywords: "mcp server stdio http" },
  { id: "extensions", label: "设置 · Skills 与 Commands", keywords: "skills slash commands" },
  { id: "hooks", label: "设置 · Hooks", keywords: "hooks lifecycle" },
  { id: "memory", label: "设置 · 记忆 Memory", keywords: "memory md" },
  { id: "automations", label: "设置 · 自动化任务", keywords: "cron schedule automation" },
  { id: "remote", label: "设置 · 远程工作区", keywords: "ssh wsl docker remote" },
  { id: "channels", label: "设置 · Bot 频道与配对", keywords: "telegram feishu wechat bot pair" },
  { id: "shortcuts", label: "设置 · 键盘快捷键", keywords: "keyboard shortcut keybinding" },
  { id: "usage", label: "设置 · 用量统计仪表盘", keywords: "usage tokens heatmap stats" },
  { id: "browser", label: "设置 · 浏览器与电脑操作", keywords: "browser computer use ax" },
  { id: "updates", label: "设置 · 检查更新", keywords: "update release version" },
  { id: "sandbox", label: "设置 · 安全沙箱", keywords: "sandbox bwrap restricted" },
];

export const CommandCenterModal: React.FC<CommandCenterModalProps> = ({ client, onClose }) => {
  const sessions = useSessionStore((s) => s.sessions);
  const slashCommands = useSessionStore((s) => s.slashCommands);
  const createSession = useSessionStore((s) => s.createSession);
  const openSession = useSessionStore((s) => s.openSession);
  const setDraft = useSessionStore((s) => s.setDraft);
  const draft = useSessionStore((s) => s.draft);

  const knownFiles = usePlatformStore((s) => s.knownFiles);
  const readFile = usePlatformStore((s) => s.readFile);

  const shortcuts = useWorkbenchStore((s) => s.shortcuts);
  const setActiveSideTab = useWorkbenchStore((s) => s.setActiveSideTab);
  const openFileTab = useWorkbenchStore((s) => s.openFileTab);
  const toggleSidePane = useWorkbenchStore((s) => s.toggleSidePane);
  const toggleTheme = useWorkbenchStore((s) => s.toggleTheme);
  const setActiveModal = useWorkbenchStore((s) => s.setActiveModal);
  const openSettingsSection = useWorkbenchStore((s) => s.openSettingsSection);
  const requestFileSearchFocus = useWorkbenchStore((s) => s.requestFileSearchFocus);

  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const entries = useMemo<PaletteEntry[]>(() => {
    const out: PaletteEntry[] = [
      {
        id: "act:new-task",
        group: "快捷操作",
        label: "新建任务",
        shortcut: formatShortcutLabel(shortcuts.newTask, isMac),
        keywords: "new task session",
        run: () => void createSession(client),
      },
      {
        id: "act:file-search",
        group: "快捷操作",
        label: "搜索工作区文件",
        shortcut: formatShortcutLabel(shortcuts.fileSearch, isMac),
        keywords: "search file open",
        run: () => requestFileSearchFocus(),
      },
      {
        id: "act:toggle-theme",
        group: "快捷操作",
        label: "切换深色 / 浅色主题",
        shortcut: formatShortcutLabel(shortcuts.toggleTheme, isMac),
        keywords: "theme dark light zai",
        run: () => toggleTheme(),
      },
      {
        id: "act:toggle-side",
        group: "视图切换",
        label: "折叠 / 展开右侧工作台",
        shortcut: formatShortcutLabel(shortcuts.toggleSidePane, isMac),
        keywords: "sidebar right pane toggle",
        run: () => toggleSidePane(),
      },
      {
        id: "act:tab-files",
        group: "视图切换",
        label: "打开 Files 文件浏览器",
        keywords: "files explorer tree",
        run: () => setActiveSideTab("files"),
      },
      {
        id: "act:tab-diff",
        group: "视图切换",
        label: "打开 Git Diff / Graph / Checkpoints",
        shortcut: formatShortcutLabel(shortcuts.openGitDiff, isMac),
        keywords: "git diff branch commit graph checkpoint",
        run: () => setActiveSideTab("diff"),
      },
      {
        id: "act:tab-terminal",
        group: "视图切换",
        label: "打开 Terminal 终端",
        shortcut: formatShortcutLabel(shortcuts.toggleTerminal, isMac),
        keywords: "terminal shell cmd bash",
        run: () => setActiveSideTab("terminal"),
      },
      {
        id: "act:tab-preview",
        group: "视图切换",
        label: "打开 Preview 预览",
        keywords: "preview browser url",
        run: () => setActiveSideTab("preview"),
      },
      {
        id: "act:trajectory",
        group: "诊断与观测",
        label: "打开模型轨迹时间线 (Trajectory)",
        shortcut: formatShortcutLabel(shortcuts.openTrajectory, isMac),
        keywords: "trajectory trace timeline debug",
        run: () => setActiveModal("trajectory"),
      },
      {
        id: "act:usage",
        group: "诊断与观测",
        label: "打开用量统计仪表盘 (Usage Stats)",
        shortcut: formatShortcutLabel(shortcuts.openUsage, isMac),
        keywords: "usage token stats heatmap",
        run: () => openSettingsSection("usage"),
      },
      {
        id: "act:remote",
        group: "快捷操作",
        label: "管理远程工作区 (SSH / WSL / Docker)",
        keywords: "remote ssh wsl docker",
        run: () => setActiveModal("remote"),
      },
    ];

    for (const sec of SETTINGS_ENTRIES) {
      out.push({
        id: `set:${sec.id}`,
        group: "设置分组",
        label: sec.label,
        keywords: sec.keywords,
        run: () => openSettingsSection(sec.id),
      });
    }

    for (const cmd of slashCommands) {
      out.push({
        id: `cmd:${cmd.name}`,
        group: "Slash 命令",
        label: `/${cmd.name}`,
        subtitle: cmd.description || cmd.source,
        keywords: `command slash ${cmd.name}`,
        run: () => setDraft(draft ? `${draft} /${cmd.name} ` : `/${cmd.name} `),
      });
    }

    for (const s of sessions.slice(0, 30)) {
      out.push({
        id: `sess:${s.id}`,
        group: "任务会话",
        label: s.title || "新会话",
        subtitle: s.archived ? "已归档" : s.workspace?.split(/[\\/]/).pop(),
        keywords: `session task ${s.title || ""}`,
        run: () => void openSession(client, s.id),
      });
    }

    for (const f of knownFiles.slice(0, 80)) {
      out.push({
        id: `file:${f}`,
        group: "工作区文件",
        label: f.split("/").pop() || f,
        subtitle: f,
        keywords: f,
        run: () => {
          openFileTab(f);
          void readFile(client, f);
        },
      });
    }

    return out;
  }, [
    client,
    createSession,
    draft,
    isMac,
    knownFiles,
    openFileTab,
    openSession,
    openSettingsSection,
    readFile,
    requestFileSearchFocus,
    sessions,
    setActiveModal,
    setActiveSideTab,
    setDraft,
    shortcuts,
    slashCommands,
    toggleSidePane,
    toggleTheme,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries.slice(0, 40);
    return entries
      .filter(
        (e) =>
          e.label.toLowerCase().includes(q) ||
          (e.subtitle || "").toLowerCase().includes(q) ||
          (e.keywords || "").toLowerCase().includes(q) ||
          e.group.toLowerCase().includes(q)
      )
      .slice(0, 50);
  }, [entries, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const execute = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    onClose();
    void entry.run();
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose} data-testid="command-center-modal">
      <div className="modal-dialog cmd-palette" onMouseDown={(e) => e.stopPropagation()}>
        <div className="cmd-palette-input-row">
          <IconSearch size={15} className="muted" />
          <input
            ref={inputRef}
            type="text"
            className="cmd-palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索命令、面板、设置、任务或文件…"
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIndex((i) => Math.min(i + 1, Math.max(0, filtered.length - 1)));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIndex((i) => Math.max(i - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                execute(filtered[selectedIndex]);
              } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              }
            }}
          />
          <kbd className="kbd-chip">Esc</kbd>
        </div>

        <div className="cmd-palette-list" role="listbox">
          {filtered.length === 0 ? (
            <div className="pane-empty" style={{ padding: 28 }}>
              未找到匹配项
            </div>
          ) : (
            filtered.map((entry, idx) => {
              const prev = filtered[idx - 1];
              const showGroup = !prev || prev.group !== entry.group;
              return (
                <React.Fragment key={entry.id}>
                  {showGroup && <div className="cmd-group-label">{entry.group}</div>}
                  <button
                    type="button"
                    role="option"
                    aria-selected={idx === selectedIndex}
                    className={`cmd-item ${idx === selectedIndex ? "selected" : ""}`}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => execute(entry)}
                  >
                    <span className="cmd-item-label truncate">{entry.label}</span>
                    {entry.subtitle && (
                      <span className="cmd-item-sub mono truncate">{entry.subtitle}</span>
                    )}
                    {entry.shortcut && <kbd className="kbd-chip">{entry.shortcut}</kbd>}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
