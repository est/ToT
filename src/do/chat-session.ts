import { DurableObject } from "cloudflare:workers";
import { Env, AiModel } from "../lib/types";
import { buildContextMessages, contextMaxChars, fetchPathNodes, nextIdxHex, parentHex, parseHeadings } from "../lib/context";
import { buildSystemPrompt, chatUrl } from "../lib/llm";
import { touchConversation } from "../lib/db";

/**
 * One ChatSessionDO per conversation (idFromName(convId)).
 *
 * This object is the single writer for a conversation: node id allocation,
 * parent resolution, prefix computation, context building and every
 * chat_nodes insert/update happen here. Durable Objects are single-threaded per
 * object, so concurrent tabs can no longer race for the same idx (ADR-025).
 *
 * Transport is SSE over fetch/ReadableStream. No WebSockets (ADR-026).
 */

interface SendPayload {
  convId: string;
  userId: number;
  message: string;
  parentIdx: string | null;
  modelId?: string;
  fromHeading?: string;
  stream?: boolean;
}

interface RetryPayload {
  convId: string;
  userId: number;
  nodeIdx: string;
  modelId?: string;
  stream?: boolean;
}

interface ActiveStream {
  controller: AbortController;
  startedAt: number;
  subscribers: Map<string, WritableStreamDefaultWriter<Uint8Array>>;
  content: string;
}

interface NodeRow {
  idx: string;
  prefix_idx: string;
  user_content: string;
  assistant_content: string;
  meta: string;
}

const STREAM_TIMEOUT_MS = 5 * 60 * 1000;
const SAVE_INTERVAL_MS = 1500;
const HEARTBEAT_MS = 15_000;
const STARTING_GRACE_MS = 8_000;

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

export class ChatSessionDO extends DurableObject<Env> {
  private active = new Map<string, ActiveStream>();
  /**
   * Serializes the read-allocate-insert critical section. DOs are single
   * threaded but handlers can interleave at each await; without this, two
   * concurrent sends could read the same MAX(idx) and collide (ADR-025).
   */
  private writeChain: Promise<unknown> = Promise.resolve();

  private withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(fn, fn);
    this.writeChain = run.catch(() => {});
    return run;
  }

  private nodeKey(convId: string, idxHex: string) {
    return `${convId}:${idxHex}`;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try {
      switch (url.pathname) {
        case "/send":
          return await this.handleSend(await request.json<SendPayload>());
        case "/retry":
          return await this.handleRetry(await request.json<RetryPayload>());
        case "/subscribe":
          return await this.handleSubscribe(url.searchParams.get("convId") || "", url.searchParams.get("nodeIdx") || "");
        case "/status":
          return await this.handleStatus(url.searchParams.get("convId") || "", url.searchParams.get("nodeIdx") || "");
        case "/abort":
          return await this.handleAbort(url.searchParams.get("convId") || "", url.searchParams.get("nodeIdx") || "");
        case "/abort-all":
          this.abortAll();
          return json({ ok: true });
        default:
          return json({ em: "not found" }, 404);
      }
    } catch (err: any) {
      console.error("ChatSessionDO error", url.pathname, err?.stack || err);
      return json({ data: null, em: err?.message || "internal error" }, 500);
    }
  }

  // ---------------------------------------------------------------- handlers

  private async handleSend(p: SendPayload): Promise<Response> {
    // Hold the write lock only for the read-allocate-insert section. Generation
    // (especially non-stream, which awaits the full answer) must not block other
    // tabs from sending or subscribing.
    const setup = await this.withWriteLock(async () => {
      const message = (p.message || "").trim();
      if (!p.convId || !message) {
        return { ok: false as const, response: json({ data: null, em: "conv_id and message required" }, 400) };
      }

      const parent = await this.resolveParent(p.convId, p.parentIdx || null);
      const parentPrefix = parent ? joinPrefix(parent.prefix_idx, parent.idx) : "";
      const idxHex = await this.allocateIdx(p.convId);

      const context = await this.buildContextFor(p.convId, parentPrefix);
      const messages = [
        { role: "system" as const, content: buildSystemPrompt() },
        ...context.messages,
        { role: "user" as const, content: message },
      ];

      await this.insertNode(p.convId, idxHex, parentPrefix, message, p.userId, p.fromHeading);
      await touchConversation(this.env, p.convId);

      const model = await this.resolveModel(p.modelId, p.userId);
      if (!model) {
        const error = "No model configured. Add one in /providers.html";
        await this.persist(p.convId, idxHex, "", "error", { modelId: "", error, startedAt: Date.now() });
        return { ok: false as const, response: this.errorResponse(idxHex, parentPrefix, error, p.stream) };
      }

      return { ok: true as const, convId: p.convId, idxHex, prefixHex: parentPrefix, messages, model };
    });

    if (!setup.ok) return setup.response;
    return this.startGeneration({ ...setup, stream: p.stream !== false });
  }

  private async handleRetry(p: RetryPayload): Promise<Response> {
    return this.withWriteLock(async () => {
      if (!p.convId || !p.nodeIdx) return json({ data: null, em: "conv_id and node_idx required" }, 400);

      const key = this.nodeKey(p.convId, p.nodeIdx);
      if (this.active.has(key)) return json({ data: null, em: "stream already running" }, 409);

      const node = await this.getNode(p.convId, p.nodeIdx);
      if (!node) return json({ data: null, em: "node not found" }, 404);

      const parentPrefix = parentHex(node.prefix_idx) ? node.prefix_idx.slice(0, -4) : "";
      const parentIdx = parentHex(node.prefix_idx);
      const context = parentIdx
        ? await this.buildContextFor(p.convId, node.prefix_idx)
        : { messages: [], dropped: 0, chars: 0 };

      const model = await this.resolveModel(p.modelId, p.userId);
      if (!model) {
        const error = "No model configured. Add one in /providers.html";
        await this.persist(p.convId, p.nodeIdx, "", "error", { modelId: "", error, startedAt: Date.now() });
        return this.errorResponse(p.nodeIdx, node.prefix_idx, error, p.stream);
      }

      const messages = [
        { role: "system" as const, content: buildSystemPrompt() },
        ...context.messages,
        { role: "user" as const, content: node.user_content },
      ];

      // Retry replaces the answer instead of appending to the partial one.
      await this.env.DB.prepare(
        "UPDATE chat_nodes SET assistant_content = '', meta = ? WHERE conv_id = ? AND idx = ?"
      ).bind(
        JSON.stringify({ model_id: model.model_id, status: "streaming", streaming_started_at: Date.now() }),
        p.convId,
        toBytes(p.nodeIdx)
      ).run();

      return this.startGeneration({
        convId: p.convId,
        idxHex: p.nodeIdx,
        prefixHex: parentPrefix,
        messages,
        model,
        stream: p.stream !== false,
      });
    });
  }

  /**
   * Attach to an existing node. Scenarios (ADR-026):
   *  - complete            -> replay + [DONE]
   *  - actively streaming  -> replay current partial content, then live chunks
   *  - streaming, no live generator (DO was evicted) -> mark interrupted, replay + [DONE]
   *  - error / interrupted -> replay partial + error/interrupted marker + [DONE]
   */
  private async handleSubscribe(convId: string, idxHex: string): Promise<Response> {
    if (!convId || !idxHex) return json({ data: null, em: "conv_id and node_idx required" }, 400);

    const node = await this.getNode(convId, idxHex);
    if (!node) return json({ data: null, em: "not found" }, 404);

    const meta = parseMeta(node.meta);
    const key = this.nodeKey(convId, idxHex);
    const active = this.active.get(key);

    if (meta.status === "streaming" && !active) {
      const startedAt = Number(meta.streaming_started_at) || 0;
      if (Date.now() - startedAt < STARTING_GRACE_MS) {
        return json({ data: { status: "starting" }, em: "" }, 202);
      }
      // Generation died with the DO. Keep the partial answer but stop pretending.
      await this.persist(convId, idxHex, node.assistant_content, "interrupted", {
        modelId: meta.model_id || "",
        error: "stream interrupted",
        startedAt,
      });
      return this.replayResponse(node.assistant_content, { interrupted: true });
    }

    if (active) {
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const streamId = crypto.randomUUID();
      // Snapshot before registering; both happen synchronously so nothing is lost.
      const snapshot = active.content;
      active.subscribers.set(streamId, writer);
      writer.closed.then(() => active.subscribers.delete(streamId)).catch(() => active.subscribers.delete(streamId));

      // Flush headers immediately even when there is nothing to replay yet.
      writer.write(encode(": connected\n\n")).catch(() => active.subscribers.delete(streamId));
      if (snapshot) {
        writer.write(encode(`data: ${JSON.stringify({ replay: snapshot })}\n\n`))
          .catch(() => active.subscribers.delete(streamId));
      }
      return new Response(readable, { headers: SSE_HEADERS });
    }

    if (meta.status === "error") {
      return this.replayResponse(node.assistant_content, { error: meta.error || "generation failed" });
    }

    if (meta.status === "interrupted") {
      return this.replayResponse(node.assistant_content, { interrupted: true });
    }

    return this.replayResponse(node.assistant_content, null);
  }

  private async handleStatus(convId: string, idxHex: string): Promise<Response> {
    if (!convId || !idxHex) return json({ data: null, em: "conv_id and node_idx required" }, 400);
    const node = await this.getNode(convId, idxHex);
    if (!node) return json({ data: null, em: "not found" }, 404);
    const meta = parseMeta(node.meta);
    return json({
      data: {
        idx: idxHex,
        prefix_idx: node.prefix_idx,
        content: node.assistant_content,
        status: meta.status || "complete",
        model_id: meta.model_id || "",
        error: meta.error || "",
        usage: meta.usage || null,
        headings: meta.headings || [],
      },
      em: "",
    });
  }

  private async handleAbort(convId: string, idxHex: string): Promise<Response> {
    const state = this.active.get(this.nodeKey(convId, idxHex));
    if (!state) return json({ data: { aborted: false }, em: "" });
    state.controller.abort();
    return json({ data: { aborted: true }, em: "" });
  }

  private abortAll() {
    for (const state of this.active.values()) {
      try { state.controller.abort(); } catch {}
    }
  }

  // -------------------------------------------------------------- generation

  private startGeneration(opts: {
    convId: string;
    idxHex: string;
    prefixHex: string;
    messages: { role: "system" | "user" | "assistant"; content: string }[];
    model: AiModel;
    stream: boolean;
  }): Promise<Response> | Response {
    const { convId, idxHex, prefixHex, messages, model, stream } = opts;
    const key = this.nodeKey(convId, idxHex);
    const controller = new AbortController();
    const state: ActiveStream = { controller, startedAt: Date.now(), subscribers: new Map(), content: "" };
    this.active.set(key, state);

    const run = this.generate({ convId, idxHex, messages, model, state });
    const headers = { ...SSE_HEADERS, "X-Conv-Id": convId, "X-Node-Idx": idxHex, "X-Prefix-Hex": prefixHex };

    if (!stream) {
      // Non-stream mode is mainly for scripts/tests: wait for the full answer.
      return run.then(async () => {
        const node = await this.getNode(convId, idxHex);
        const meta = parseMeta(node?.meta);
        return json({
          data: {
            conv_id: convId,
            idx: idxHex,
            prefix_idx: prefixHex,
            content: node?.assistant_content || "",
            model_id: meta.model_id || model.model_id,
            status: meta.status || "complete",
            error: meta.error || "",
          },
          em: "",
        }, meta.status === "complete" ? 200 : 502);
      });
    }

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const streamId = crypto.randomUUID();
    state.subscribers.set(streamId, writer);
    writer.closed.then(() => state.subscribers.delete(streamId)).catch(() => state.subscribers.delete(streamId));
    // Flush SSE headers before the first model token (which can take a while).
    writer.write(encode(": connected\n\n")).catch(() => state.subscribers.delete(streamId));

    this.ctx.waitUntil(run.catch(err => console.error("generate failed", err?.stack || err)));
    return new Response(readable, { headers });
  }

  private async generate(opts: {
    convId: string;
    idxHex: string;
    messages: { role: "system" | "user" | "assistant"; content: string }[];
    model: AiModel;
    state: ActiveStream;
  }): Promise<void> {
    const { convId, idxHex, messages, model, state } = opts;
    const key = this.nodeKey(convId, idxHex);
    const timeout = setTimeout(() => state.controller.abort(), STREAM_TIMEOUT_MS);
    const heartbeat = setInterval(() => {
      for (const writer of state.subscribers.values()) {
        writer.write(encode(": ping\n\n")).catch(() => {});
      }
    }, HEARTBEAT_MS);

    let doneSent = false;
    let usage: unknown = null;
    let lastSave = Date.now();
    let finished = false;

    try {
      const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "text/event-stream" };
      if (model.api_key) headers["Authorization"] = `Bearer ${model.api_key}`;

      const url = chatUrl(model);
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: model.model_id, messages, stream: true }),
        signal: state.controller.signal,
      });

      if (!response.ok) {
        const body = await safeText(response);
        throw new Error(`AI error ${response.status}: ${body.slice(0, 500)}`);
      }
      if (!response.body) throw new Error("AI response has no body");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const handleLine = async (line: string) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(":")) return;
        if (!trimmed.startsWith("data:")) return;
        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") { finished = true; return; }

        let parsed: any;
        try { parsed = JSON.parse(data); } catch { return; }

        if (parsed.usage) usage = parsed.usage;
        if (parsed.error) throw new Error(parsed.error.message || JSON.stringify(parsed.error));

        const choice = parsed.choices?.[0];
        if (choice?.finish_reason) finished = true;
        const delta = choice?.delta;
        const content = typeof delta?.content === "string" ? delta.content : "";
        if (content) {
          state.content += content;
          await this.broadcast(key, `data: ${JSON.stringify({ content })}\n\n`);
          if (Date.now() - lastSave > SAVE_INTERVAL_MS) {
            await this.persist(convId, idxHex, state.content, "streaming", {
              modelId: model.model_id,
              startedAt: state.startedAt,
            });
            lastSave = Date.now();
          }
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) await handleLine(line);
      }
      buffer += decoder.decode();
      if (buffer) await handleLine(buffer);

      if (!finished) throw new Error("AI stream ended unexpectedly");
      if (!state.content.trim()) throw new Error("AI returned an empty response");

      await this.persist(convId, idxHex, state.content, "complete", {
        modelId: model.model_id,
        startedAt: state.startedAt,
        usage,
        headings: parseHeadings(state.content),
      });
      await this.broadcast(key, "data: [DONE]\n\n");
      doneSent = true;
    } catch (err: any) {
      const aborted = state.controller.signal.aborted;
      const status = aborted ? "interrupted" : "error";
      const error = aborted ? "generation stopped" : String(err?.message || err).slice(0, 500);
      await this.persist(convId, idxHex, state.content, status, {
        modelId: model.model_id,
        startedAt: state.startedAt,
        error,
      });
      if (!doneSent) {
        const payload = aborted ? { interrupted: true } : { error };
        await this.broadcast(key, `data: ${JSON.stringify(payload)}\n\n`);
        await this.broadcast(key, "data: [DONE]\n\n");
        doneSent = true;
      }
    } finally {
      clearTimeout(timeout);
      clearInterval(heartbeat);
      for (const writer of state.subscribers.values()) {
        // Don't await: a dead subscriber must not block cleanup.
        writer.close().catch(() => {});
      }
      state.subscribers.clear();
      this.active.delete(key);
      try { await touchConversation(this.env, convId); } catch {}
    }
  }

  /** Replay a finished/partial answer then close the stream. */
  private replayResponse(content: string, marker: { error?: string; interrupted?: boolean } | null): Response {
    const parts: string[] = [];
    if (content) parts.push(`data: ${JSON.stringify({ replay: content })}\n\n`);
    if (marker?.error) parts.push(`data: ${JSON.stringify({ error: marker.error })}\n\n`);
    if (marker?.interrupted) parts.push(`data: ${JSON.stringify({ interrupted: true })}\n\n`);
    parts.push("data: [DONE]\n\n");
    return new Response(parts.join(""), { headers: SSE_HEADERS });
  }

  private errorResponse(idxHex: string, prefixHex: string, error: string, stream?: boolean): Response {
    if (stream === false) return json({ data: { idx: idxHex, prefix_idx: prefixHex, error }, em: error }, 502);
    return new Response(`data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`, {
      headers: { ...SSE_HEADERS, "X-Node-Idx": idxHex, "X-Prefix-Hex": prefixHex },
    });
  }

  private async broadcast(key: string, data: string): Promise<void> {
    const state = this.active.get(key);
    if (!state) return;
    // Deliberately fire-and-forget: awaiting a write to a subscriber whose tab
    // just closed can hang forever and stall the whole generation.
    for (const [id, writer] of state.subscribers) {
      writer.write(encode(data)).catch(() => state.subscribers.delete(id));
    }
  }

  // ------------------------------------------------------------------ storage

  private async allocateIdx(convId: string): Promise<string> {
    const row = await this.env.DB.prepare(
      "SELECT hex(idx) AS idx FROM chat_nodes WHERE conv_id = ? ORDER BY idx DESC LIMIT 1"
    ).bind(convId).first<{ idx: string }>();
    return nextIdxHex(row?.idx);
  }

  private async resolveParent(convId: string, parentIdx: string | null) {
    if (parentIdx) {
      const node = await this.getNode(convId, parentIdx);
      if (!node) throw new Error("parent node not found");
      return node;
    }
    return await this.env.DB.prepare(
      `SELECT hex(idx) AS idx, hex(prefix_idx) AS prefix_idx, user_content, assistant_content, meta
       FROM chat_nodes WHERE conv_id = ? ORDER BY idx DESC LIMIT 1`
    ).bind(convId).first<{ idx: string; prefix_idx: string; user_content: string; assistant_content: string; meta: string }>();
  }

  private async insertNode(convId: string, idxHex: string, prefixHex: string, message: string, userId: number, fromHeading?: string) {
    await this.env.DB.prepare(
      `INSERT INTO chat_nodes
         (conv_id, idx, title, prefix_idx, user_id, user_content, user_meta, assistant_content, meta, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)`
    ).bind(
      convId,
      toBytes(idxHex),
      message.slice(0, 60),
      toBytes(prefixHex),
      userId,
      message,
      JSON.stringify(fromHeading ? { from_heading: fromHeading.slice(0, 200) } : {}),
      JSON.stringify({ status: "streaming", streaming_started_at: Date.now() }),
      Math.floor(Date.now() / 1000)
    ).run();
  }

  private async getNode(convId: string, idxHex: string): Promise<NodeRow | null> {
    return await this.env.DB.prepare(
      `SELECT hex(idx) AS idx, hex(prefix_idx) AS prefix_idx, user_content, assistant_content, meta
       FROM chat_nodes WHERE conv_id = ? AND idx = ?`
    ).bind(convId, toBytes(idxHex)).first<NodeRow>();
  }

  private async buildContextFor(convId: string, pathEndingAt: string) {
    if (!pathEndingAt) return { messages: [], dropped: 0, chars: 0 };
    const selfIdx = pathEndingAt.slice(-4);
    const prefix = pathEndingAt.slice(0, -4);
    const nodes = await fetchPathNodes(this.env, convId, prefix, selfIdx);
    return buildContextMessages(nodes, contextMaxChars(this.env));
  }

  private async persist(
    convId: string,
    idxHex: string,
    content: string,
    status: string,
    opts: { modelId: string; error?: string; startedAt?: number; usage?: unknown; headings?: string[] }
  ) {
    const meta: Record<string, unknown> = {
      model_id: opts.modelId,
      status,
      streaming_started_at: opts.startedAt || Date.now(),
    };
    if (opts.error) meta.error = opts.error;
    if (opts.usage) meta.usage = opts.usage;
    if (opts.headings?.length) meta.headings = opts.headings.slice(0, 50);

    const res = await this.env.DB.prepare(
      "UPDATE chat_nodes SET assistant_content = ?, meta = ? WHERE conv_id = ? AND idx = ?"
    ).bind(content, JSON.stringify(meta), convId, toBytes(idxHex)).run();

    if (res.meta?.changes === 0) {
      console.error(`persist: node not found conv=${convId} idx=${idxHex} status=${status}`);
    }
  }

  private async resolveModel(modelId: string | undefined, userId: number): Promise<AiModel | null> {
    if (modelId) {
      const byId = await this.env.DB.prepare("SELECT * FROM ai_models WHERE id = ? AND user_id = ? LIMIT 1")
        .bind(modelId, userId).first<AiModel>();
      if (byId) return byId;
      const byModel = await this.env.DB.prepare(
        "SELECT * FROM ai_models WHERE model_id = ? AND user_id = ? ORDER BY is_default DESC, created_at ASC LIMIT 1"
      ).bind(modelId, userId).first<AiModel>();
      if (byModel) return byModel;
    }
    return await this.env.DB.prepare(
      "SELECT * FROM ai_models WHERE user_id = ? ORDER BY is_default DESC, created_at ASC LIMIT 1"
    ).bind(userId).first<AiModel>();
  }
}

// --------------------------------------------------------------------- utils

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function toBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  return bytes;
}

function joinPrefix(prefixHex: string, idxHex: string): string {
  return `${prefixHex || ""}${idxHex}`;
}

function parseMeta(raw: string | undefined | null): Record<string, any> {
  try { return JSON.parse(raw || "{}"); } catch { return {}; }
}

async function safeText(res: Response): Promise<string> {
  try { return await res.text(); } catch { return ""; }
}
