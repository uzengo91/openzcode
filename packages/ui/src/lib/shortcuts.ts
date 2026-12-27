export type ShortcutActionId =
  | "commandCenter"
  | "newTask"
  | "toggleSidePane"
  | "openSettings"
  | "fileSearch"
  | "toggleTerminal"
  | "openGitDiff"
  | "openTrajectory"
  | "openUsage"
  | "toggleTheme";

export interface ShortcutDefinition {
  id: ShortcutActionId;
  label: string;
  category: string;
  defaultBinding: string; // e.g. "Mod+K", "Mod+Shift+G", "Mod+,"
}

export const SHORTCUT_DEFINITIONS: readonly ShortcutDefinition[] = [
  { id: "commandCenter", label: "打开命令面板", category: "导航", defaultBinding: "Mod+K" },
  { id: "newTask", label: "新建任务", category: "任务", defaultBinding: "Mod+N" },
  { id: "fileSearch", label: "搜索工作区文件", category: "导航", defaultBinding: "Mod+P" },
  { id: "toggleSidePane", label: "折叠/展开右侧工作台", category: "视图", defaultBinding: "Mod+B" },
  { id: "toggleTerminal", label: "切换终端面板", category: "视图", defaultBinding: "Mod+J" },
  { id: "openGitDiff", label: "打开 Git Diff / Graph", category: "视图", defaultBinding: "Mod+Shift+G" },
  { id: "openTrajectory", label: "打开模型轨迹时间线", category: "诊断", defaultBinding: "Mod+Shift+T" },
  { id: "openUsage", label: "打开用量统计", category: "诊断", defaultBinding: "Mod+Shift+U" },
  { id: "toggleTheme", label: "切换深色/浅色主题", category: "外观", defaultBinding: "Mod+Shift+L" },
  { id: "openSettings", label: "打开设置", category: "系统", defaultBinding: "Mod+," },
];

export type ShortcutMap = Record<ShortcutActionId, string>;

const STORAGE_KEY = "oz-shortcuts";

export function getDefaultShortcutMap(): ShortcutMap {
  const out = {} as ShortcutMap;
  for (const def of SHORTCUT_DEFINITIONS) {
    out[def.id] = def.defaultBinding;
  }
  return out;
}

export function loadShortcutMap(): ShortcutMap {
  const defaults = getDefaultShortcutMap();
  try {
    if (typeof localStorage === "undefined") return defaults;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const def of SHORTCUT_DEFINITIONS) {
      const val = parsed[def.id];
      if (typeof val === "string" && val.trim()) {
        defaults[def.id] = val.trim();
      }
    }
  } catch {
    // Ignore storage read errors.
  }
  return defaults;
}

export function saveShortcutMap(map: ShortcutMap): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore storage write errors.
  }
}

export function normalizeKeyEventBinding(ev: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}): string | null {
  const rawKey = ev.key || "";
  if (!rawKey || rawKey === "Control" || rawKey === "Meta" || rawKey === "Shift" || rawKey === "Alt") {
    return null;
  }
  const parts: string[] = [];
  if (ev.metaKey || ev.ctrlKey) parts.push("Mod");
  if (ev.altKey) parts.push("Alt");
  if (ev.shiftKey) parts.push("Shift");
  const key = rawKey.length === 1 ? rawKey.toUpperCase() : rawKey;
  parts.push(key);
  return parts.join("+");
}

export function matchesShortcut(
  ev: { key: string; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean },
  binding: string
): boolean {
  if (!binding) return false;
  const parts = binding.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  const needMod = parts.includes("Mod");
  const needAlt = parts.includes("Alt");
  const needShift = parts.includes("Shift");
  const keyToken = parts.find((p) => p !== "Mod" && p !== "Alt" && p !== "Shift");
  if (!keyToken) return false;
  const hasMod = Boolean(ev.metaKey || ev.ctrlKey);
  if (hasMod !== needMod) return false;
  if (Boolean(ev.altKey) !== needAlt) return false;
  if (Boolean(ev.shiftKey) !== needShift) return false;
  const evKey = (ev.key || "").length === 1 ? ev.key.toUpperCase() : ev.key;
  return evKey.toUpperCase() === keyToken.toUpperCase();
}

export function formatShortcutLabel(binding: string, isMac = false): string {
  if (!binding) return "";
  return binding
    .split("+")
    .map((part) => {
      if (part === "Mod") return isMac ? "⌘" : "Ctrl";
      if (part === "Shift") return isMac ? "⇧" : "Shift";
      if (part === "Alt") return isMac ? "⌥" : "Alt";
      return part;
    })
    .join(isMac ? "" : "+");
}
