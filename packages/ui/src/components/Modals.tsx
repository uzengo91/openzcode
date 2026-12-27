import React, { useEffect, useMemo, useState } from "react";
import {
  APP_CONTROL_METHODS,
  CHANNELS_CONTROL_METHODS,
  type Mode,
} from "../lib/shared";
import {
  classifyChannelsError,
  classifyUpdateError,
  formatCountdown,
  normalizePairingResult,
  normalizeUpdateResult,
  sanitizeChannelStatus,
  type ClassifiedControlError,
} from "../lib/controls";
import { isLoopbackProviderUrl } from "../lib/commands";
import type { OpenZCodeClient } from "../transport/client";
import { usePlatformStore } from "../store/platform";
import { useSessionStore } from "../store/session";
import { useWorkbenchStore } from "../store/workbench";
import type {
  AutomationEntry,
  AutomationRunEntry,
  ChannelPairingResult,
  ChannelStatusResult,
  HookEntry,
  MarketplaceGroup,
  McpServerEntry,
  MemoryEntry,
  ProviderEntry,
  SettingsSectionId,
  SkillEntry,
  UpdateCheckResult,
} from "../types";
import { CommandCenterModal } from "./CommandCenterModal";
import {
  IconActivity,
  IconBarChart,
  IconBrain,
  IconClock,
  IconClose,
  IconCopy,
  IconGlobe,
  IconGrid,
  IconKeyboard,
  IconLink,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconShield,
  IconSun,
} from "./Icons";
import { RemoteWorkspacesModal } from "./RemoteWorkspacesModal";
import {
  AppearancePanel,
  BrowserComputerPanel,
  ShortcutsPanel,
  UsageStatsPanel,
} from "./SettingsPanels";
import { TrajectoryModal } from "./TrajectoryModal";

interface ModalsProps {
  client: OpenZCodeClient;
}

const PERM_MODES: Array<{ mode: Mode; desc: string }> = [
  { mode: "plan", desc: "先规划后执行，写操作会被拦截" },
  { mode: "ask", desc: "bash / 写文件等高危操作前请求确认" },
  { mode: "auto", desc: "工作区内常规变更自主执行，高危操作需确认" },
  { mode: "full", desc: "完全访问，自动放行全部工具（谨慎）" },
];

const PROVIDER_PRESETS: Array<{
  id: string;
  label: string;
  name: string;
  baseUrl: string;
  model: string;
  protocol: "openai" | "anthropic";
  local?: boolean;
}> = [
  { id: "openai", label: "OpenAI", name: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4.1", protocol: "openai" },
  { id: "anthropic", label: "Anthropic", name: "anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-4-20250514", protocol: "anthropic" },
  { id: "deepseek", label: "DeepSeek", name: "deepseek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", protocol: "openai" },
  { id: "zhipu-openai", label: "智谱 GLM (OpenAI)", name: "zhipu", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.5", protocol: "openai" },
  { id: "zhipu-anthropic", label: "智谱 GLM (Anthropic)", name: "zhipu-claude", baseUrl: "https://open.bigmodel.cn/api/anthropic", model: "glm-4.5", protocol: "anthropic" },
  { id: "openrouter", label: "OpenRouter", name: "openrouter", baseUrl: "https://openrouter.ai/api/v1", model: "anthropic/claude-sonnet-4", protocol: "openai" },
  { id: "ollama", label: "Ollama 本地", name: "ollama", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5-coder:14b", protocol: "openai", local: true },
  { id: "lmstudio", label: "LM Studio 本地", name: "lmstudio", baseUrl: "http://127.0.0.1:1234/v1", model: "local-model", protocol: "openai", local: true },
];

interface SettingsNavItem {
  id: SettingsSectionId;
  group: string;
  label: string;
  keywords: string;
  icon: React.ReactNode;
}

const SETTINGS_NAV_ITEMS: SettingsNavItem[] = [
  { id: "appearance", group: "通用与界面", label: "外观与字号", keywords: "theme font light dark system", icon: <IconSun size={13} /> },
  { id: "shortcuts", group: "通用与界面", label: "键盘快捷键", keywords: "keyboard shortcut keybinding", icon: <IconKeyboard size={13} /> },
  { id: "providers", group: "模型与能力", label: "模型与 Provider", keywords: "model provider api key openai anthropic glm", icon: <IconSettings size={13} /> },
  { id: "mcp", group: "模型与能力", label: "MCP 服务器", keywords: "mcp stdio http tool", icon: <IconLink size={13} /> },
  { id: "extensions", group: "模型与能力", label: "Skills 与命令", keywords: "skills slash commands", icon: <IconGrid size={13} /> },
  { id: "hooks", group: "模型与能力", label: "Hooks", keywords: "hooks lifecycle script", icon: <IconLink size={13} /> },
  { id: "memory", group: "模型与能力", label: "记忆 Memory", keywords: "memory md context", icon: <IconBrain size={13} /> },
  { id: "automations", group: "模型与能力", label: "自动化任务", keywords: "cron schedule automation", icon: <IconClock size={13} /> },
  { id: "remote", group: "连接与工具", label: "远程工作区", keywords: "ssh wsl docker remote", icon: <IconGlobe size={13} /> },
  { id: "channels", group: "连接与工具", label: "Bot 频道与配对", keywords: "telegram feishu wechat bot pair", icon: <IconGlobe size={13} /> },
  { id: "browser", group: "连接与工具", label: "浏览器与电脑操作", keywords: "browser computer use ax", icon: <IconActivity size={13} /> },
  { id: "usage", group: "观测与系统", label: "用量统计仪表盘", keywords: "usage tokens heatmap stats", icon: <IconBarChart size={13} /> },
  { id: "sandbox", group: "观测与系统", label: "权限与安全沙箱", keywords: "sandbox bwrap restricted mode permission", icon: <IconShield size={13} /> },
  { id: "updates", group: "观测与系统", label: "版本更新", keywords: "update release version", icon: <IconRefresh size={13} /> },
];

const SettingsModal: React.FC<{ client: OpenZCodeClient; onClose: () => void }> = ({
  client,
  onClose,
}) => {
  const config = useSessionStore((s) => s.config);
  const slashCommands = useSessionStore((s) => s.slashCommands);
  const effectiveMode = useSessionStore((s) => s.getEffectiveMode());
  const workspace = useSessionStore((s) => s.workspace);
  const refreshConfig = useSessionStore((s) => s.refreshConfig);
  const switchMode = useSessionStore((s) => s.switchMode);
  const sandboxStatus = usePlatformStore((s) => s.sandboxStatus);
  const refreshSandboxStatus = usePlatformStore((s) => s.refreshSandboxStatus);
  const setActiveModal = useWorkbenchStore((s) => s.setActiveModal);
  const settingsSection = useWorkbenchStore((s) => s.settingsSection);
  const setSettingsSection = useWorkbenchStore((s) => s.setSettingsSection);
  const pushToast = useWorkbenchStore((s) => s.pushToast);

  const [navQuery, setNavQuery] = useState("");
  const [mcpList, setMcpList] = useState<McpServerEntry[]>([]);
  const [skillsList, setSkillsList] = useState<SkillEntry[]>([]);
  const [editId, setEditId] = useState<string | null>(null);
  const [pfName, setPfName] = useState("");
  const [pfModel, setPfModel] = useState("");
  const [pfBaseUrl, setPfBaseUrl] = useState("");
  const [pfApiKey, setPfApiKey] = useState("");
  const [pfProtocol, setPfProtocol] = useState("openai");
  const [pfDefault, setPfDefault] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [mcpName, setMcpName] = useState("");
  const [mcpType, setMcpType] = useState("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpHeaders, setMcpHeaders] = useState("");
  const [mcpMsg, setMcpMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [channelStatus, setChannelStatus] = useState<ChannelStatusResult | null>(null);
  const [channelLoading, setChannelLoading] = useState(false);
  const [channelError, setChannelError] = useState<ClassifiedControlError | null>(null);
  const [pairChannel, setPairChannel] = useState("");
  const [pairingLoading, setPairingLoading] = useState(false);
  const [pairingResult, setPairingResult] = useState<ChannelPairingResult | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState<ClassifiedControlError | null>(null);

  const loadExtensions = async () => {
    const [mcp, skills] = await Promise.all([
      client.invoke<McpServerEntry[]>("mcp/list").catch(() => []),
      client.invoke<SkillEntry[]>("skills/list").catch(() => []),
    ]);
    setMcpList(Array.isArray(mcp) ? mcp : []);
    setSkillsList(Array.isArray(skills) ? skills : []);
  };

  const loadChannelStatus = async () => {
    setChannelLoading(true);
    try {
      const raw = await client.invoke<unknown>(CHANNELS_CONTROL_METHODS.CHANNELS_STATUS, {});
      setChannelStatus(sanitizeChannelStatus(raw));
      setChannelError(null);
    } catch (err) {
      setChannelError(classifyChannelsError(err));
    } finally {
      setChannelLoading(false);
    }
  };

  const handleGeneratePairingCode = async () => {
    setPairingLoading(true);
    try {
      const params: Record<string, unknown> = {};
      if (pairChannel) params.channel = pairChannel;
      const raw = await client.invoke<unknown>(CHANNELS_CONTROL_METHODS.CHANNELS_PAIR, params);
      const normalized = normalizePairingResult(raw, Date.now());
      if (!normalized) {
        setChannelError({ kind: "error", message: "服务端未返回有效配对码" });
      } else {
        setPairingResult(normalized);
        setNowMs(Date.now());
        setChannelError(null);
        void loadChannelStatus();
      }
    } catch (err) {
      setChannelError(classifyChannelsError(err));
    } finally {
      setPairingLoading(false);
    }
  };

  const handleCheckUpdate = async () => {
    setUpdateChecking(true);
    setUpdateError(null);
    try {
      const raw = await client.invoke<unknown>(APP_CONTROL_METHODS.APP_CHECK_UPDATE, {});
      setUpdateResult(normalizeUpdateResult(raw));
    } catch (err) {
      setUpdateResult(null);
      setUpdateError(classifyUpdateError(err, client.mode));
    } finally {
      setUpdateChecking(false);
    }
  };

  useEffect(() => {
    void refreshConfig(client);
    void refreshSandboxStatus(client);
    void loadExtensions();
    void loadChannelStatus();
  }, [client]);

  useEffect(() => {
    if (!pairingResult) return;
    if (pairingResult.expiresAt <= Date.now()) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [pairingResult]);

  const fillProvider = (p: ProviderEntry | null) => {
    setEditId(p?.id ?? null);
    setPfName(p?.name ?? "");
    setPfModel(p?.model ?? "");
    setPfBaseUrl(p?.baseUrl ?? "");
    setPfApiKey("");
    setPfProtocol(p?.protocol ?? "openai");
    setPfDefault(Boolean(p && config?.defaultProviderId === p.id));
    setTestMsg(null);
  };

  const handleSaveProvider = async () => {
    if (!pfBaseUrl.trim() || !pfModel.trim()) {
      pushToast("Base URL 与模型必填", "warn");
      return;
    }
    if (!editId && !pfApiKey.trim() && !isLoopbackProviderUrl(pfBaseUrl)) {
      pushToast("云端服务请填写 API Key（本地 Ollama/LM Studio 可留空）", "warn");
      return;
    }
    const payload: Record<string, unknown> = {
      ...(editId ? { id: editId } : {}),
      name: pfName.trim() || pfModel.trim(),
      model: pfModel.trim(),
      baseUrl: pfBaseUrl.trim(),
      protocol: pfProtocol,
      setDefault: pfDefault,
    };
    if (pfApiKey.trim()) payload.apiKey = pfApiKey.trim();
    try {
      await client.invoke("config/setProvider", payload);
      await refreshConfig(client);
      fillProvider(null);
      setTestMsg({ ok: true, text: "已保存" });
    } catch (err) {
      pushToast(`保存 Provider 失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const handleTestProvider = async () => {
    setTestMsg({ ok: true, text: "测试中…" });
    try {
      if (editId && !pfApiKey.trim()) {
        const res = await client.invoke<{ ok: boolean; message: string }>("config/testProvider", {
          idOrName: editId,
        });
        setTestMsg({ ok: res.ok, text: res.message });
      } else {
        const res = await client.invoke<{ ok: boolean; message: string }>("config/testProvider", {
          provider: {
            name: pfName.trim() || "test",
            model: pfModel.trim(),
            baseUrl: pfBaseUrl.trim(),
            apiKey: pfApiKey.trim(),
            protocol: pfProtocol,
          },
        });
        setTestMsg({ ok: res.ok, text: res.message });
      }
    } catch (err) {
      setTestMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleSaveMcp = async () => {
    const name = mcpName.trim();
    if (!name) {
      setMcpMsg({ ok: false, text: "名称必填" });
      return;
    }
    const entry: Record<string, unknown> = {};
    if (mcpType === "http") {
      if (!mcpUrl.trim()) {
        setMcpMsg({ ok: false, text: "URL 必填" });
        return;
      }
      entry.url = mcpUrl.trim();
      try {
        entry.headers = JSON.parse(mcpHeaders.trim() || "{}");
      } catch {
        setMcpMsg({ ok: false, text: "Headers JSON 无效" });
        return;
      }
    } else {
      const parts = mcpCommand.trim().split(/\s+/).filter(Boolean);
      if (!parts.length) {
        setMcpMsg({ ok: false, text: "启动命令必填" });
        return;
      }
      entry.command = parts[0];
      if (parts.length > 1) entry.args = parts.slice(1);
    }
    try {
      const existing = await client.invoke<{ servers?: Record<string, unknown> }>("mcp/userConfig");
      const servers = { ...(existing?.servers || {}), [name]: entry };
      await client.invoke("mcp/saveUserConfig", { servers });
      setMcpName("");
      setMcpCommand("");
      setMcpUrl("");
      setMcpHeaders("");
      setMcpMsg({ ok: true, text: "已保存并连接" });
      await loadExtensions();
    } catch (err) {
      setMcpMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  const providers = config?.providers ?? [];
  const filteredNav = useMemo(() => {
    const q = navQuery.trim().toLowerCase();
    if (!q) return SETTINGS_NAV_ITEMS;
    return SETTINGS_NAV_ITEMS.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q) ||
        item.keywords.toLowerCase().includes(q)
    );
  }, [navQuery]);

  const navGroups = useMemo(() => {
    const map = new Map<string, SettingsNavItem[]>();
    for (const item of filteredNav) {
      const list = map.get(item.group) || [];
      list.push(item);
      map.set(item.group, list);
    }
    return Array.from(map.entries());
  }, [filteredNav]);

  return (
    <div className="modal-dialog settings-dialog" data-testid="settings-modal">
      <div className="modal-head">
        <h2>设置</h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭设置">
          <IconClose size={15} />
        </button>
      </div>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分组">
          <div className="settings-nav-search">
            <IconSearch size={12} className="muted" />
            <input
              type="text"
              value={navQuery}
              onChange={(e) => setNavQuery(e.target.value)}
              placeholder="搜索设置项…"
              data-testid="settings-nav-search"
            />
          </div>

          {navGroups.length === 0 ? (
            <div className="faint" style={{ fontSize: 11.5, padding: "8px 6px" }}>
              无匹配设置项
            </div>
          ) : (
            navGroups.map(([group, items]) => (
              <div key={group} className="settings-nav-group">
                <div className="settings-nav-group-title">{group}</div>
                {items.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    data-testid={`settings-nav-${item.id}`}
                    className={`settings-nav-item ${settingsSection === item.id ? "active" : ""}`}
                    onClick={() => setSettingsSection(item.id)}
                  >
                    {item.icon}
                    <span className="truncate">{item.label}</span>
                  </button>
                ))}
              </div>
            ))
          )}

          <div className="settings-nav-foot faint mono">
            <div>@openzcode/ui</div>
            <div className="truncate" title={workspace || "-"}>
              ws: {workspace || "-"}
            </div>
          </div>
        </nav>

        <div className="settings-content">
          {settingsSection === "appearance" && <AppearancePanel />}

          {settingsSection === "shortcuts" && <ShortcutsPanel />}

          {settingsSection === "providers" && (
            <section className="modal-section" data-testid="settings-providers-section">
              <h3>模型服务 Providers</h3>
              {providers.length === 0 ? (
                <div className="faint" style={{ fontSize: 11.5 }}>暂无已配置 Provider，请在下方添加。</div>
              ) : (
                providers.map((p) => (
                  <div key={p.id} className="list-row">
                    <span style={{ fontWeight: 600 }}>{p.name}</span>
                    <span className="mono muted truncate" style={{ flex: 1 }}>
                      {p.model} @ {p.baseUrl} [{p.protocol}]
                    </span>
                    {p.id === config?.defaultProviderId && <span className="badge green">默认</span>}
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={async () => {
                        await client.invoke("config/setDefaultProvider", { idOrName: p.id });
                        await refreshConfig(client);
                      }}
                    >
                      默认
                    </button>
                    <button type="button" className="btn ghost sm" onClick={() => fillProvider(p)}>
                      编辑
                    </button>
                    <button
                      type="button"
                      className="btn danger sm"
                      onClick={async () => {
                        await client.invoke("config/removeProvider", { idOrName: p.id });
                        await refreshConfig(client);
                      }}
                    >
                      删除
                    </button>
                  </div>
                ))
              )}

              <div className="form-card">
                <div style={{ fontWeight: 600, fontSize: 12 }}>
                  {editId ? `编辑 Provider: ${pfName}` : "添加 Provider"}
                </div>
                {!editId && (
                  <div className="provider-presets" aria-label="快捷预设">
                    <span className="faint" style={{ fontSize: 11 }}>快捷预设:</span>
                    {PROVIDER_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className={`provider-preset-chip ${pfBaseUrl === preset.baseUrl ? "active" : ""}`}
                        onClick={() => {
                          setPfName(preset.name);
                          setPfBaseUrl(preset.baseUrl);
                          setPfModel(preset.model);
                          setPfProtocol(preset.protocol);
                          if (providers.length === 0) setPfDefault(true);
                          setTestMsg(null);
                        }}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                )}
                <div className="form-grid">
                  <label>
                    名称
                    <input value={pfName} onChange={(e) => setPfName(e.target.value)} placeholder="my-provider" />
                  </label>
                  <label>
                    模型
                    <input value={pfModel} onChange={(e) => setPfModel(e.target.value)} placeholder="model-id" />
                  </label>
                  <label className="span2">
                    Base URL
                    <input value={pfBaseUrl} onChange={(e) => setPfBaseUrl(e.target.value)} placeholder="https://host/v1" />
                  </label>
                  <label className="span2">
                    API Key
                    <input
                      type="password"
                      value={pfApiKey}
                      onChange={(e) => setPfApiKey(e.target.value)}
                      placeholder={
                        editId
                          ? "留空保持已保存密钥不变"
                          : isLoopbackProviderUrl(pfBaseUrl)
                            ? "本地服务（Ollama / LM Studio）可留空"
                            : "sk-…"
                      }
                    />
                  </label>
                  <label>
                    协议
                    <select value={pfProtocol} onChange={(e) => setPfProtocol(e.target.value)}>
                      <option value="openai">OpenAI 兼容</option>
                      <option value="anthropic">Anthropic 兼容</option>
                    </select>
                  </label>
                  <label style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 18 }}>
                    <input type="checkbox" checked={pfDefault} onChange={(e) => setPfDefault(e.target.checked)} />
                    <span>设为默认</span>
                  </label>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <button type="button" className="btn sm" onClick={() => void handleTestProvider()}>
                    测试连接
                  </button>
                  <span
                    style={{
                      flex: 1,
                      fontSize: 11.5,
                      color: testMsg ? (testMsg.ok ? "var(--green)" : "var(--red)") : undefined,
                    }}
                  >
                    {testMsg?.text || ""}
                  </span>
                  {editId && (
                    <button type="button" className="btn ghost sm" onClick={() => fillProvider(null)}>
                      取消编辑
                    </button>
                  )}
                  <button type="button" className="btn primary sm" onClick={() => void handleSaveProvider()}>
                    保存
                  </button>
                </div>
              </div>
            </section>
          )}

          {settingsSection === "mcp" && (
            <section className="modal-section" data-testid="settings-mcp-section">
              <h3>
                <span>MCP 服务器</span>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={async () => {
                    await client.invoke("mcp/reload").catch(() => {});
                    await loadExtensions();
                  }}
                >
                  <IconRefresh size={12} /> 重载
                </button>
              </h3>
              {mcpList.length === 0 ? (
                <div className="faint" style={{ fontSize: 11.5 }}>暂无 MCP 服务器</div>
              ) : (
                mcpList.map((m) => (
                  <div key={m.name} className="list-row">
                    <span className={`status-dot ${m.status === "running" ? "ready" : m.status === "error" ? "error" : "stopped"}`} />
                    <span style={{ fontWeight: 600 }}>{m.name}</span>
                    <span className="mono muted truncate" style={{ flex: 1 }}>
                      [{m.type}] {m.command || m.url || ""} · {m.toolCount ?? 0} 工具
                      {m.error ? ` · ${m.error}` : ""}
                    </span>
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={async () => {
                        await client.invoke("mcp/toggle", { name: m.name });
                        await loadExtensions();
                      }}
                    >
                      {m.enabled ? "禁用" : "启用"}
                    </button>
                  </div>
                ))
              )}
              <div className="form-card">
                <div className="form-grid">
                  <label>
                    名称
                    <input value={mcpName} onChange={(e) => setMcpName(e.target.value)} placeholder="my-mcp" />
                  </label>
                  <label>
                    类型
                    <select value={mcpType} onChange={(e) => setMcpType(e.target.value)}>
                      <option value="stdio">stdio</option>
                      <option value="http">http</option>
                    </select>
                  </label>
                  {mcpType === "stdio" ? (
                    <label className="span2">
                      启动命令
                      <input value={mcpCommand} onChange={(e) => setMcpCommand(e.target.value)} placeholder="node server.js --flag" />
                    </label>
                  ) : (
                    <>
                      <label className="span2">
                        URL
                        <input value={mcpUrl} onChange={(e) => setMcpUrl(e.target.value)} placeholder="https://host/mcp" />
                      </label>
                      <label className="span2">
                        Headers JSON
                        <input value={mcpHeaders} onChange={(e) => setMcpHeaders(e.target.value)} placeholder='{"authorization":"Bearer ..."}' />
                      </label>
                    </>
                  )}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span
                    style={{
                      flex: 1,
                      fontSize: 11.5,
                      color: mcpMsg ? (mcpMsg.ok ? "var(--green)" : "var(--red)") : undefined,
                    }}
                  >
                    {mcpMsg?.text || ""}
                  </span>
                  <button type="button" className="btn primary sm" onClick={() => void handleSaveMcp()}>
                    保存并连接
                  </button>
                </div>
              </div>
            </section>
          )}

          {settingsSection === "extensions" && (
            <section className="modal-section" data-testid="settings-extensions-section">
              <h3>技能 Skills</h3>
              {skillsList.length === 0 ? (
                <div className="faint" style={{ fontSize: 11.5 }}>暂无已发现技能</div>
              ) : (
                skillsList.map((s) => (
                  <div key={s.name} className="list-row">
                    <span className="status-dot ready" />
                    <span style={{ fontWeight: 600 }}>{s.name}</span>
                    <span className="muted truncate" style={{ flex: 1 }}>
                      {s.description || "(无描述)"} · {s.scope || "user"}
                    </span>
                  </div>
                ))
              )}
              <h3 style={{ marginTop: 10 }}>Slash 命令</h3>
              {slashCommands.length === 0 ? (
                <div className="faint" style={{ fontSize: 11.5 }}>暂无自定义 Slash 命令</div>
              ) : (
                slashCommands.map((c) => (
                  <div key={c.name} className="list-row">
                    <span className="badge mono blue">/{c.name}</span>
                    <span className="muted truncate" style={{ flex: 1 }}>
                      {c.description || "(无描述)"}
                    </span>
                    {c.source && <span className="faint mono" style={{ fontSize: 11 }}>{c.source}</span>}
                  </div>
                ))
              )}
            </section>
          )}

          {settingsSection === "hooks" && <HooksPanel client={client} />}

          {settingsSection === "memory" && <MemoryPanel client={client} />}

          {settingsSection === "automations" && <AutomationsPanel client={client} />}

          {settingsSection === "remote" && (
            <section className="modal-section" data-testid="settings-remote-section">
              <h3>远程工作区 Remote Workspaces</h3>
              <div className="list-row control-footer-row">
                <span className="muted" style={{ flex: "1 1 200px", minWidth: 0 }}>
                  通过 SSH / WSL / Docker 连接远程工作区（服务端需启用 <code className="md-inline-code">--allow-remote</code>）
                </span>
                <button
                  type="button"
                  className="btn sm"
                  data-testid="settings-open-remote-btn"
                  onClick={() => setActiveModal("remote")}
                >
                  <IconGlobe size={13} />
                  <span>管理远程工作区</span>
                </button>
              </div>
            </section>
          )}

          {settingsSection === "channels" && (
            <section className="modal-section" data-testid="settings-channels-section">
              <h3>
                <span>Bot 频道 Channels</span>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => void loadChannelStatus()}
                  disabled={channelLoading}
                  title="刷新频道状态"
                  aria-label="刷新频道状态"
                >
                  <IconRefresh size={13} />
                </button>
              </h3>

              {channelError && (
                <div
                  className={`inline-banner ${channelError.kind === "unsupported" ? "info" : "warn"}`}
                  role="status"
                  data-testid="channels-error-banner"
                >
                  {channelError.message}
                </div>
              )}

              {channelStatus && (
                <div className="form-card" data-testid="channels-status-card">
                  <div className="control-footer-row">
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      <span className="badge tabular">已绑定 {channelStatus.bindingCount}</span>
                      <span className="badge tabular">活跃配对码 {channelStatus.activePairingCount}</span>
                    </div>
                    <span className="faint" style={{ fontSize: 11 }}>已脱敏展示，不包含 token 或摘要</span>
                  </div>

                  {channelStatus.bindings.length === 0 ? (
                    <div className="faint" style={{ fontSize: 11.5 }}>暂无已绑定 Bot 会话</div>
                  ) : (
                    channelStatus.bindings.map((b, idx) => (
                      <div key={`${b.channel}:${idx}`} className="list-row remote-ws-row">
                        <span className="badge mono blue">{b.channel}</span>
                        <span className="mono muted" style={{ fontSize: 11.5 }}>
                          user: {b.maskedUserId}
                        </span>
                        <span className="mono muted" style={{ fontSize: 11.5 }}>
                          chat: {b.maskedChatId}
                        </span>
                        {b.sessionIdShort && (
                          <span className="faint mono" style={{ fontSize: 11 }}>
                            session: {b.sessionIdShort}
                          </span>
                        )}
                        {b.boundAt ? (
                          <span className="faint tabular" style={{ fontSize: 11, marginLeft: "auto" }}>
                            {new Date(b.boundAt).toISOString().slice(0, 16).replace("T", " ")}
                          </span>
                        ) : null}
                      </div>
                    ))
                  )}

                  <div className="channel-controls-row">
                    <select
                      aria-label="选择配对频道"
                      value={pairChannel}
                      onChange={(e) => setPairChannel(e.target.value)}
                      disabled={pairingLoading}
                    >
                      <option value="">全部平台</option>
                      <option value="telegram">Telegram</option>
                      <option value="feishu">Feishu / 飞书</option>
                      <option value="wechat">WeChat / 微信</option>
                    </select>
                    <button
                      type="button"
                      className="btn primary sm"
                      data-testid="channels-pair-btn"
                      disabled={pairingLoading}
                      onClick={() => void handleGeneratePairingCode()}
                    >
                      {pairingLoading ? "生成中…" : "生成配对码"}
                    </button>
                  </div>

                  {pairingResult && (() => {
                    const remainingMs = pairingResult.expiresAt - nowMs;
                    const expired = remainingMs <= 0;
                    return (
                      <div
                        className={`pair-code-box ${expired ? "expired" : ""}`}
                        data-testid="channels-pair-code"
                      >
                        <span className="pair-code-value">{expired ? "••••••" : pairingResult.code}</span>
                        <span className={`badge tabular ${expired ? "yellow" : "green"}`}>
                          {expired ? "已过期" : `剩余 ${formatCountdown(remainingMs)}`}
                        </span>
                        {pairingResult.channel && (
                          <span className="badge mono">{pairingResult.channel}</span>
                        )}
                        {!expired && (
                          <button
                            type="button"
                            className="btn ghost sm"
                            onClick={() => {
                              if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                                navigator.clipboard.writeText(pairingResult.code).then(
                                  () => pushToast("配对码已复制", "success"),
                                  () => pushToast("请手动选中复制配对码", "info")
                                );
                              } else {
                                pushToast("请手动选中复制配对码", "info");
                              }
                            }}
                          >
                            <IconCopy size={12} /> 复制
                          </button>
                        )}
                        <div className="faint" style={{ width: "100%", fontSize: 11 }}>
                          {expired ? (
                            "一次性配对码已过期，请重新生成。"
                          ) : (
                            <>
                              请在 Bot 对话中发送{" "}
                              <code className="md-inline-code">/pair {pairingResult.code}</code>{" "}
                              完成绑定（一次性有效）。
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })()}
                </div>
              )}

              {!channelStatus && !channelError && (
                <div className="faint" style={{ fontSize: 11.5 }}>
                  {channelLoading ? "正在读取频道状态…" : "点击刷新获取 Bot 频道状态。"}
                </div>
              )}
            </section>
          )}

          {settingsSection === "browser" && <BrowserComputerPanel client={client} />}

          {settingsSection === "usage" && <UsageStatsPanel client={client} />}

          {settingsSection === "sandbox" && (
            <>
              <section className="modal-section" data-testid="settings-sandbox-section">
                <h3>权限模式（与当前会话双向同步）</h3>
                <div className="perm-grid">
                  {PERM_MODES.map(({ mode, desc }) => (
                    <label
                      key={mode}
                      className={`perm-choice ${effectiveMode === mode ? "selected" : ""}`}
                    >
                      <input
                        type="radio"
                        name="settings-perm-mode"
                        value={mode}
                        checked={effectiveMode === mode}
                        onChange={() => {
                          switchMode(client, mode, true).catch((err) =>
                            pushToast(`切换模式失败: ${err instanceof Error ? err.message : String(err)}`, "error")
                          );
                        }}
                      />
                      <div>
                        <div className="mono" style={{ fontWeight: 600 }}>{mode}</div>
                        <div className="faint" style={{ fontSize: 11 }}>{desc}</div>
                      </div>
                    </label>
                  ))}
                </div>
              </section>

              <section className="modal-section">
                <h3>
                  <span>OS 命令沙箱状态</span>
                  <button type="button" className="icon-btn" onClick={() => void refreshSandboxStatus(client)}>
                    <IconRefresh size={13} />
                  </button>
                </h3>
                <div className="list-row">
                  <span className={`badge mono ${sandboxStatus?.available ? "green" : "yellow"}`}>
                    {sandboxStatus?.backend || "restricted"}
                  </span>
                  <span className="muted" style={{ flex: 1 }}>
                    平台: {sandboxStatus?.platform || "unknown"} ·{" "}
                    {sandboxStatus?.available
                      ? "已启用内核级工作区隔离"
                      : sandboxStatus?.reason || "未检测到原生沙箱，降级为 cwd + 权限门禁"}
                  </span>
                </div>
              </section>
            </>
          )}

          {settingsSection === "updates" && (
            <section className="modal-section" data-testid="settings-update-section">
              <h3>版本更新 Updates</h3>
              <div className="form-card">
                <div className="control-footer-row">
                  <span className="muted" style={{ fontSize: 12 }}>
                    检查 OpenZCode Desktop 最新发布版本（仅信任 HTTPS 官方链接）
                  </span>
                  <button
                    type="button"
                    className="btn sm"
                    data-testid="check-update-btn"
                    disabled={updateChecking}
                    onClick={() => void handleCheckUpdate()}
                  >
                    <IconRefresh size={12} />
                    <span>{updateChecking ? "检查中…" : "检查更新"}</span>
                  </button>
                </div>

                {updateError && (
                  <div
                    className={`inline-banner ${updateError.kind === "unsupported" ? "info" : "warn"}`}
                    role="status"
                    data-testid="update-error-banner"
                  >
                    {updateError.message}
                  </div>
                )}

                {updateResult && (
                  <div className="update-result-row" data-testid="update-result">
                    {updateResult.error ? (
                      <div className="inline-banner warn" role="status" style={{ width: "100%" }}>
                        检查更新未完成：{updateResult.error}
                      </div>
                    ) : updateResult.updateAvailable ? (
                      <>
                        <span className="badge blue">发现新版本</span>
                        <span className="mono" style={{ fontSize: 12 }}>
                          {updateResult.currentVersion ? `v${updateResult.currentVersion}` : "当前版本"} →{" "}
                          {updateResult.tagName || (updateResult.latestVersion ? `v${updateResult.latestVersion}` : "最新版")}
                        </span>
                        {updateResult.releaseUrl ? (
                          <a
                            href={updateResult.releaseUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn primary sm"
                            data-testid="update-release-link"
                          >
                            前往 HTTPS 发布页
                          </a>
                        ) : updateResult.blockedUnsafeUrl ? (
                          <span className="badge yellow">已拦截非 HTTPS 发布链接</span>
                        ) : null}
                      </>
                    ) : (
                      <div className="inline-banner success" style={{ width: "100%" }}>
                        <span>
                          已是最新版本
                          {updateResult.currentVersion ? ` (v${updateResult.currentVersion})` : ""}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
};

const AutomationsPanel: React.FC<{ client: OpenZCodeClient }> = ({ client }) => {
  const pushToast = useWorkbenchStore((s) => s.pushToast);
  const [list, setList] = useState<AutomationEntry[]>([]);
  const [runsById, setRunsById] = useState<Record<string, AutomationRunEntry[]>>({});
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [mode, setMode] = useState("ask");
  const [kind, setKind] = useState("cron");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [interval, setIntervalVal] = useState("60");
  const [unit, setUnit] = useState("minute");
  const [delayMinutes, setDelayMinutes] = useState("15");

  const load = async () => {
    try {
      const res = await client.invoke<AutomationEntry[]>("automation/list");
      setList(Array.isArray(res) ? res : []);
    } catch (err) {
      pushToast(`加载自动化失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  useEffect(() => {
    void load();
  }, [client]);

  const handleCreate = async () => {
    if (!title.trim() || !prompt.trim()) {
      pushToast("名称与提示词必填", "warn");
      return;
    }
    const params: Record<string, unknown> = {
      title: title.trim(),
      prompt: prompt.trim(),
      mode,
    };
    if (kind === "cron") params.cron = cron.trim();
    else if (kind === "every") {
      params.interval = Number(interval);
      params.intervalUnit = unit;
    } else {
      params.delayMinutes = Number(delayMinutes);
    }
    try {
      await client.invoke("automation/create", params);
      setTitle("");
      setPrompt("");
      pushToast("自动化已创建", "success");
      await load();
    } catch (err) {
      pushToast(`创建失败: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  return (
    <>
      <section className="modal-section" data-testid="settings-automations-section">
        <h3>
          <span>自动化任务 Automations</span>
          <button type="button" className="icon-btn" onClick={() => void load()} title="刷新">
            <IconRefresh size={13} />
          </button>
        </h3>
        {list.length === 0 ? (
          <div className="faint" style={{ fontSize: 12 }}>暂无自动化任务</div>
        ) : (
          list.map((a) => (
            <div key={a.id} className="form-card">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className={`status-dot ${a.enabled ? "ready" : "stopped"}`} />
                <strong style={{ flex: 1 }}>{a.name}</strong>
                <span className="badge mono">{a.mode}</span>
                <span className="badge tabular">已运行 {a.runCount}</span>
              </div>
              <div className="mono faint truncate">{a.prompt}</div>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  className="btn sm"
                  onClick={async () => {
                    await client.invoke("automation/runNow", { id: a.id });
                    pushToast("已触发运行", "info");
                    await load();
                  }}
                >
                  立即运行
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={async () => {
                    await client.invoke("automation/toggle", { id: a.id });
                    await load();
                  }}
                >
                  {a.enabled ? "暂停" : "启用"}
                </button>
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={async () => {
                    const runs = await client.invoke<AutomationRunEntry[]>("automation/runs", { id: a.id }).catch(() => []);
                    setRunsById((prev) => ({ ...prev, [a.id]: Array.isArray(runs) ? runs : [] }));
                  }}
                >
                  历史
                </button>
                <button
                  type="button"
                  className="btn danger sm"
                  onClick={async () => {
                    await client.invoke("automation/delete", { id: a.id });
                    await load();
                  }}
                >
                  删除
                </button>
              </div>
              {runsById[a.id] && (
                <div className="mono faint" style={{ fontSize: 11 }}>
                  {runsById[a.id].length === 0
                    ? "(无运行记录)"
                    : runsById[a.id].map((r, i) => (
                        <div key={i}>
                          {r.ok ? "✓" : "✗"} {r.startedAt || ""} {r.error || ""}
                        </div>
                      ))}
                </div>
              )}
            </div>
          ))
        )}
      </section>

      <section className="modal-section">
        <h3>新建自动化</h3>
        <div className="form-card">
          <div className="form-grid">
            <label>
              名称
              <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="每日变更简报" />
            </label>
            <label>
              模式
              <select value={mode} onChange={(e) => setMode(e.target.value)}>
                <option value="ask">ask</option>
                <option value="full">full (无人值守)</option>
              </select>
            </label>
            <label className="span2">
              提示词
              <textarea rows={2} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="检查 git 状态并生成简报" />
            </label>
            <label>
              调度类型
              <select value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="cron">cron</option>
                <option value="every">固定间隔</option>
                <option value="once">一次性延迟</option>
              </select>
            </label>
            {kind === "cron" ? (
              <label>
                cron 表达式
                <input value={cron} onChange={(e) => setCron(e.target.value)} />
              </label>
            ) : kind === "every" ? (
              <label>
                间隔
                <div style={{ display: "flex", gap: 6 }}>
                  <input style={{ width: 70 }} type="number" min={1} value={interval} onChange={(e) => setIntervalVal(e.target.value)} />
                  <select value={unit} onChange={(e) => setUnit(e.target.value)}>
                    <option value="minute">分钟</option>
                    <option value="hour">小时</option>
                    <option value="day">天</option>
                  </select>
                </div>
              </label>
            ) : (
              <label>
                延迟分钟
                <input type="number" min={1} value={delayMinutes} onChange={(e) => setDelayMinutes(e.target.value)} />
              </label>
            )}
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button type="button" className="btn primary sm" onClick={() => void handleCreate()}>
              创建
            </button>
          </div>
        </div>
      </section>
    </>
  );
};

const AutomationsModal: React.FC<{ client: OpenZCodeClient; onClose: () => void }> = ({
  client,
  onClose,
}) => (
  <div className="modal-dialog">
    <div className="modal-head">
      <h2>自动化任务</h2>
      <button type="button" className="icon-btn" onClick={onClose}>
        <IconClose size={15} />
      </button>
    </div>
    <div className="modal-body">
      <AutomationsPanel client={client} />
    </div>
  </div>
);

const MarketplaceModal: React.FC<{ client: OpenZCodeClient; onClose: () => void }> = ({
  client,
  onClose,
}) => {
  const pushToast = useWorkbenchStore((s) => s.pushToast);
  const [groups, setGroups] = useState<MarketplaceGroup[]>([]);
  const [srcName, setSrcName] = useState("");
  const [srcTarget, setSrcTarget] = useState("");

  const load = async () => {
    const res = await client.invoke<MarketplaceGroup[]>("marketplace/list").catch(() => []);
    setGroups(Array.isArray(res) ? res : []);
  };

  useEffect(() => {
    void load();
  }, [client]);

  const plugins = groups.flatMap((g) => g.plugins.map((p) => ({ group: g.name, plugin: p })));

  return (
    <div className="modal-dialog">
      <div className="modal-head">
        <h2>插件市场</h2>
        <div style={{ display: "flex", gap: 4 }}>
          <button type="button" className="icon-btn" onClick={() => void load()}>
            <IconRefresh size={14} />
          </button>
          <button type="button" className="icon-btn" onClick={onClose}>
            <IconClose size={15} />
          </button>
        </div>
      </div>
      <div className="modal-body">
        {plugins.length === 0 ? (
          <div className="faint" style={{ fontSize: 12 }}>市场暂无插件</div>
        ) : (
          <div className="market-grid">
            {plugins.map(({ group, plugin }) => (
              <div key={`${group}:${plugin.name}`} className="market-card">
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <strong>{plugin.name}</strong>
                  <span className="mono faint">v{plugin.version}</span>
                </div>
                <div className="muted" style={{ flex: 1, fontSize: 11.5 }}>{plugin.description || ""}</div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <span className="faint" style={{ fontSize: 11 }}>{group}</span>
                  <button
                    type="button"
                    className={`btn sm ${plugin._installed ? "" : "primary"}`}
                    onClick={async () => {
                      try {
                        await client.invoke("marketplace/install", { name: plugin.name, marketplace: group });
                        pushToast(`插件 ${plugin.name} 安装成功`, "success");
                        await load();
                      } catch (err) {
                        pushToast(`安装失败: ${err instanceof Error ? err.message : String(err)}`, "error");
                      }
                    }}
                  >
                    {plugin._installed ? "重装" : "安装"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="form-card">
          <div className="form-grid">
            <label>
              源名称
              <input value={srcName} onChange={(e) => setSrcName(e.target.value)} placeholder="my-market" />
            </label>
            <label>
              URL 或本地目录
              <input value={srcTarget} onChange={(e) => setSrcTarget(e.target.value)} placeholder="https://…/marketplace.json" />
            </label>
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn sm"
              onClick={async () => {
                const target = srcTarget.trim();
                if (!target) return;
                await client.invoke("marketplace/addSource", {
                  name: srcName.trim() || undefined,
                  url: /^https?:/i.test(target) ? target : undefined,
                  path: /^https?:/i.test(target) ? undefined : target,
                });
                setSrcName("");
                setSrcTarget("");
                await load();
              }}
            >
              添加源
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

const MemoryPanel: React.FC<{ client: OpenZCodeClient }> = ({ client }) => {
  const pushToast = useWorkbenchStore((s) => s.pushToast);
  const [list, setList] = useState<MemoryEntry[]>([]);
  const [detail, setDetail] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [desc, setDesc] = useState("");
  const [body, setBody] = useState("");

  const load = async () => {
    const res = await client.invoke<MemoryEntry[]>("memory/list").catch(() => []);
    setList(Array.isArray(res) ? res : []);
  };

  useEffect(() => {
    void load();
  }, [client]);

  return (
    <section className="modal-section" data-testid="settings-memory-section">
      <h3>记忆 Memory</h3>
      {list.length === 0 ? (
        <div className="faint" style={{ fontSize: 12 }}>暂无记忆条目</div>
      ) : (
        list.map((m) => (
          <div key={m.name} className="list-row">
            <span className="status-dot ready" />
            <strong>{m.name}</strong>
            <span className="muted truncate" style={{ flex: 1 }}>{m.description || ""}</span>
            <button
              type="button"
              className="btn ghost sm"
              onClick={async () => {
                const res = await client.invoke<{ output?: string }>("memory/read", { name: m.name }).catch(() => ({ output: "读取失败" }));
                setDetail(res?.output || "");
              }}
            >
              查看
            </button>
          </div>
        ))
      )}

      {detail !== null && (
        <pre
          style={{
            background: "var(--bg-code)",
            border: "1px solid var(--border)",
            borderRadius: 7,
            padding: 10,
            fontFamily: "var(--mono)",
            fontSize: 11.5,
            whiteSpace: "pre-wrap",
            maxHeight: 200,
            overflow: "auto",
          }}
        >
          {detail}
        </pre>
      )}

      <div className="form-card">
        <div className="form-grid">
          <label>
            标识
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="deploy-workflow" />
          </label>
          <label>
            摘要
            <input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="一句话说明" />
          </label>
          <label className="span2">
            内容
            <textarea rows={3} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Markdown 正文" />
          </label>
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button
            type="button"
            className="btn primary sm"
            onClick={async () => {
              if (!name.trim() || !body.trim()) {
                pushToast("标识与内容必填", "warn");
                return;
              }
              await client.invoke("memory/write", {
                name: name.trim(),
                description: desc.trim(),
                body: body.trim(),
              });
              setName("");
              setDesc("");
              setBody("");
              pushToast("记忆已保存", "success");
              await load();
            }}
          >
            保存
          </button>
        </div>
      </div>
    </section>
  );
};

const MemoryModal: React.FC<{ client: OpenZCodeClient; onClose: () => void }> = ({
  client,
  onClose,
}) => (
  <div className="modal-dialog">
    <div className="modal-head">
      <h2>记忆</h2>
      <button type="button" className="icon-btn" onClick={onClose}>
        <IconClose size={15} />
      </button>
    </div>
    <div className="modal-body">
      <MemoryPanel client={client} />
    </div>
  </div>
);

const HooksPanel: React.FC<{ client: OpenZCodeClient }> = ({ client }) => {
  const [list, setList] = useState<HookEntry[]>([]);

  useEffect(() => {
    void client
      .invoke<HookEntry[]>("hooks/list")
      .then((res) => setList(Array.isArray(res) ? res : []))
      .catch(() => setList([]));
  }, [client]);

  return (
    <section className="modal-section" data-testid="settings-hooks-section">
      <h3>Hooks</h3>
      <div className="faint" style={{ fontSize: 12 }}>
        钩子脚本位于 <code className="md-inline-code">~/.openzcode/hooks/</code>、项目{" "}
        <code className="md-inline-code">.openzcode/hooks/</code> 或插件目录。
      </div>
      {list.length === 0 ? (
        <div className="faint" style={{ fontSize: 12 }}>暂无已注册 Hooks</div>
      ) : (
        list.map((h, idx) => (
          <div key={`${h.name}:${idx}`} className="list-row">
            <span className={`status-dot ${h.scope === "project" ? "ready" : "starting"}`} />
            <span className="mono" style={{ fontWeight: 600 }}>
              {h.event}
              {h.tool ? `:${h.tool}` : ""}
            </span>
            <span className="muted" style={{ flex: 1 }}>
              {h.name} · {h.scope}
            </span>
          </div>
        ))
      )}
    </section>
  );
};

const HooksModal: React.FC<{ client: OpenZCodeClient; onClose: () => void }> = ({
  client,
  onClose,
}) => (
  <div className="modal-dialog">
    <div className="modal-head">
      <h2>Hooks</h2>
      <button type="button" className="icon-btn" onClick={onClose}>
        <IconClose size={15} />
      </button>
    </div>
    <div className="modal-body">
      <HooksPanel client={client} />
    </div>
  </div>
);

export const Modals: React.FC<ModalsProps> = ({ client }) => {
  const activeModal = useWorkbenchStore((s) => s.activeModal);
  const setActiveModal = useWorkbenchStore((s) => s.setActiveModal);

  if (!activeModal) return null;
  const close = () => setActiveModal(null);

  if (activeModal === "commandCenter") {
    return <CommandCenterModal client={client} onClose={close} />;
  }
  if (activeModal === "trajectory") {
    return <TrajectoryModal onClose={close} />;
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      {activeModal === "settings" && <SettingsModal client={client} onClose={close} />}
      {activeModal === "automations" && <AutomationsModal client={client} onClose={close} />}
      {activeModal === "marketplace" && <MarketplaceModal client={client} onClose={close} />}
      {activeModal === "memory" && <MemoryModal client={client} onClose={close} />}
      {activeModal === "hooks" && <HooksModal client={client} onClose={close} />}
      {activeModal === "remote" && <RemoteWorkspacesModal client={client} onClose={close} />}
    </div>
  );
};
