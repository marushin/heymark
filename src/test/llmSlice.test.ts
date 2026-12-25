import { beforeEach, describe, expect, it, vi } from "vitest";
import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { CLAUDE_MODELS, createLlmSlice, DEFAULT_CLAUDE_MODEL, migrateLlmSettings } from "../store/llmSlice";
import type { VaultState } from "../store/useVaultStore";

const settings: Record<string, any> = {};
vi.mock("../lib/tauriStore", () => ({
  getStoreValue: vi.fn(async (key: string, fallback: unknown) => settings[key] ?? fallback),
  setStoreValue: vi.fn(async (key: string, value: unknown) => {
    settings[key] = JSON.parse(JSON.stringify(value));
  }),
}));

let keychain: Record<string, string>;
let keychainWorks: boolean;
const showToast = vi.fn();

const newStore = () =>
  create<VaultState>((...a) => ({ ...createLlmSlice(...a), showToast }) as unknown as VaultState);

const config = (provider: string, apiKey: string, model = "m") => ({ provider, endpoint: "https://x", apiKey, model });

beforeEach(() => {
  Object.keys(settings).forEach((k) => delete settings[k]);
  keychain = {};
  keychainWorks = true;
  showToast.mockClear();
  vi.useRealTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (cmd: string, args: any) => {
    if (!keychainWorks) throw new Error("no keychain");
    if (cmd === "secret_set") keychain[args.name] = args.value;
    if (cmd === "secret_get") return keychain[args.name] ?? null;
    return undefined;
  });
});

describe("API keys", () => {
  it("moves plain-text keys to the keychain and removes them from the settings", async () => {
    settings.llmConfigs = { openai: config("openai", "fake-key", "gpt-x") };
    const store = newStore();
    await store.getState().loadLlmConfigs();
    expect(keychain.openai).toBe("fake-key");
    expect(store.getState().llmConfigs.openai).toMatchObject({ apiKey: "fake-key", model: "gpt-x" });
    expect(JSON.stringify(settings)).not.toContain("fake-key");
    expect(showToast).not.toHaveBeenCalled();

    const next = newStore();
    await next.getState().loadLlmConfigs();
    expect(next.getState().llmConfigs.openai).toMatchObject({ apiKey: "fake-key", model: "gpt-x" });
  });

  it("keeps the only copy of a key when the keychain refuses it", async () => {
    settings.llmConfigs = { openai: config("openai", "fake-key") };
    keychainWorks = false;
    const store = newStore();
    await store.getState().loadLlmConfigs();
    expect(store.getState().llmConfigs.openai.apiKey).toBe("fake-key");
    expect(showToast).toHaveBeenCalledTimes(1);

    // Saving another setting must not lose it either, and the next start tries again.
    await store.getState().setLlmConfig("openai", { model: "other" });
    expect(settings.llmConfigs.openai).toMatchObject({ apiKey: "fake-key", model: "other" });
    keychainWorks = true;
    await newStore().getState().loadLlmConfigs();
    expect(keychain.openai).toBe("fake-key");
    expect(settings.llmConfigs.openai.apiKey).toBe("");
  });

  it("notices a keychain that accepts a key but does not keep it", async () => {
    settings.llmConfigs = { openai: config("openai", "fake-key") };
    vi.mocked(invoke).mockResolvedValue(null);
    await newStore().getState().loadLlmConfigs();
    expect(settings.llmConfigs.openai.apiKey).toBe("fake-key");
    expect(showToast).toHaveBeenCalledTimes(1);
  });

  it("saves a typed key once, only in the keychain", async () => {
    vi.useFakeTimers();
    const store = newStore();
    for (const apiKey of ["f", "fa", "fake"]) void store.getState().setLlmConfig("claude", { apiKey });
    expect(store.getState().llmConfigs.claude.apiKey).toBe("fake");
    expect(invoke).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "secret_set")).toHaveLength(1);
    expect(keychain.claude).toBe("fake");
    expect(JSON.stringify(settings)).not.toContain("fake");
  });

  it("flushApiKeys saves at once, and a failure is reported without writing plain text", async () => {
    const store = newStore();
    void store.getState().setLlmConfig("gemini", { apiKey: "fake" });
    await store.getState().flushApiKeys();
    expect(keychain.gemini).toBe("fake");

    keychainWorks = false;
    void store.getState().setLlmConfig("gemini", { apiKey: "fake-2" });
    await store.getState().flushApiKeys();
    expect(showToast).toHaveBeenCalledTimes(1);
    await store.getState().setLlmConfig("gemini", { model: "g" });
    expect(JSON.stringify(settings)).not.toContain("fake");
  });
});

describe("Claude models", () => {
  it("replaces old IDs and the previous default list, but not a list the user fetched", () => {
    const configs = { claude: config("claude", "", "claude-4-6-sonnet-202602") } as any;
    const old = { claude: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5", "claude-fable-5-1"] } as any;
    const r = migrateLlmSettings(configs, old);
    expect(r.llmConfigs?.claude.model).toBe(DEFAULT_CLAUDE_MODEL);
    expect(r.availableModels?.claude).toEqual(CLAUDE_MODELS);
    expect(migrateLlmSettings(null, { claude: ["claude-sonnet-5-5"] } as any).modelsChanged).toBe(false);
  });
});
