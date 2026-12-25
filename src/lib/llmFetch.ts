import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import type { LlmConfig, LlmProvider } from "../types/tauri";

/**
 * Local servers such as LM Studio ship with CORS off, so a webview fetch is blocked before
 * the app can read the response. The local provider goes through the Rust HTTP client
 * instead; its allowed hosts are the `http:default` scope in capabilities/main.json.
 * Cloud providers keep using the webview fetch.
 */
export const llmFetch = (
  provider: LlmProvider,
  url: string,
  init?: RequestInit
): Promise<Response> => (provider === "local" ? tauriFetch(url, init) : fetch(url, init));

export interface Completion {
  text: string;
  /** The answer was cut off by a length limit. */
  truncated: boolean;
}

/** Send one system + user message to the provider and return its text answer. */
export const requestCompletion = async (
  provider: LlmProvider,
  config: LlmConfig,
  system: string,
  user: string,
  signal: AbortSignal
): Promise<Completion> => {
  const endpoint = (config.endpoint || "").replace(/\s+/g, "").replace(/\/+$/, "");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  let url: string;
  let body: unknown;

  if (provider === "claude") {
    url = "https://api.anthropic.com/v1/messages";
    headers["x-api-key"] = config.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers["anthropic-dangerous-direct-browser-access"] = "true"; // Required for client-side fetch to Anthropic
    body = {
      model: config.model,
      system,
      messages: [{ role: "user", content: user }],
      // Thinking counts toward max_tokens and is on by default on Claude 5.x models.
      max_tokens: 16000,
      // Short rewrites need little reasoning. Older models can reject `effort`, so 5.x only.
      ...(/^claude-(fable|opus|sonnet|haiku)-5/.test(config.model)
        ? { output_config: { effort: "low" } }
        : {}),
    };
  } else if (provider === "gemini") {
    url = `https://generativelanguage.googleapis.com/v1beta/models/${config.model}:generateContent`;
    headers["x-goog-api-key"] = config.apiKey; // header, not ?key= (F-26)
    body = { contents: [{ parts: [{ text: `${system}\n\nTask: ${user}` }] }] };
  } else {
    url =
      provider === "local"
        ? `${endpoint}/v1/chat/completions`
        : `${endpoint || "https://api.openai.com/v1"}/chat/completions`;
    if (config.apiKey) headers["Authorization"] = `Bearer ${config.apiKey}`;
    body = {
      model: config.model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
    };
  }

  const response = await llmFetch(provider, url, { method: "POST", headers, body: JSON.stringify(body), signal });
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw new Error(errorData.error?.message || `API error: ${response.status}`);
  }
  const data = await response.json();

  if (provider === "claude") {
    if (data.stop_reason === "refusal") {
      throw new Error(`Request declined by the model (${data.stop_details?.category ?? "unknown"})`);
    }
    // The first block can be `thinking`; only text blocks are the answer.
    const text = (data.content ?? [])
      .filter((b: { type?: string }) => b.type === "text")
      .map((b: { text?: string }) => b.text ?? "")
      .join("");
    return { text, truncated: data.stop_reason === "max_tokens" };
  }
  if (provider === "gemini") {
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    if (!text && data.promptFeedback?.blockReason) {
      throw new Error(`Request blocked by the model (${data.promptFeedback.blockReason})`);
    }
    return { text, truncated: data.candidates?.[0]?.finishReason === "MAX_TOKENS" };
  }
  const choice = data.choices?.[0];
  return { text: choice?.message?.content ?? "", truncated: choice?.finish_reason === "length" };
};
