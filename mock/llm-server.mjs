#!/usr/bin/env node
/**
 * Local mock OpenAI-compatible LLM server for integration tests.
 *
 * Zero dependencies, ESM, Node 22.
 *
 *   node mock/llm-server.mjs --port 8811
 *
 * See mock/README.md for model behaviours and curl examples.
 */
import http from "node:http";
import { pathToFileURL } from "node:url";

export const MOCK_MODELS = [
  "mock-fast",
  "mock-slow",
  "mock-long",
  "mock-error",
  "mock-midfail",
  "mock-hang",
  "mock-usage",
];

const MODEL_DESCRIPTIONS = {
  "mock-fast": "deterministic markdown, streamed in ~8 small chunks",
  "mock-slow": "same content as mock-fast, 400ms per chunk",
  "mock-long": "~40KB of repeated markdown, chunked",
  "mock-error": "HTTP 500 JSON error after the request is received",
  "mock-midfail": "2 SSE chunks then an abrupt socket destroy",
  "mock-hang": "headers + 1 chunk, then nothing forever",
  "mock-usage": "normal content with an OpenAI-style usage object",
};

const MODEL_IDS = new Set(MOCK_MODELS);
const DEFAULT_MODEL = "mock-fast";

/* ------------------------------------------------------------------ */
/* Pure content generation                                             */
/* ------------------------------------------------------------------ */

/** FNV-1a 32-bit hash, returned as an unsigned number. */
export function hash32(input) {
  let h = 0x811c9dc5;
  const s = String(input ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function quoteForAnswer(userText) {
  return String(userText ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n+/g, " ")
    .replace(/```/g, "'''")
    .trim();
}

/**
 * Deterministic markdown answer derived from the last user message.
 * Exactly two `## ` heading lines (`## Alpha`, `## Beta`); each section has a
 * paragraph quoting the user message and a fenced code block.
 */
export function mockAnswer(userText) {
  const text = String(userText ?? "");
  const hex = hash32(text).toString(16).padStart(8, "0");
  const quote = quoteForAnswer(text) || "(empty message)";

  const alphaPara =
    'You asked: "' +
    quote +
    '". This is the deterministic alpha section from the mock LLM (seed `' +
    hex +
    "`, prompt " +
    text.length +
    " chars), generated so integration tests can assert on exact output.";

  const betaPara =
    'You asked: "' +
    quote +
    '". This beta section closes the reply with the same seed `' +
    hex +
    "` and the same prompt length (" +
    text.length +
    " chars).";

  return [
    "## Alpha",
    "",
    alphaPara,
    "",
    "```js",
    'const section = "alpha";',
    'const seed = "' + hex + '";',
    "console.log(section, seed);",
    "```",
    "",
    "## Beta",
    "",
    betaPara,
    "",
    "```text",
    "mock-beta seed=" + hex + " prompt_chars=" + text.length,
    "```",
    "",
  ].join("\n");
}

function buildLongAnswer(userText) {
  const text = String(userText ?? "");
  const hex = hash32(text).toString(16).padStart(8, "0");
  const quote = quoteForAnswer(text) || "(empty message)";

  const parts = [
    "## Long Mock Answer",
    "",
    'Prompt: "' + quote + '". Seed `' + hex + "`. This response is roughly 40KB of repeated markdown used to exercise context and token budgets.",
    "",
  ];
  let length = parts.join("\n").length;
  let i = 0;
  while (length < 40000) {
    i++;
    const para =
      "### Part " +
      i +
      "\n\n" +
      "Paragraph " +
      i +
      " of the long mock answer restates the mock seed `" +
      hex +
      "` and pads the context window with stable, boring prose. The quick brown fox jumps over the lazy dog while integration tests measure how much text the client can carry without truncating or dropping chunks.\n\n" +
      "- bullet " +
      i +
      ".1: deterministic filler, no randomness\n" +
      "- bullet " +
      i +
      ".2: seed `" +
      hex +
      "`\n" +
      "- bullet " +
      i +
      ".3: approximately forty kilobytes total\n";
    parts.push(para);
    length += para.length;
  }
  parts.push("## Long Mock Answer End\n\nThat is the end of the long mock answer.\n");
  return parts.join("\n");
}

/** Split text into at most `count` chunks, preferring newline boundaries. */
function chunkify(text, count) {
  const out = [];
  let pos = 0;
  while (pos < text.length && out.length < count) {
    const remainingParts = count - out.length;
    const remaining = text.length - pos;
    if (remainingParts === 1) {
      out.push(text.slice(pos));
      break;
    }
    const size = Math.ceil(remaining / remainingParts);
    let end = pos + size;
    const nl = text.indexOf("\n", end);
    if (nl !== -1 && nl + 1 - end <= 80) end = nl + 1;
    if (end >= text.length) {
      out.push(text.slice(pos));
      break;
    }
    out.push(text.slice(pos, end));
    pos = end;
  }
  return out;
}

/** Split text into fixed-size slices (used by mock-long). */
function sliceBySize(text, size) {
  const out = [];
  for (let pos = 0; pos < text.length; pos += size) {
    out.push(text.slice(pos, pos + size));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part && typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  return content == null ? "" : String(content);
}

function lastUserText(messages) {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === "user") return textOfContent(m.content);
  }
  return "";
}

function promptChars(messages) {
  if (!Array.isArray(messages)) return 0;
  let n = 0;
  for (const m of messages) n += textOfContent(m && m.content).length;
  return n;
}

function makeUsage(promptLength, content) {
  const prompt_tokens = Math.max(1, Math.ceil(promptLength / 4));
  const completion_tokens = Math.max(1, Math.ceil(String(content ?? "").length / 4));
  return {
    prompt_tokens,
    completion_tokens,
    total_tokens: prompt_tokens + completion_tokens,
  };
}

function errorBody(type, message, code) {
  return { error: { message, type, param: null, code: code || null } };
}

function isGone(res) {
  return res.destroyed || res.writableEnded;
}

function sendJson(res, status, obj) {
  if (isGone(res)) return;
  const body = JSON.stringify(obj);
  try {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
    });
    res.end(body);
  } catch {
    try {
      res.destroy();
    } catch {
      /* ignore */
    }
  }
}

function writeData(res, obj) {
  if (isGone(res)) return false;
  try {
    return res.write("data: " + JSON.stringify(obj) + "\n\n");
  } catch {
    return false;
  }
}

function writeRaw(res, raw) {
  if (isGone(res)) return false;
  try {
    return res.write(raw);
  } catch {
    return false;
  }
}

function startSse(res) {
  if (isGone(res)) return false;
  try {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    return true;
  } catch {
    return false;
  }
}

function contentChunk(id, model, created, content) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  };
}

function finishChunk(id, model, created, usage) {
  const chunk = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  };
  if (usage) chunk.usage = usage;
  return chunk;
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function isAuthorized(req, expectedKey) {
  const header = req.headers.authorization || "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return Boolean(match) && match[1].trim() === expectedKey;
}

/* ------------------------------------------------------------------ */
/* Logging                                                             */
/* ------------------------------------------------------------------ */

function logRequest(meta, status) {
  const line = [
    "[mock-llm]",
    meta.method,
    meta.path,
    "model=" + meta.model,
    "msgs=" + meta.messages,
    "chars=" + meta.chars,
    "stream=" + meta.stream,
    "status=" + status,
    "aborted=" + meta.aborted,
    "last_user=" + JSON.stringify(meta.lastUser.slice(0, 80)),
    "dur=" + (Date.now() - meta.started) + "ms",
  ].join(" ");
  process.stderr.write(line + "\n");
}

/* ------------------------------------------------------------------ */
/* Request handling                                                    */
/* ------------------------------------------------------------------ */

async function streamText(res, id, model, created, chunks, delayMs, usage) {
  if (!startSse(res)) return false;

  for (let i = 0; i < chunks.length; i++) {
    if (i > 0 && delayMs > 0) {
      await sleep(delayMs);
      if (isGone(res)) return false;
    }
    if (!writeData(res, contentChunk(id, model, created, chunks[i]))) return false;
  }

  if (!writeData(res, finishChunk(id, model, created, usage))) return false;
  if (!writeRaw(res, "data: [DONE]\n\n")) return false;

  try {
    res.end();
  } catch {
    return false;
  }
  return true;
}

async function handleRequest(req, res, opts, state) {
  const url = new URL(req.url || "/", "http://" + (opts.host || "127.0.0.1"));
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    /* keep raw path */
  }
  if (path.length > 1) path = path.replace(/\/+$/, "") || "/";

  const meta = {
    started: Date.now(),
    method: req.method || "GET",
    path,
    model: "-",
    messages: 0,
    chars: 0,
    stream: false,
    lastUser: "",
    aborted: false,
  };

  let logged = false;
  const finish = (status) => {
    if (logged) return;
    logged = true;
    logRequest(meta, status);
  };

  res.on("close", () => {
    if (!res.writableEnded) meta.aborted = true;
  });
  res.on("error", () => {
    /* EPIPE / ECONNRESET from clients going away: nothing to do */
  });

  try {
    // Auth applies to every endpoint when a key is required.
    if (opts.requireKey && !isAuthorized(req, opts.requireKey)) {
      sendJson(
        res,
        401,
        errorBody(
          "invalid_request_error",
          "Incorrect API key provided. This mock server requires a specific bearer token.",
          "invalid_api_key",
        ),
      );
      finish(401);
      return;
    }

    if (path === "/v1/models" || path === "/models") {
      if (meta.method !== "GET") {
        sendJson(res, 405, errorBody("invalid_request_error", "Method not allowed", "method_not_allowed"));
        finish(405);
        return;
      }
      sendJson(res, 200, {
        object: "list",
        data: MOCK_MODELS.map((id, index) => ({
          id,
          object: "model",
          created: 1700000000 + index,
          owned_by: "mock",
          description: MODEL_DESCRIPTIONS[id],
        })),
      });
      finish(200);
      return;
    }

    if (path === "/v1/chat/completions" || path === "/chat/completions") {
      if (meta.method !== "POST") {
        sendJson(res, 405, errorBody("invalid_request_error", "Method not allowed", "method_not_allowed"));
        finish(405);
        return;
      }

      let body;
      try {
        const raw = await readBody(req);
        body = raw ? JSON.parse(raw) : {};
      } catch (err) {
        sendJson(res, 400, errorBody("invalid_request_error", "Invalid JSON body: " + err.message, "invalid_json"));
        finish(400);
        return;
      }

      const requested = typeof body.model === "string" && body.model ? body.model : DEFAULT_MODEL;
      const model = MODEL_IDS.has(requested) ? requested : DEFAULT_MODEL;
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const userText = lastUserText(messages);
      const chars = promptChars(messages);
      const wantsStream = body.stream === true || model === "mock-hang" || model === "mock-midfail";
      const includeUsage =
        model === "mock-usage" || Boolean(body.stream_options && body.stream_options.include_usage);

      meta.model = model;
      meta.messages = messages.length;
      meta.chars = chars;
      meta.stream = wantsStream;
      meta.lastUser = String(userText);

      if (state.failFirstPending) {
        state.failFirstPending = false;
        sendJson(
          res,
          500,
          errorBody("server_error", "--fail-first: simulated failure for the first chat request", "mock_fail_first"),
        );
        finish(500);
        return;
      }

      if (model === "mock-error") {
        sendJson(
          res,
          500,
          errorBody("server_error", "mock-error: simulated upstream failure after the request was received", "mock_error"),
        );
        finish(500);
        return;
      }

      state.seq += 1;
      const created = Math.floor(Date.now() / 1000);
      const id = "chatcmpl-mock-" + hash32(model + "\u0000" + userText).toString(16).padStart(8, "0") + "-" + state.seq;

      // Content + chunk plan per model.
      let content;
      let chunks;
      if (model === "mock-long") {
        content = buildLongAnswer(userText);
        chunks = sliceBySize(content, 4000);
      } else {
        content = mockAnswer(userText);
        chunks = chunkify(content, 8);
      }

      const usage = makeUsage(chars, content);
      const delayMs = model === "mock-slow" ? 400 : opts.chunkDelay;

      if (model === "mock-hang") {
        if (startSse(res)) {
          writeData(res, contentChunk(id, model, created, chunks[0]));
          // Keep the connection open until the client goes away or we shut down.
          await new Promise((resolve) => {
            res.once("close", resolve);
            res.once("error", resolve);
          });
        }
        finish(200);
        return;
      }

      if (model === "mock-midfail") {
        if (startSse(res)) {
          writeData(res, contentChunk(id, model, created, chunks[0]));
          await sleep(delayMs > 0 ? delayMs : 15);
          if (!isGone(res)) writeData(res, contentChunk(id, model, created, chunks[1]));
          await sleep(delayMs > 0 ? delayMs : 15);
          // Abrupt cut: no finish chunk, no [DONE].
          try {
            res.destroy();
          } catch {
            /* ignore */
          }
        }
        finish(200);
        return;
      }

      if (!wantsStream) {
        sendJson(res, 200, {
          id,
          object: "chat.completion",
          created,
          model,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage,
        });
        finish(200);
        return;
      }

      const completed = await streamText(
        res,
        id,
        model,
        created,
        chunks,
        delayMs,
        includeUsage ? usage : undefined,
      );
      finish(completed ? 200 : 200);
      return;
    }

    sendJson(res, 404, errorBody("invalid_request_error", "Unknown path: " + path, "not_found"));
    finish(404);
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, errorBody("server_error", String((err && err.message) || err), "mock_internal_error"));
      finish(500);
    } else {
      try {
        res.destroy();
      } catch {
        /* ignore */
      }
      finish(500);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Server factory                                                      */
/* ------------------------------------------------------------------ */

export function createMockServer(options = {}) {
  const opts = {
    host: "127.0.0.1",
    port: 8811,
    chunkDelay: 15,
    failFirst: false,
    requireKey: "",
    ...options,
  };
  const state = { failFirstPending: Boolean(opts.failFirst), seq: 0 };
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    handleRequest(req, res, opts, state).catch((err) => {
      process.stderr.write("[mock-llm] internal error: " + (err && err.stack ? err.stack : err) + "\n");
      if (!res.headersSent) {
        sendJson(res, 500, errorBody("server_error", "internal mock error", "mock_internal_error"));
      } else {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
      }
    });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  return { server, sockets, opts, state };
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

const USAGE = `Usage: node mock/llm-server.mjs [options]

Options:
  --port <n>             Port to listen on (default: 8811)
  --host <addr>          Host/interface to bind (default: 127.0.0.1)
  --chunk-delay <ms>     Delay between SSE chunks (default: 15)
  --fail-first           Fail the first chat request with HTTP 500, then succeed
  --require-key <key>    Require "Authorization: Bearer <key>" (401 otherwise)
  --help                 Show this help

Models: ${MOCK_MODELS.join(", ")}
`;

export function parseArgs(argv) {
  const opts = { host: "127.0.0.1", port: 8811, chunkDelay: 15, failFirst: false, requireKey: "" };
  const takeValue = (flag, inline) => {
    if (inline !== undefined) return inline;
    const next = argv[++i];
    if (next === undefined || next.startsWith("--")) throw new Error(flag + " requires a value");
    return next;
  };
  let i = 0;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    switch (flag) {
      case "--port": {
        const raw = takeValue("--port", inline);
        const n = Number(raw);
        if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error("invalid --port: " + raw);
        opts.port = n;
        break;
      }
      case "--host":
        opts.host = takeValue("--host", inline);
        break;
      case "--chunk-delay": {
        const raw = takeValue("--chunk-delay", inline);
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0) throw new Error("invalid --chunk-delay: " + raw);
        opts.chunkDelay = n;
        break;
      }
      case "--require-key":
        opts.requireKey = takeValue("--require-key", inline);
        break;
      case "--fail-first":
        if (inline !== undefined) throw new Error("--fail-first takes no value");
        opts.failFirst = true;
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        throw new Error("unknown argument: " + arg);
    }
  }
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write("[mock-llm] " + err.message + "\n\n" + USAGE);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }

  const { server, sockets } = createMockServer(opts);

  server.on("error", (err) => {
    process.stderr.write("[mock-llm] server error: " + err.message + "\n");
    process.exit(1);
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write("[mock-llm] " + signal + " received, shutting down\n");
    server.close(() => process.exit(0));
    for (const socket of sockets) {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await new Promise((resolve) => {
    server.listen(opts.port, opts.host, () => {
      process.stderr.write(
        "[mock-llm] listening on http://" +
          opts.host +
          ":" +
          opts.port +
          " chunk-delay=" +
          opts.chunkDelay +
          "ms fail-first=" +
          opts.failFirst +
          " require-key=" +
          (opts.requireKey ? "yes" : "no") +
          "\n",
      );
      resolve();
    });
  });
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main();
}
