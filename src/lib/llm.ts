import { AiModel } from "./types";

/**
 * Compose the chat completions URL. `endpoint` may be a base path like `/v1`,
 * a full path like `/v1/chat/completions`, or empty. Never double-append.
 */
export function chatUrl(model: Pick<AiModel, "base_url" | "endpoint">): string {
  const base = model.base_url.replace(/\/+$/, "");
  let endpoint = (model.endpoint || "").trim().replace(/\/+$/, "");
  if (!endpoint) endpoint = "/v1/chat/completions";
  if (!endpoint.startsWith("/")) endpoint = `/${endpoint}`;
  if (/\/completions$/.test(endpoint)) return `${base}${endpoint}`;
  return `${base}${endpoint}/chat/completions`;
}

export function buildSystemPrompt(): string {
  return `You are a helpful assistant. You respond in well-structured Markdown.

Rules:
- Use ## headings to organize your response into distinct sections/topics
- Each ## section should be self-contained and could be discussed independently
- Keep responses focused and concise
- If the user's question is simple, a single section is fine
- Do NOT use # (h1) headings, start from ## (h2)`;
}
