import { Hono } from "hono";
import { Env, User, hexToBytes } from "../lib/types";
import { requireUser } from "../middleware/auth";
import {
  createConversation,
  deleteConversation,
  getOwnedConversation,
  setConversationTitle,
} from "../lib/db";
import { buildSnippet, escapeLike } from "../lib/search";

interface ChatBody {
  conv_id?: string;
  message?: string;
  node_idx?: string;
  model_id?: string;
  from_heading?: string;
  title?: string;
}

const MAX_MESSAGE_CHARS = 32_000;
const HEX_IDX = /^[0-9a-f]{4}$/i;

export function createChatRoutes() {
  const api = new Hono<{ Bindings: Env; Variables: { user?: User } }>();

  api.use("*", requireUser);

  const stub = (c: any, convId: string) => {
    const id = c.env.CHAT_SESSION_DO.idFromName(convId);
    return c.env.CHAT_SESSION_DO.get(id) as any;
  };

  async function callDO(c: any, convId: string, path: string, init?: RequestInit) {
    return await stub(c, convId).fetch(new Request(`https://chat-do${path}`, init));
  }

  /** Validate payload and resolve the target conversation owned by the current user. */
  async function prepare(c: any, d: ChatBody, create: boolean) {
    const user = c.get("user") as User;
    const message = (d.message || "").trim();
    if (!message) return { error: c.json({ data: null, em: "message required" }, 400) };
    if (message.length > MAX_MESSAGE_CHARS) {
      return { error: c.json({ data: null, em: `message too long (max ${MAX_MESSAGE_CHARS})` }, 400) };
    }
    if (d.node_idx && !HEX_IDX.test(d.node_idx)) {
      return { error: c.json({ data: null, em: "invalid node_idx" }, 400) };
    }

    let convId = d.conv_id;
    if (!convId) {
      if (!create) return { error: c.json({ data: null, em: "conv_id required" }, 400) };
      const conv = await createConversation(c.env, user.id, message, d.model_id);
      convId = conv.id;
    } else {
      const conv = await getOwnedConversation(c.env, convId, user.id);
      if (!conv) return { error: c.json({ data: null, em: "conversation not found" }, 404) };
      if (d.node_idx) {
        const parent = await c.env.DB.prepare(
          "SELECT hex(idx) AS idx FROM chat_nodes WHERE conv_id = ? AND idx = ?"
        ).bind(convId, hexToBytes(d.node_idx)).first();
        if (!parent) return { error: c.json({ data: null, em: "parent node not found" }, 400) };
      }
    }
    return { user, convId, message };
  }

  function forward(res: Response, convId: string): Response {
    const headers = new Headers();
    for (const key of ["Content-Type", "Cache-Control", "X-Node-Idx", "X-Prefix-Hex"]) {
      const value = res.headers.get(key);
      if (value) headers.set(key, value);
    }
    headers.set("X-Conv-Id", convId);
    if (!headers.has("Cache-Control")) headers.set("Cache-Control", "no-cache");
    // Keep SSE connections from being buffered by proxies.
    headers.set("X-Accel-Buffering", "no");
    return new Response(res.body, { status: res.status, headers });
  }

  // ---------------------------------------------------------------- commands

  api.post("/send", async (c) => {
    const body = await c.req.json<{ data: ChatBody }>();
    const d = body.data || {};
    const prep = await prepare(c, d, true);
    if ("error" in prep) return prep.error;

    const res = await callDO(c, prep.convId!, "/send", {
      method: "POST",
      body: JSON.stringify({
        convId: prep.convId,
        userId: prep.user!.id,
        message: prep.message,
        parentIdx: d.node_idx || null,
        modelId: d.model_id,
        fromHeading: d.from_heading,
        stream: false,
      }),
    });
    return forward(res, prep.convId!);
  });

  api.post("/send/stream", async (c) => {
    const body = await c.req.json<{ data: ChatBody }>();
    const d = body.data || {};
    const prep = await prepare(c, d, true);
    if ("error" in prep) return prep.error;

    const res = await callDO(c, prep.convId!, "/send", {
      method: "POST",
      body: JSON.stringify({
        convId: prep.convId,
        userId: prep.user!.id,
        message: prep.message,
        parentIdx: d.node_idx || null,
        modelId: d.model_id,
        fromHeading: d.from_heading,
        stream: true,
      }),
      headers: { "Content-Type": "application/json" },
    });
    return forward(res, prep.convId!);
  });

  /** Regenerate the assistant answer of an existing node (keeps the user message). */
  api.post("/node/retry", async (c) => {
    const body = await c.req.json<{ data: ChatBody }>();
    const d = body.data || {};
    const conv = d.conv_id
      ? await getOwnedConversation(c.env, d.conv_id, c.get("user")!.id)
      : null;
    if (!conv) return c.json({ data: null, em: "conversation not found" }, 404);
    if (!d.node_idx || !HEX_IDX.test(d.node_idx)) {
      return c.json({ data: null, em: "node_idx required" }, 400);
    }

    const res = await callDO(c, conv.id, "/retry", {
      method: "POST",
      body: JSON.stringify({
        convId: conv.id,
        userId: c.get("user")!.id,
        nodeIdx: d.node_idx,
        modelId: d.model_id,
        stream: true,
      }),
      headers: { "Content-Type": "application/json" },
    });
    return forward(res, conv.id);
  });

  /** Subscribe to a node's stream (reconnect) or replay a finished answer. */
  api.get("/node/stream", async (c) => {
    const convId = c.req.query("conv_id") || "";
    const nodeIdx = c.req.query("node_idx") || "";
    const conv = convId ? await getOwnedConversation(c.env, convId, c.get("user")!.id) : null;
    if (!conv) return c.json({ data: null, em: "conversation not found" }, 404);
    if (!HEX_IDX.test(nodeIdx)) return c.json({ data: null, em: "invalid node_idx" }, 400);

    const res = await callDO(c, convId, `/subscribe?convId=${convId}&nodeIdx=${nodeIdx}`);
    return forward(res, convId);
  });

  api.get("/node/status", async (c) => {
    const convId = c.req.query("conv_id") || "";
    const nodeIdx = c.req.query("node_idx") || "";
    const conv = convId ? await getOwnedConversation(c.env, convId, c.get("user")!.id) : null;
    if (!conv) return c.json({ data: null, em: "conversation not found" }, 404);
    if (!HEX_IDX.test(nodeIdx)) return c.json({ data: null, em: "invalid node_idx" }, 400);

    const res = await callDO(c, convId, `/status?convId=${convId}&nodeIdx=${nodeIdx}`);
    return new Response(res.body, { status: res.status, headers: { "Content-Type": "application/json" } });
  });

  api.post("/node/abort", async (c) => {
    const body = await c.req.json<{ data: ChatBody }>();
    const d = body.data || {};
    const conv = d.conv_id
      ? await getOwnedConversation(c.env, d.conv_id, c.get("user")!.id)
      : null;
    if (!conv) return c.json({ data: null, em: "conversation not found" }, 404);
    if (!d.node_idx || !HEX_IDX.test(d.node_idx)) return c.json({ data: null, em: "node_idx required" }, 400);

    const res = await callDO(c, conv.id, `/abort?convId=${conv.id}&nodeIdx=${d.node_idx}`);
    return new Response(res.body, { status: res.status, headers: { "Content-Type": "application/json" } });
  });

  api.post("/node/delete", async (c) => {
    const body = await c.req.json<{ data: ChatBody }>();
    const d = body.data || {};
    const conv = d.conv_id
      ? await getOwnedConversation(c.env, d.conv_id, c.get("user")!.id)
      : null;
    if (!conv) return c.json({ data: null, em: "conversation not found" }, 404);
    if (!d.node_idx || !HEX_IDX.test(d.node_idx)) return c.json({ data: null, em: "node_idx required" }, 400);

    // Delete the node and every descendant (descendants carry it in prefix_idx).
    await c.env.DB.prepare(
      `DELETE FROM chat_nodes
       WHERE conv_id = ?
         AND (idx = ? OR hex(prefix_idx) LIKE '%' || ? || '%')`
    ).bind(conv.id, hexToBytes(d.node_idx), d.node_idx.toLowerCase()).run();

    return c.json({ data: { deleted: true }, em: "" });
  });

  // ----------------------------------------------------------------- queries

  /**
   * Full-text search over the current user's message content. Conversation
   * titles are filtered client-side because /list already returns them all.
   * LIKE keeps this dependency-free; see ADR-030 for the FTS5 path.
   */
  api.get("/search", async (c) => {
    const q = (c.req.query("q") || "").trim();
    if (!q) return c.json({ data: { query: "", results: [], limited: false }, em: "" });
    if (q.length > 100) return c.json({ data: null, em: "query too long (max 100)" }, 400);

    const like = `%${escapeLike(q)}%`;
    const rows = await c.env.DB.prepare(
      `SELECT n.conv_id,
              hex(n.idx) AS node_idx,
              hex(n.prefix_idx) AS prefix_idx,
              n.title AS node_title,
              n.user_content,
              n.assistant_content,
              n.created_at,
              c.title AS conv_title,
              c.updated_at
         FROM chat_nodes n
         JOIN conversations c ON c.id = n.conv_id
        WHERE c.user_id = ?
          AND (n.user_content LIKE ? ESCAPE '!' OR n.assistant_content LIKE ? ESCAPE '!')
        ORDER BY n.created_at DESC
        LIMIT 41`
    ).bind(c.get("user")!.id, like, like).all<any>();

    const rowsAll = rows.results || [];
    const limited = rowsAll.length > 40;
    const results = rowsAll.slice(0, 40).map((row) => {
      const { field, snippet } = buildSnippet(row.user_content, row.assistant_content, q);
      return {
        conv_id: row.conv_id,
        conv_title: row.conv_title || "",
        node_idx: row.node_idx,
        prefix_idx: row.prefix_idx || "",
        node_title: row.node_title || "",
        field,
        snippet,
        created_at: row.created_at,
        updated_at: row.updated_at,
      };
    });

    return c.json({ data: { query: q, results, limited }, em: "" });
  });

  api.get("/list", async (c) => {
    const user = c.get("user")!;
    const rows = await c.env.DB.prepare(
      `SELECT c.id, c.title, c.model_id, c.created_at, c.updated_at,
              (SELECT COUNT(*) FROM chat_nodes n WHERE n.conv_id = c.id) AS node_count,
              (SELECT user_content FROM chat_nodes n WHERE n.conv_id = c.id ORDER BY idx LIMIT 1) AS preview
       FROM conversations c
       WHERE c.user_id = ?
       ORDER BY c.updated_at DESC`
    ).bind(user.id).all();
    return c.json({ data: rows.results || [], em: "" });
  });

  api.get("/tree", async (c) => {
    const convId = c.req.query("conv_id");
    if (!convId) return c.json({ data: null, em: "conv_id required" }, 400);
    const conv = await getOwnedConversation(c.env, convId, c.get("user")!.id);
    if (!conv) return c.json({ data: null, em: "conversation not found" }, 404);

    // Abandoned streams (DO evicted, tab closed before writing) should not look
    // like they are still generating forever.
    await c.env.DB.prepare(
      `UPDATE chat_nodes
          SET meta = json_set(meta, '$.status', 'interrupted', '$.error', 'generation abandoned')
        WHERE conv_id = ?
          AND json_extract(meta, '$.status') = 'streaming'
          AND CAST(json_extract(meta, '$.streaming_started_at') AS INTEGER) < ?`
    ).bind(convId, Date.now() - 10 * 60 * 1000).run();

    const nodes = await c.env.DB.prepare(
      `SELECT conv_id, hex(idx) AS idx, title, hex(prefix_idx) AS prefix_idx,
              hex(scatter_from) AS scatter_from, hex(gather_from) AS gather_from,
              user_id, user_content, user_meta, assistant_content, meta, created_at
       FROM chat_nodes WHERE conv_id = ? ORDER BY idx`
    ).bind(convId).all();

    return c.json({ data: { conversation: conv, nodes: nodes.results || [] }, em: "" });
  });

  api.get("/export", async (c) => {
    const convId = c.req.query("conv_id") || "";
    const nodeIdx = (c.req.query("node_idx") || "").toLowerCase();
    const format = c.req.query("format") || "markdown";
    const conv = await getOwnedConversation(c.env, convId, c.get("user")!.id);
    if (!conv) return c.json({ data: null, em: "conversation not found" }, 404);

    const all = await c.env.DB.prepare(
      `SELECT hex(idx) AS idx, title, hex(prefix_idx) AS prefix_idx, user_content,
              assistant_content, meta, created_at
         FROM chat_nodes WHERE conv_id = ? ORDER BY idx`
    ).bind(convId).all<any>();
    const nodes = all.results || [];
    const filename = (conv.title || "conversation").replace(/[^\w\u4e00-\u9fa5-]+/g, "_").slice(0, 80);

    if (format === "json") {
      const body = JSON.stringify({ conversation: conv, nodes }, null, 2);
      return new Response(body, {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}.json"`,
        },
      });
    }

    const focus = nodeIdx || nodes[nodes.length - 1]?.idx || "";
    const focusNode = nodes.find(n => n.idx.toLowerCase() === focus);
    const path = focusNode
      ? [...(focusNode.prefix_idx || "").toLowerCase().match(/.{4}/g) || []]
          .map(h => nodes.find(n => n.idx.toLowerCase() === h))
          .filter(Boolean)
          .concat(focusNode)
      : [];

    const parts = [`# ${conv.title || "Conversation"}\n`];
    for (const node of path) {
      parts.push(`## You\n\n${node.user_content}\n`);
      if (node.assistant_content) parts.push(`## AI\n\n${node.assistant_content}\n`);
      parts.push("---\n");
    }

    return new Response(parts.join("\n"), {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}.md`,
      },
    });
  });

  api.post("/conversation/rename", async (c) => {
    const body = await c.req.json<{ data: ChatBody }>();
    const d = body.data || {};
    const conv = d.conv_id
      ? await getOwnedConversation(c.env, d.conv_id, c.get("user")!.id)
      : null;
    if (!conv) return c.json({ data: null, em: "conversation not found" }, 404);
    if (!d.title?.trim()) return c.json({ data: null, em: "title required" }, 400);

    await setConversationTitle(c.env, conv.id, d.title.trim());
    return c.json({ data: { id: conv.id, title: d.title.trim().slice(0, 200) }, em: "" });
  });

  api.post("/conversation/delete", async (c) => {
    const body = await c.req.json<{ data: ChatBody }>();
    const d = body.data || {};
    const conv = d.conv_id
      ? await getOwnedConversation(c.env, d.conv_id, c.get("user")!.id)
      : null;
    if (!conv) return c.json({ data: null, em: "conversation not found" }, 404);

    // Stop in-flight generations before removing rows so they cannot resurrect them.
    await callDO(c, conv.id, "/abort-all", { method: "POST" });
    await deleteConversation(c.env, conv.id);
    return c.json({ data: { deleted: true }, em: "" });
  });

  api.get("/models", async (c) => {
    const rows = await c.env.DB.prepare(
      "SELECT id, model_id, display_name, provider_name, is_default FROM ai_models WHERE user_id = ? ORDER BY provider_name, model_id"
    ).bind(c.get("user")!.id).all();
    return c.json({ data: rows.results || [], em: "" });
  });

  return api;
}
