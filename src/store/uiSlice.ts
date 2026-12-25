import { StateCreator } from "zustand";
import { VaultState } from "./useVaultStore";
import { setStoreValue } from "../lib/tauriStore";
import { flushEditor } from "../lib/editorBridge";

export interface ConfirmParams {
  title: string;
  message: string;
  /** Button labels; the defaults are "확인" and "변경 내용 버리기". */
  confirmLabel?: string;
  discardLabel?: string;
  onConfirm?: () => void;
  onDiscard?: () => void;
}

export interface Toast {
  id: number;
  message: string;
  kind: 'info' | 'error';
}

export type EditorMode = 'wysiwyg' | 'source';
export type SidebarView = 'explorer' | 'search' | 'bookmarks';
export type SidePanelView = 'outline' | 'backlinks';

export interface UISlice {
  skin: 'modern' | 'norton' | 'terminal';
  isSettingsOpen: boolean;
  isReadabilityOpen: boolean;
  bookmarks: string[];
  confirmModal: ConfirmParams & { isOpen: boolean };
  viewerSettings: {
    letterSpacing: number; // em
    lineHeight: number;    // multiplier
    fontScale: number;     // ratio (scaleX)
  };
  theme: 'dark' | 'light';
  showSidebarLogo: boolean;
  /** How markdown files are edited. Other files always use the source editor. */
  editorMode: EditorMode;
  sidebarView: SidebarView;
  isSidebarCollapsed: boolean;
  /** Filters the explorer tree by file name. */
  explorerFilter: string;
  /** Right-hand panel; null when closed. */
  sidePanel: SidePanelView | null;
  isQuickOpenOpen: boolean;
  /** Find bar over the current document. `findRequest` changes on every openFind call. */
  isFindOpen: boolean;
  findRequest: { id: number; query: string | null; occurrence: number };
  /** Document whose saved versions are shown; null when the dialog is closed. */
  historyPath: string | null;
  toasts: Toast[];
  aiTranslateLanguage: string;
  aiPresets: string[];

  setSkin: (skin: 'modern' | 'norton' | 'terminal') => Promise<void>;
  setSettingsOpen: (isOpen: boolean) => void;
  setReadabilityOpen: (isOpen: boolean) => void;
  toggleBookmark: (path: string) => Promise<void>;
  setBookmarks: (paths: string[]) => Promise<void>;
  showConfirm: (params: ConfirmParams) => void;
  hideConfirm: () => void;
  setViewerSettings: (settings: Partial<UISlice['viewerSettings']>) => Promise<void>;
  resetViewerSettings: () => Promise<void>;
  setTheme: (theme: 'dark' | 'light') => Promise<void>;
  setShowSidebarLogo: (show: boolean) => Promise<void>;
  setEditorMode: (mode: EditorMode) => Promise<void>;
  /** Show a sidebar view, expanding the sidebar if needed. */
  setSidebarView: (view: SidebarView) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setExplorerFilter: (filter: string) => void;
  setSidePanel: (view: SidePanelView | null) => Promise<void>;
  setQuickOpenOpen: (isOpen: boolean) => void;
  /** Open the find bar, optionally with a query and the match to go to. */
  openFind: (query?: string, occurrence?: number) => void;
  closeFind: () => void;
  setHistoryPath: (path: string | null) => void;
  showToast: (message: string, kind?: Toast['kind']) => void;
  dismissToast: (id: number) => void;
  setAiTranslateLanguage: (language: string) => Promise<void>;
  setAiPresets: (presets: string[]) => Promise<void>;
}

const DEFAULT_VIEWER_SETTINGS = {
  letterSpacing: 0,
  lineHeight: 1.6,
  fontScale: 1.0,
};

const TOAST_MS = 5000;
let nextToastId = 1;

export const createUISlice: StateCreator<VaultState, [], [], UISlice> = (set, get) => ({
  skin: 'modern',
  isSettingsOpen: false,
  isReadabilityOpen: false,
  bookmarks: [],
  confirmModal: { isOpen: false, title: "", message: "" },
  viewerSettings: DEFAULT_VIEWER_SETTINGS,
  theme: 'dark',
  showSidebarLogo: true,
  editorMode: 'wysiwyg',
  sidebarView: 'explorer',
  isSidebarCollapsed: false,
  explorerFilter: "",
  sidePanel: null,
  isQuickOpenOpen: false,
  isFindOpen: false,
  findRequest: { id: 0, query: null, occurrence: 0 },
  historyPath: null,
  toasts: [],
  aiTranslateLanguage: "한국어",
  aiPresets: [],

  setSkin: async (skin) => {
    document.documentElement.setAttribute('data-skin', skin);
    set({ skin });
    await setStoreValue("skin", skin);
  },

  setSettingsOpen: (isOpen) => set({ isSettingsOpen: isOpen }),
  setReadabilityOpen: (isOpen) => set({ isReadabilityOpen: isOpen }),

  toggleBookmark: async (path) => {
    const { bookmarks } = get();
    await get().setBookmarks(
      bookmarks.includes(path) ? bookmarks.filter((p) => p !== path) : [...bookmarks, path]
    );
  },

  setBookmarks: async (paths) => {
    set({ bookmarks: paths });
    await setStoreValue("bookmarks", paths);
  },

  showConfirm: (params) => set({ confirmModal: { isOpen: true, ...params } }),
  hideConfirm: () => set({ confirmModal: { isOpen: false, title: "", message: "" } }),

  setViewerSettings: async (newSettings) => {
    const updated = { ...get().viewerSettings, ...newSettings };
    set({ viewerSettings: updated });
    await setStoreValue("viewerSettings", updated);
  },

  resetViewerSettings: async () => {
    set({ viewerSettings: DEFAULT_VIEWER_SETTINGS });
    await setStoreValue("viewerSettings", DEFAULT_VIEWER_SETTINGS);
  },

  setTheme: async (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    set({ theme });
    await setStoreValue("theme", theme);
  },

  setShowSidebarLogo: async (show) => {
    set({ showSidebarLogo: show });
    await setStoreValue("showSidebarLogo", show);
  },

  setEditorMode: async (mode) => {
    // The other editor starts from the store, so it must hold the latest text.
    flushEditor();
    set({ editorMode: mode });
    await setStoreValue("editorMode", mode);
  },

  setSidebarView: (view) => set({ sidebarView: view, isSidebarCollapsed: false }),
  setSidebarCollapsed: (collapsed) => set({ isSidebarCollapsed: collapsed }),
  setExplorerFilter: (filter) => set({ explorerFilter: filter }),

  setSidePanel: async (view) => {
    set({ sidePanel: view });
    await setStoreValue("sidePanel", view);
  },

  setQuickOpenOpen: (isOpen) => set({ isQuickOpenOpen: isOpen }),

  openFind: (query, occurrence = 0) =>
    set((s) => ({
      isFindOpen: true,
      findRequest: { id: s.findRequest.id + 1, query: query ?? null, occurrence },
    })),
  closeFind: () => set({ isFindOpen: false }),

  setHistoryPath: (path) => set({ historyPath: path }),

  showToast: (message, kind = 'info') => {
    const id = nextToastId++;
    set((s) => ({ toasts: [...s.toasts, { id, message, kind }] }));
    setTimeout(() => get().dismissToast(id), TOAST_MS);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),

  setAiTranslateLanguage: async (language) => {
    set({ aiTranslateLanguage: language });
    await setStoreValue("aiTranslateLanguage", language);
  },

  setAiPresets: async (presets) => {
    set({ aiPresets: presets });
    await setStoreValue("aiPresets", presets);
  },
});
