import { Env, ChatNode, blobToHex } from "./types";

export interface ContextMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface BuiltContext {
  messages: ContextMessage[];
  dropped: number;
  chars: number;
}

export const DEFAULT_CONTEXT_MAX_CHARS = 60_000;
const TRUNCATION_MARK = "[…earlier part of this message truncated to fit the context budget…]\n\n";

/** Split a concatenated prefix (`00010002`) into 4-char node ids. */
export function parsePrefix(prefixHex: string): string[] {
  if (!prefixHex) return [];
  return prefixHex.match(/.{4}/g) || [];
}

/** Parent id is the last 4-char group of the prefix, or null for a root node. */
export function parentHex(prefixHex: string): string | null {
  const parts = parsePrefix(prefixHex);
  return parts.length ? parts[parts.length - 1] : null;
}

/** Prefix of a child of `selfHex`, given the parent node's prefix. */
export function childPrefix(prefixHex: string, selfHex: string): string {
  return `${prefixHex}${selfHex}`;
}

/** Increment a 2-byte big-endian node id in hex. Throws when the conv is full. */
export function nextIdxHex(lastIdxHex?: string | null): string {
  const last = lastIdxHex ? parseInt(lastIdxHex, 16) : 0;
  const next = last + 1;
  if (next > 0xffff) throw new Error("conversation is full (65535 nodes)");
  return next.toString(16).padStart(4, "0");
}

/**
 * Fetch the nodes on the focus path (ancestors from the prefix + the node itself)
 * with one batched query instead of one query per level.
 */
export async function fetchPathNodes(
  env: Env,
  convId: string,
  prefixHex: string,
  selfHex: string
): Promise<ChatNode[]> {
  const hexes = [...parsePrefix(prefixHex), selfHex].filter(Boolean);
  if (!hexes.length) return [];

  const byIdx = new Map<string, ChatNode>();
  const CHUNK = 40;
  for (let i = 0; i < hexes.length; i += CHUNK) {
    const chunk = hexes.slice(i, i + CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    const rows = await env.DB.prepare(
      `SELECT * FROM chat_nodes WHERE conv_id = ? AND idx IN (${placeholders})`
    )
      .bind(convId, ...chunk.map(h => new Uint8Array(h.match(/.{2}/g)!.map(b => parseInt(b, 16)))))
      .all<ChatNode>();
    for (const row of rows.results || []) {
      // row.idx is a BLOB; normalize to lowercase hex for the lookup.
      byIdx.set(blobToHex(row.idx as unknown as ArrayBuffer).toLowerCase(), row);
    }
  }

  return hexes.map(h => byIdx.get(h.toLowerCase())).filter((n): n is ChatNode => Boolean(n));
}

export function contextMaxChars(env: Pick<Env, "CONTEXT_MAX_CHARS">): number {
  const raw = Number(env.CONTEXT_MAX_CHARS);
  if (Number.isFinite(raw) && raw >= 4000) return raw;
  return DEFAULT_CONTEXT_MAX_CHARS;
}

/**
 * Turn path nodes into LLM messages under a character budget.
 * Keeps the newest nodes; drops whole oldest nodes. If even the newest node does
 * not fit, its tail is kept. A system note is prepended when anything was dropped.
 * (ADR-027; branch summaries from ADR-011 are a later evolution.)
 */
export function buildContextMessages(
  nodes: Pick<ChatNode, "user_content" | "assistant_content">[],
  maxChars: number
): BuiltContext {
  const messages: ContextMessage[] = [];
  let used = 0;
  let dropped = 0;

  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    const user = node.user_content || "";
    const assistant = node.assistant_content || "";
    const cost = user.length + assistant.length;

    if (used + cost <= maxChars) {
      if (assistant) messages.unshift({ role: "assistant", content: assistant });
      messages.unshift({ role: "user", content: user });
      used += cost;
      continue;
    }

    if (messages.length === 0) {
      // Newest node alone is over budget: keep the tail of the pair.
      const room = Math.max(1000, maxChars);
      const userKeep = user.slice(-Math.min(user.length, Math.floor(room / 3)));
      const assistantKeep = assistant.slice(-Math.max(0, room - userKeep.length));
      if (assistantKeep) {
        messages.unshift({ role: "assistant", content: TRUNCATION_MARK + assistantKeep });
      }
      messages.unshift({ role: "user", content: userKeep });
      used = userKeep.length + assistantKeep.length;
      dropped = i;
    } else {
      dropped = i + 1;
    }
    break;
  }

  if (dropped > 0) {
    messages.unshift({
      role: "system",
      content: `(${dropped} earlier node(s) of this conversation were omitted to stay within the context budget.)`,
    });
  }

  return { messages, dropped, chars: used };
}


/** `## heading` lines become branch entry points (ADR-014/017). Skips fenced code blocks. */
export function parseHeadings(markdown: string): string[] {
  const headings: string[] = [];
  let fence: string | null = null;

  for (const line of markdown.split("\n")) {
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!fence) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    if (fence) continue;

    const match = line.match(/^##\s+(.+)/);
    if (match) headings.push(match[1].trim());
  }
  return headings;
}
