import { create } from "zustand";
import { createFileSlice, FileSlice } from "./fileSlice";
import { createLlmSlice, LlmSlice } from "./llmSlice";
import { createUISlice, EditorMode, SidePanelView, UISlice } from "./uiSlice";

import { LlmProvider, LlmConfig } from "../types/tauri";
export type { LlmProvider, LlmConfig };

export type VaultState = FileSlice & LlmSlice & UISlice & {
  initialize: () => Promise<void>;
};

import { getStoreValue } from "../lib/tauriStore";

// `initialize` runs once per page load no matter how often it is called (React StrictMode,
// event handlers that must wait for restoration). Everyone awaits the same promise (F-07).
let initPromise: Promise<void> | null = null;

export const useVaultStore = create<VaultState>((...a) => ({
  ...createFileSlice(...a),
  ...createLlmSlice(...a),
  ...createUISlice(...a),

  // Combined initialization
  initialize: () => {
    if (!initPromise) initPromise = runInitialize(a[0], a[1]);
    return initPromise;
  },
}));

async function runInitialize(
  set: (partial: Partial<VaultState>) => void,
  get: () => VaultState
): Promise<void> {
    // Load all persistent state from tauri-plugin-store
    const vaultPaths = await getStoreValue<string[]>("vaultPaths", []);
    const tabs = await getStoreValue<string[]>("tabs", []);
    const activeTabIndex = await getStoreValue<number>("activeTabIndex", -1);
    const skin = await getStoreValue<'modern' | 'norton' | 'terminal'>("skin", 'modern');
    const theme = await getStoreValue<'dark' | 'light'>("theme", 'dark');
    const bookmarks = await getStoreValue<string[]>("bookmarks", []);
    const showSidebarLogo = await getStoreValue<boolean>("showSidebarLogo", true);

    const activeLlmId = await getStoreValue<LlmProvider>("activeLlmId", 'local');
    const editorMode = await getStoreValue<EditorMode>("editorMode", 'wysiwyg');
    const sidePanel = await getStoreValue<SidePanelView | null>("sidePanel", null);
    const aiTranslateLanguage = await getStoreValue<string>("aiTranslateLanguage", "한국어");
    const aiPresets = await getStoreValue<string[]>("aiPresets", []);

    // Read viewer settings with robust default merge
    const defaultViewerSettings = {
      letterSpacing: 0,
      lineHeight: 1.6,
      fontScale: 1.0,
    };
    const loadedViewerSettings = await getStoreValue<Partial<UISlice['viewerSettings']> | null>("viewerSettings", defaultViewerSettings);

    const newState: Partial<VaultState> = {
      vaultPaths,
      tabs,
      activeTabIndex,
      skin,
      theme,
      bookmarks,
      activeLlmId,
      showSidebarLogo,
      editorMode,
      sidePanel,
      aiTranslateLanguage,
      aiPresets,
      viewerSettings: { ...defaultViewerSettings, ...loadedViewerSettings }
    };

    set(newState);

    // Apply skin and theme to DOM
    document.documentElement.setAttribute('data-skin', skin);
    document.documentElement.setAttribute('data-theme', theme);

    // Load vaults if saved
    if (vaultPaths && vaultPaths.length > 0) {
      await get().refreshVault();
    }

    // Load active tab content if saved
    if (tabs.length > 0 && activeTabIndex >= 0 && activeTabIndex < tabs.length) {
      const activePath = tabs[activeTabIndex];
      try {
        await get()._loadContent(activePath);
      } catch (e) {
        console.error("Failed to restore active tab:", e);
      }
    }

    // API keys come from the OS credential store; the status check may wait for the network.
    // Neither may hold up opening files.
    void get().loadLlmConfigs()
      .then(() => get().checkApiStatus())
      .catch((e) => console.error("Failed to load AI settings:", e));
}
