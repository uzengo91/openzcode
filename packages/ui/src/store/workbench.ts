import { create } from "zustand";
import {
  getDefaultShortcutMap,
  loadShortcutMap,
  saveShortcutMap,
  type ShortcutActionId,
  type ShortcutMap,
} from "../lib/shortcuts";
import type { ModalId, SettingsSectionId, SidePaneTab, ThemeMode, ThemePreference, ToastItem } from "../types";

export interface WorkbenchState {
  sidebarWidth: number;
  sidePaneWidth: number;
  sidePaneOpen: boolean;
  activeSideTab: SidePaneTab;
  openFileTabs: string[];
  activeFilePath: string | null;
  themePreference: ThemePreference;
  theme: ThemeMode;
  uiFontSize: number;
  codeFontSize: number;
  wrapLines: boolean;
  activeModal: ModalId;
  settingsSection: SettingsSectionId;
  shortcuts: ShortcutMap;
  fileSearchFocusTick: number;
  toasts: ToastItem[];

  setSidebarWidth: (width: number) => void;
  setSidePaneWidth: (width: number) => void;
  setSidePaneOpen: (open: boolean) => void;
  toggleSidePane: () => void;
  setActiveSideTab: (tab: SidePaneTab) => void;
  openFileTab: (filePath: string) => void;
  closeFileTab: (filePath: string) => void;
  setActiveFilePath: (filePath: string | null) => void;
  setThemePreference: (pref: ThemePreference) => void;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setUiFontSize: (px: number) => void;
  setCodeFontSize: (px: number) => void;
  setWrapLines: (wrap: boolean) => void;
  setActiveModal: (modal: ModalId) => void;
  openSettingsSection: (section: SettingsSectionId) => void;
  setSettingsSection: (section: SettingsSectionId) => void;
  setShortcutBinding: (id: ShortcutActionId, binding: string) => void;
  resetShortcuts: () => void;
  requestFileSearchFocus: () => void;
  pushToast: (message: string, level?: ToastItem["level"]) => string;
  dismissToast: (id: string) => void;
}

const MIN_SIDEBAR = 200;
const MAX_SIDEBAR = 400;
const MIN_SIDE_PANE = 280;
const MAX_SIDE_PANE = 760;

export function resolveSystemTheme(): ThemeMode {
  try {
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
    }
  } catch {
    // Ignore media query errors.
  }
  return "dark";
}

function readInitialThemePreference(): ThemePreference {
  try {
    const saved = typeof localStorage !== "undefined" ? localStorage.getItem("oz-theme-pref") : null;
    if (saved === "system" || saved === "light" || saved === "dark") return saved;
    const legacy = typeof localStorage !== "undefined" ? localStorage.getItem("oz-theme") : null;
    if (legacy === "light" || legacy === "dark") return legacy;
  } catch {
    // Ignore storage access errors in restricted sandboxes.
  }
  return "dark";
}

function readStoredNumber(key: string, fallback: number, min: number, max: number): number {
  try {
    const str = typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
    if (str === null || str.trim() === "") return fallback;
    const raw = Number(str);
    if (Number.isFinite(raw)) return Math.max(min, Math.min(max, Math.round(raw)));
  } catch {}
  return fallback;
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {}
  return fallback;
}

export function applyThemeToDom(theme: ThemeMode, pref?: ThemePreference): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.classList.remove("theme-zai-dark", "theme-zai-light");
    document.documentElement.classList.add(theme === "light" ? "theme-zai-light" : "theme-zai-dark");
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem("oz-theme", theme);
      if (pref) localStorage.setItem("oz-theme-pref", pref);
    }
  } catch {
    // Ignore storage write errors.
  }
}

export function applyAppearanceToDom(uiFontSize: number, codeFontSize: number): void {
  if (typeof document !== "undefined" && document.documentElement) {
    // Per ZCode DESIGN.md: only update --ui-font-size, never root html font-size.
    document.documentElement.style.setProperty("--ui-font-size", `${uiFontSize}px`);
    document.documentElement.style.setProperty("--code-font-size", `${codeFontSize}px`);
  }
}

function readInitialPaneWidths(): { sidebarWidth: number; sidePaneWidth: number } {
  if (typeof window !== "undefined" && window.innerWidth > 0 && window.innerWidth <= 1180) {
    return { sidebarWidth: 212, sidePaneWidth: 332 };
  }
  return { sidebarWidth: 256, sidePaneWidth: 440 };
}

let toastCounter = 0;
const initialWidths = readInitialPaneWidths();
const initialPref = readInitialThemePreference();
const initialTheme: ThemeMode = initialPref === "system" ? resolveSystemTheme() : initialPref;
const initialUiFontSize = readStoredNumber("oz-ui-font-size", 14, 12, 18);
const initialCodeFontSize = readStoredNumber("oz-code-font-size", 12, 11, 18);
const initialWrapLines = readStoredBool("oz-wrap-lines", false);

export const useWorkbenchStore = create<WorkbenchState>((set) => ({
  sidebarWidth: initialWidths.sidebarWidth,
  sidePaneWidth: initialWidths.sidePaneWidth,
  sidePaneOpen: true,
  activeSideTab: "files",
  openFileTabs: [],
  activeFilePath: null,
  themePreference: initialPref,
  theme: initialTheme,
  uiFontSize: initialUiFontSize,
  codeFontSize: initialCodeFontSize,
  wrapLines: initialWrapLines,
  activeModal: null,
  settingsSection: "appearance",
  shortcuts: loadShortcutMap(),
  fileSearchFocusTick: 0,
  toasts: [],

  setSidebarWidth: (width) =>
    set({ sidebarWidth: Math.max(MIN_SIDEBAR, Math.min(MAX_SIDEBAR, Math.round(width))) }),

  setSidePaneWidth: (width) =>
    set({ sidePaneWidth: Math.max(MIN_SIDE_PANE, Math.min(MAX_SIDE_PANE, Math.round(width))) }),

  setSidePaneOpen: (open) => set({ sidePaneOpen: open }),
  toggleSidePane: () => set((s) => ({ sidePaneOpen: !s.sidePaneOpen })),

  setActiveSideTab: (tab) => set({ activeSideTab: tab, sidePaneOpen: true }),

  openFileTab: (filePath) =>
    set((s) => ({
      openFileTabs: s.openFileTabs.includes(filePath)
        ? s.openFileTabs
        : [...s.openFileTabs, filePath],
      activeFilePath: filePath,
      activeSideTab: "files",
      sidePaneOpen: true,
    })),

  closeFileTab: (filePath) =>
    set((s) => {
      const nextTabs = s.openFileTabs.filter((p) => p !== filePath);
      const nextActive =
        s.activeFilePath === filePath
          ? nextTabs[nextTabs.length - 1] ?? null
          : s.activeFilePath;
      return { openFileTabs: nextTabs, activeFilePath: nextActive };
    }),

  setActiveFilePath: (filePath) => set({ activeFilePath: filePath }),

  setThemePreference: (pref) => {
    const resolved = pref === "system" ? resolveSystemTheme() : pref;
    applyThemeToDom(resolved, pref);
    set({ themePreference: pref, theme: resolved });
  },

  setTheme: (theme) => {
    applyThemeToDom(theme, theme);
    set({ themePreference: theme, theme });
  },

  toggleTheme: () =>
    set((s) => {
      const next: ThemeMode = s.theme === "dark" ? "light" : "dark";
      applyThemeToDom(next, next);
      return { themePreference: next, theme: next };
    }),

  setUiFontSize: (px) => {
    const clamped = Math.max(12, Math.min(18, Math.round(px)));
    try { localStorage.setItem("oz-ui-font-size", String(clamped)); } catch {}
    set((s) => {
      applyAppearanceToDom(clamped, s.codeFontSize);
      return { uiFontSize: clamped };
    });
  },

  setCodeFontSize: (px) => {
    const clamped = Math.max(11, Math.min(18, Math.round(px)));
    try { localStorage.setItem("oz-code-font-size", String(clamped)); } catch {}
    set((s) => {
      applyAppearanceToDom(s.uiFontSize, clamped);
      return { codeFontSize: clamped };
    });
  },

  setWrapLines: (wrap) => {
    try { localStorage.setItem("oz-wrap-lines", String(wrap)); } catch {}
    set({ wrapLines: wrap });
  },

  setActiveModal: (modal) => set({ activeModal: modal }),

  openSettingsSection: (section) => set({ activeModal: "settings", settingsSection: section }),
  setSettingsSection: (section) => set({ settingsSection: section }),

  setShortcutBinding: (id, binding) =>
    set((s) => {
      const next = { ...s.shortcuts, [id]: binding };
      saveShortcutMap(next);
      return { shortcuts: next };
    }),

  resetShortcuts: () => {
    const defaults = getDefaultShortcutMap();
    saveShortcutMap(defaults);
    set({ shortcuts: defaults });
  },

  requestFileSearchFocus: () =>
    set((s) => ({
      activeSideTab: "files",
      sidePaneOpen: true,
      fileSearchFocusTick: s.fileSearchFocusTick + 1,
    })),

  pushToast: (message, level = "info") => {
    toastCounter += 1;
    const id = `toast_${Date.now()}_${toastCounter}`;
    const item: ToastItem = { id, message, level, createdAt: Date.now() };
    set((s) => ({ toasts: [...s.toasts.slice(-4), item] }));
    if (typeof setTimeout === "function") {
      setTimeout(() => {
        useWorkbenchStore.getState().dismissToast(id);
      }, level === "error" ? 10_000 : 5_500);
    }
    return id;
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));
