import { StateCreator } from "zustand";
import { LlmProvider, LlmConfig, VaultState } from "./useVaultStore";
import { invoke } from "@tauri-apps/api/core";
import { getStoreValue, setStoreValue } from "../lib/tauriStore";
import { llmFetch } from "../lib/llmFetch";

// Current Anthropic model IDs (F-20). The first entry is the default.
export const DEFAULT_CLAUDE_MODEL = "claude-sonnet-5-6";
export const CLAUDE_MODELS = [
  "claude-sonnet-5-6",
  "claude-opus-5-6",
  "claude-haiku-5-5",
  "claude-fable-5-2",
];

/** The list 2.2.0 shipped with and may have stored. */
const PREVIOUS_CLAUDE_MODELS = "claude-sonnet-5-5,claude-opus-5-5,claude-haiku-5-5,claude-fable-5-1";

// Older builds shipped IDs like `claude-4-6-sonnet-202602`, which are not valid Anthropic IDs.
const LEGACY_CLAUDE_ID_RE = /^claude-4-\d+-(sonnet|opus|haiku)-\d+$/;
const CLAUDE_FAMILY_REPLACEMENT: Record<string, string> = {
  sonnet: "claude-sonnet-5-6",
  opus: "claude-opus-5-6",
  haiku: "claude-haiku-5-5",
};

/** Map a stored legacy Claude model ID to the current one; other IDs are returned unchanged. */
export const migrateClaudeModelId = (id: string): string => {
  const m = LEGACY_CLAUDE_ID_RE.exec(id);
  return m ? CLAUDE_FAMILY_REPLACEMENT[m[1]] : id;
};

/** Migrate stored LLM settings. `changed` tells the caller whether to persist the result. */
export const migrateLlmSettings = (
  llmConfigs: Record<LlmProvider, LlmConfig> | null,
  availableModels: Record<LlmProvider, string[]> | null
): {
  llmConfigs: Record<LlmProvider, LlmConfig> | null;
  availableModels: Record<LlmProvider, string[]> | null;
  configsChanged: boolean;
  modelsChanged: boolean;
} => {
  let configsChanged = false;
  let modelsChanged = false;

  if (llmConfigs?.claude) {
    const migrated = migrateClaudeModelId(llmConfigs.claude.model);
    if (migrated !== llmConfigs.claude.model) {
      llmConfigs = { ...llmConfigs, claude: { ...llmConfigs.claude, model: migrated } };
      configsChanged = true;
    }
  }

  const claudeModels = availableModels?.claude;
  if (
    availableModels &&
    claudeModels &&
    (claudeModels.some((id) => LEGACY_CLAUDE_ID_RE.test(id)) || claudeModels.join() === PREVIOUS_CLAUDE_MODELS)
  ) {
    availableModels = { ...availableModels, claude: [...CLAUDE_MODELS] };
    modelsChanged = true;
  }

  return { llmConfigs, availableModels, configsChanged, modelsChanged };
};

const cleanEndpointOf = (endpoint: string | undefined) =>
  (endpoint || "").trim().replace(/\s+/g, '').replace(/\/+$/, '');

type Configs = Record<LlmProvider, LlmConfig>;

const PROVIDERS: LlmProvider[] = ["local", "openai", "claude", "gemini"];
/** Typing a key pauses for less than this between characters. */
const KEY_SAVE_DELAY_MS = 600;

/** Store a key in the OS keychain and read it back, so a store that forgets is noticed. */
const storeKey = async (provider: LlmProvider, key: string): Promise<boolean> => {
  try {
    await invoke("secret_set", { name: provider, value: key });
    return ((await invoke<string | null>("secret_get", { name: provider })) ?? "") === key;
  } catch (e) {
    console.error(`Keychain error for ${provider}:`, e);
    return false;
  }
};

export interface LlmSlice {
  llmConfigs: Record<LlmProvider, LlmConfig>;
  activeLlmId: LlmProvider;
  isProcessing: boolean;
  apiStatus: 'connected' | 'disconnected' | 'checking' | 'error';
  availableModels: Record<LlmProvider, string[]>;

  /** Load LLM settings, moving API keys that older versions saved as plain text to the keychain. */
  loadLlmConfigs: () => Promise<void>;
  setLlmConfig: (provider: LlmProvider, config: Partial<LlmConfig>) => Promise<void>;
  /** Save API keys that were just typed without waiting for the delay. */
  flushApiKeys: () => Promise<void>;
  setActiveLlmId: (id: LlmProvider) => Promise<void>;
  setProcessing: (isProcessing: boolean) => void;
  setApiStatus: (status: 'connected' | 'disconnected' | 'checking' | 'error') => void;
  checkApiStatus: () => Promise<void>;
  fetchAvailableModels: (provider: LlmProvider) => Promise<void>;
}

export const createLlmSlice: StateCreator<VaultState, [], [], LlmSlice> = (set, get) => {
  /** Keys still in settings.json because the keychain refused them. They stay there until it accepts. */
  const plainTextKeys: Partial<Record<LlmProvider, string>> = {};
  const keyTimers = new Map<LlmProvider, ReturnType<typeof setTimeout>>();
  let keyWrites: Promise<void> = Promise.resolve();

  const persistConfigs = async () => {
    const { llmConfigs } = get();
    const stored = { ...llmConfigs };
    for (const p of PROVIDERS) stored[p] = { ...llmConfigs[p], apiKey: plainTextKeys[p] ?? "" };
    await setStoreValue("llmConfigs", stored);
  };

  const saveKey = (provider: LlmProvider): Promise<void> => {
    clearTimeout(keyTimers.get(provider));
    keyTimers.delete(provider);
    // One at a time, so an older value can never land after a newer one.
    keyWrites = keyWrites.then(async () => {
      if (!(await storeKey(provider, get().llmConfigs[provider].apiKey))) {
        get().showToast("API 키를 OS 키체인에 저장하지 못했습니다. 이 키는 앱을 닫을 때까지만 사용됩니다.", "error");
        return;
      }
      if (plainTextKeys[provider] !== undefined) {
        delete plainTextKeys[provider];
        await persistConfigs();
      }
    }).catch((e) => console.error("Failed to save API key:", e));
    return keyWrites;
  };

  return {
  llmConfigs: {
    local: { provider: 'local', endpoint: "http://127.0.0.1:1234", apiKey: "", model: "google/gemma-4-26b-a4b" },
    openai: { provider: 'openai', endpoint: "https://api.openai.com/v1", apiKey: "", model: "gpt-4o" },
    claude: { provider: 'claude', endpoint: "https://api.anthropic.com/v1", apiKey: "", model: DEFAULT_CLAUDE_MODEL },
    gemini: { provider: 'gemini', endpoint: "https://generativelanguage.googleapis.com/v1", apiKey: "", model: "gemini-3.1-pro" }
  },
  activeLlmId: 'local',
  isProcessing: false,
  apiStatus: 'checking',
  availableModels: {
    local: [],
    openai: ["gpt-4o", "gpt-4-turbo", "gpt-3.5-turbo"],
    claude: [...CLAUDE_MODELS],
    gemini: ["gemini-3.1-pro", "gemini-3.1-flash", "gemini-3.1-flash-lite"]
  },

  loadLlmConfigs: async () => {
    const stored = await getStoreValue<Configs | null>("llmConfigs", null);
    const storedModels = await getStoreValue<Record<LlmProvider, string[]> | null>("availableModels", null);
    const migrated = migrateLlmSettings(stored, storedModels);

    const llmConfigs = { ...get().llmConfigs };
    let moved = false;
    let failed = false;
    await Promise.all(
      PROVIDERS.map(async (p) => {
        const saved = migrated.llmConfigs?.[p];
        const plain = saved?.apiKey;
        let apiKey = plain ?? "";
        if (plain) {
          // Plain text is always newer than the keychain: saving a key there removes it here.
          if (await storeKey(p, plain)) {
            moved = true;
          } else {
            plainTextKeys[p] = plain;
            failed = true;
          }
        } else {
          try {
            apiKey = (await invoke<string | null>("secret_get", { name: p })) ?? "";
          } catch (e) {
            console.error(`Keychain error for ${p}:`, e);
            failed = true;
          }
        }
        llmConfigs[p] = { ...llmConfigs[p], ...saved, apiKey };
      })
    );
    set({
      llmConfigs,
      ...(migrated.availableModels && {
        availableModels: { ...get().availableModels, ...migrated.availableModels },
      }),
    });

    if (failed) {
      get().showToast("OS 키체인을 사용할 수 없어 API 키를 안전하게 옮기거나 읽지 못했습니다.", "error");
    }
    try {
      if (moved || migrated.configsChanged) await persistConfigs();
      if (migrated.modelsChanged) await setStoreValue("availableModels", get().availableModels);
    } catch (e) {
      console.error("Failed to persist migrated LLM settings:", e);
    }
  },

  // Update the in-memory state first so controlled inputs never lag behind keystrokes,
  // then persist (F-18). The endpoint is stored as typed; call sites clean it before use.
  setLlmConfig: async (provider, config) => {
    const { llmConfigs } = get();
    set({ llmConfigs: { ...llmConfigs, [provider]: { ...llmConfigs[provider], ...config } } });

    const { apiKey, ...rest } = config;
    if (apiKey !== undefined) {
      clearTimeout(keyTimers.get(provider));
      keyTimers.set(provider, setTimeout(() => void saveKey(provider), KEY_SAVE_DELAY_MS));
    }
    if (Object.keys(rest).length > 0) await persistConfigs();
  },

  flushApiKeys: async () => {
    [...keyTimers.keys()].forEach((p) => void saveKey(p));
    await keyWrites;
  },

  setActiveLlmId: async (id) => {
    await setStoreValue("activeLlmId", id);
    set({ activeLlmId: id });
    await get().checkApiStatus();
  },

  setProcessing: (isProcessing) => set({ isProcessing }),
  setApiStatus: (status) => set({ apiStatus: status }),

  checkApiStatus: async () => {
    const { llmConfigs, activeLlmId } = get();
    const config = llmConfigs[activeLlmId];
    set({ apiStatus: 'checking' });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000);
    try {
      let url = "";
      let headers: Record<string, string> = { "Content-Type": "application/json" };

      const cleanEndpoint = cleanEndpointOf(config.endpoint);

      if (activeLlmId === 'local') {
        url = `${cleanEndpoint}/v1/models`;
      } else if (activeLlmId === 'openai') {
        url = `${cleanEndpoint}/models`;
        headers["Authorization"] = `Bearer ${config.apiKey}`;
      } else if (activeLlmId === 'claude') {
        // Verify the key against the API instead of trusting its prefix (F-20).
        if (!config.apiKey) {
          set({ apiStatus: 'disconnected' });
          return;
        }
        url = `${cleanEndpoint}/models`;
        headers["x-api-key"] = config.apiKey;
        headers["anthropic-version"] = "2023-06-01";
        headers["anthropic-dangerous-direct-browser-access"] = "true";
      } else if (activeLlmId === 'gemini') {
        url = `${cleanEndpoint}/models`;
        headers["x-goog-api-key"] = config.apiKey; // header, not ?key= (F-26)
      }

      if (!url) {
        set({ apiStatus: 'disconnected' });
        return;
      }

      const response = await llmFetch(activeLlmId, url, {
        method: "GET",
        headers,
        signal: controller.signal
      });

      if (response.ok) {
        set({ apiStatus: 'connected' });
      } else {
        set({ apiStatus: 'error' });
      }
    } catch (error) {
      set({ apiStatus: 'disconnected' });
    } finally {
      clearTimeout(timeoutId);
    }
  },

  fetchAvailableModels: async (provider) => {
    const { llmConfigs } = get();
    const config = llmConfigs[provider];

    try {
      let url = "";
      let headers: Record<string, string> = { "Content-Type": "application/json" };

      const cleanEndpoint = cleanEndpointOf(config.endpoint);

      if (provider === 'local') {
        url = `${cleanEndpoint}/v1/models`;
      } else if (provider === 'openai') {
        url = `${cleanEndpoint}/models`;
        headers["Authorization"] = `Bearer ${config.apiKey}`;
      } else if (provider === 'claude') {
        url = `${cleanEndpoint}/models?limit=100`;
        headers["x-api-key"] = config.apiKey;
        headers["anthropic-version"] = "2023-06-01";
        headers["anthropic-dangerous-direct-browser-access"] = "true";
      } else if (provider === 'gemini') {
        url = `${cleanEndpoint}/models`;
        headers["x-goog-api-key"] = config.apiKey; // header, not ?key= (F-26)
      }

      if (!url) return;

      const response = await llmFetch(provider, url, { headers });
      if (!response.ok) throw new Error("Failed to fetch models");

      const data = await response.json();
      let models: string[] = [];

      if (provider === 'local' || provider === 'openai' || provider === 'claude') {
        models = data.data.map((m: any) => m.id);
      } else if (provider === 'gemini') {
        models = data.models.map((m: any) => m.name.replace('models/', ''));
      }

      // Never replace a usable list with an empty one.
      if (models.length === 0) return;

      const { availableModels } = get();
      const newAvailableModels = { ...availableModels, [provider]: models };

      await setStoreValue("availableModels", newAvailableModels);
      set({ availableModels: newAvailableModels });
    } catch (error) {
      console.error(`Failed to fetch models for ${provider}:`, error);
    }
  },
  };
};
