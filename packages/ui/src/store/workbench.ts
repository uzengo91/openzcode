import { create } from "zustand";
import type { ModalId, SidePaneTab, ThemeMode, ToastItem } from "../types";

export interface WorkbenchState {
  sidebarWidth: number;
  sidePaneWidth: number;
  sidePaneOpen: boolean;
  activeSideTab: SidePaneTab;
  openFileTabs: string[];
  activeFilePath: string | null;
  theme: ThemeMode;
  activeModal: ModalId;
  toasts: ToastItem[];

  setSidebarWidth: (width: number) => void;
  setSidePaneWidth: (width: number) => void;
  setSidePaneOpen: (open: boolean) => void;
  toggleSidePane: () => void;
  setActiveSideTab: (tab: SidePaneTab) => void;
  openFileTab: (filePath: string) => void;
  closeFileTab: (filePath: string) => void;
  setActiveFilePath: (filePath: string | null) => void;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setActiveModal: (modal: ModalId) => void;
  pushToast: (message: string, level?: ToastItem["level"]) => string;
  dismissToast: (id: string) => void;
}

const MIN_SIDEBAR = 200;
const MAX_SIDEBAR = 400;
const MIN_SIDE_PANE = 280;
const MAX_SIDE_PANE = 760;

function readInitialTheme(): ThemeMode {
  try {
    const saved = typeof localStorage !== "undefined" ? localStorage.getItem("oz-theme") : null;
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Ignore storage access errors in restricted sandboxes.
  }
  return "dark";
}

function applyThemeToDom(theme: ThemeMode): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.classList.remove("theme-zai-dark", "theme-zai-light");
    document.documentElement.classList.add(theme === "light" ? "theme-zai-light" : "theme-zai-dark");
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem("oz-theme", theme);
    }
  } catch {
    // Ignore storage write errors.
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

export const useWorkbenchStore = create<WorkbenchState>((set) => ({
  sidebarWidth: initialWidths.sidebarWidth,
  sidePaneWidth: initialWidths.sidePaneWidth,
  sidePaneOpen: true,
  activeSideTab: "files",
  openFileTabs: [],
  activeFilePath: null,
  theme: readInitialTheme(),
  activeModal: null,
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

  setTheme: (theme) => {
    applyThemeToDom(theme);
    set({ theme });
  },

  toggleTheme: () =>
    set((s) => {
      const next: ThemeMode = s.theme === "dark" ? "light" : "dark";
      applyThemeToDom(next);
      return { theme: next };
    }),

  setActiveModal: (modal) => set({ activeModal: modal }),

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
