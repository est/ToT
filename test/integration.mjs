#!/usr/bin/env node
/**
 * End-to-end integration test.
 *
 * Starts a local mock LLM (mock/llm-server.mjs) and `wrangler dev` against an
 * isolated D1/DO state dir (.tmp/itest), then drives the real HTTP API.
 * Requires Node 22+. No extra dependencies.
 *
 *   node test/integration.mjs
 *
 * Pass --keep to leave the servers running and the state dir in place.
 */
import { spawn, spawnSync, execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MOCK_PORT = Number(process.env.MOCK_PORT || 8821);
const WORKER_PORT = Number(process.env.WORKER_PORT || 8801);
const BASE = `http://127.0.0.1:${WORKER_PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const PERSIST = ".tmp/itest";
const KEEP = process.argv.includes("--keep");

const children = [];
let failures = 0;
let passes = 0;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function info(msg) { console.log(`\x1b[36m• ${msg}\x1b[0m`); }
function pass(msg) { passes++; console.log(`\x1b[32m✔ ${msg}\x1b[0m`); }
function fail(msg, detail) {
  failures++;
  console.log(`\x1b[31m✘ ${msg}\x1b[0m`);
  if (detail !== undefined) console.log("   ", typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 600));
}
function assert(cond, msg, detail) {
  if (cond) pass(msg); else fail(msg, detail);
  return !!cond;
}
function assertEq(actual, expected, msg) {
  return assert(actual === expected, msg, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ---------------------------------------------------------------- HTTP client

class Client {
  constructor(name) { this.name = name; this.cookie = ""; }

  async raw(path, { method = "GET", data, headers = {}, signal } = {}) {
    const h = { ...headers };
    if (this.cookie) h.Cookie = this.cookie;
    let body;
    if (data !== undefined) {
      h["Content-Type"] = "application/json";
      body = JSON.stringify({ data });
    }
    const res = await fetch(`${BASE}${path}`, { method, headers: h, body, signal });
    const setCookie = res.headers.getSetCookie?.() || [];
    if (setCookie.length) this.cookie = setCookie[0].split(";")[0];
    return res;
  }

  async json(path, opts) {
    const res = await this.raw(path, opts);
    let body = null;
    try { body = await res.json(); } catch {}
    return { status: res.status, body, headers: res.headers };
  }
}

async function* sseEvents(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let cut;
      while ((cut = buf.search(/\r?\n\r?\n/)) >= 0) {
        const block = buf.slice(0, cut);
        buf = buf.slice(cut).replace(/^\r?\n\r?\n/, "");
        for (const line of block.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") { yield { done: true }; return; }
          try { yield JSON.parse(data); } catch {}
        }
      }
    }
  } finally {
    try { await reader.cancel(); } catch {}
  }
}

async function collect(res) {
  const out = { content: "", replay: "", error: "", interrupted: false, done: false, events: 0 };
  for await (const ev of sseEvents(res)) {
    out.events++;
    if (ev.done) out.done = true;
    if (typeof ev.replay === "string") { out.replay = ev.replay; out.content = ev.replay; }
    if (typeof ev.content === "string") out.content += ev.content;
    if (ev.error) out.error = ev.error;
    if (ev.interrupted) out.interrupted = true;
  }
  return out;
}

// ------------------------------------------------------------------ servers

async function waitForHttp(url, timeoutMs = 90_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return true;
    } catch {}
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${url}`);
}

let mockLog = "";

function killPort(port) {
  try {
    const out = execSync(`lsof -tiTCP:${port} -sTCP:LISTEN || true`, { encoding: "utf8" });
    for (const pid of out.split(/\s+/).filter(Boolean)) {
      try { process.kill(Number(pid), "SIGKILL"); } catch {}
    }
  } catch {}
}

function startMock() {
  const child = spawn(process.execPath, ["mock/llm-server.mjs", "--port", String(MOCK_PORT), "--chunk-delay", "45"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  children.push(child);
  child.stderr.on("data", d => {
    mockLog += d.toString();
    if (process.env.VERBOSE) process.stderr.write(`[mock] ${d}`);
  });
  return child;
}

function startWorker() {
  const child = spawn("npx", ["wrangler", "dev", "--port", String(WORKER_PORT), "--persist-to", PERSIST, "--var", "ALLOW_DEV_LOGIN:1"], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  children.push(child);
  child.stderr.on("data", d => process.env.VERBOSE && process.stderr.write(`[wrangler] ${d}`));
  return child;
}

function shutdown() {
  for (const child of children) {
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    try { child.kill("SIGTERM"); } catch {}
  }
  killPort(MOCK_PORT);
  killPort(WORKER_PORT);
}

// ------------------------------------------------------------------- helpers

async function login(client, email) {
  const res = await client.raw("/api/auth/dev-login", { method: "POST", data: { email } });
  if (res.status !== 200) throw new Error(`dev-login failed: ${res.status}`);
  return client;
}

async function send(client, { conv_id, message, node_idx, model_id, from_heading }) {
  const res = await client.raw("/api/chat/send/stream", {
    method: "POST",
    data: { conv_id, message, node_idx, model_id, from_heading },
  });
  if (res.status !== 200) {
    const text = await res.text();
    throw new Error(`send failed: ${res.status} ${text}`);
  }
  return {
    res,
    convId: (res.headers.get("x-conv-id") || "").toLowerCase(),
    nodeIdx: (res.headers.get("x-node-idx") || "").toLowerCase(),
    prefixHex: (res.headers.get("x-prefix-hex") || "").toLowerCase(),
  };
}

async function status(client, convId, nodeIdx) {
  const { body } = await client.json(`/api/chat/node/status?conv_id=${convId}&node_idx=${nodeIdx}`);
  return body?.data;
}

// --------------------------------------------------------------------- main

async function main() {
  info("preparing isolated state");
  if (!KEEP) rmSync(resolve(ROOT, PERSIST), { recursive: true, force: true });
  const migrate = spawnSync("npx", ["wrangler", "d1", "migrations", "apply", "tot-db", "--local", "--persist-to", PERSIST], {
    cwd: ROOT, encoding: "utf8",
  });
  if (migrate.status !== 0) {
    console.error(migrate.stdout, migrate.stderr);
    throw new Error("migrations failed");
  }

  killPort(MOCK_PORT);
  killPort(WORKER_PORT);

  info("starting mock LLM and wrangler dev");
  startMock();
  await waitForHttp(`${MOCK}/v1/models`);
  startWorker();
  await waitForHttp(`${BASE}/api/health`);

  const anon = new Client("anon");

  // ------------------------------------------------------------ auth guards
  for (const path of ["/api/chat/list", "/api/chat/search?q=x", "/api/provider/list", "/api/chat/models", "/api/chat/tree?conv_id=x"]) {
    const { status: st } = await anon.json(path);
    assertEq(st, 401, `unauthenticated GET ${path} -> 401`);
  }
  const unauthSend = await anon.raw("/api/chat/send/stream", { method: "POST", data: { message: "hi" } });
  assertEq(unauthSend.status, 401, "unauthenticated send -> 401");
  const unauthDelete = await anon.raw("/api/provider/delete", { method: "POST", data: { base_url: "http://evil" } });
  assertEq(unauthDelete.status, 401, "unauthenticated provider delete -> 401");

  // ------------------------------------------------------------------ setup
  const alice = await login(new Client("alice"), "alice@test.local");
  const bob = await login(new Client("bob"), "bob@test.local");

  info("registering mock provider");
  const providerModels = ["mock-fast", "mock-slow", "mock-error", "mock-midfail", "mock-hang", "mock-usage", "mock-long"]
    .map(model_id => ({ model_id }));
  const created = await alice.json("/api/provider/create", {
    method: "POST",
    data: {
      provider_name: "mock",
      base_url: MOCK,
      endpoint: "/v1",
      api_format: "openai",
      models: providerModels,
    },
  });
  assertEq(created.status, 200, "provider create -> 200");

  const models = (await alice.json("/api/chat/models")).body.data;
  const modelBy = Object.fromEntries(models.map(m => [m.model_id, m]));
  assert(models.length >= 7, "models listed", models.length);
  const FAST = modelBy["mock-fast"].id; // deliberately use the row id (frontend behaviour)

  // ------------------------------------------------- per-user provider setup
  info("providers are per-user");
  const bobProvidersEmpty = (await bob.json("/api/provider/list")).body.data;
  assertEq(bobProvidersEmpty.length, 0, "other user has no providers");
  assertEq((await bob.json("/api/chat/models")).body.data.length, 0, "other user sees no models");

  const bobCreated = await bob.json("/api/provider/create", {
    method: "POST",
    data: { provider_name: "mock", base_url: MOCK, endpoint: "/v1", api_format: "openai", api_key: "sekret", models: [{ model_id: "mock-fast" }] },
  });
  assertEq(bobCreated.status, 200, "other user can register the same base_url independently");
  const bobProviderJson = JSON.stringify((await bob.json("/api/provider/list")).body);
  assert(!bobProviderJson.includes("sekret"), "provider list never returns api keys");
  assert(/"has_key":1/.test(bobProviderJson), "provider list reports key presence");
  const bobModels = (await bob.json("/api/chat/models")).body.data;
  assertEq(bobModels.length, 1, "other user sees only their own models");
  const bobFirst = await send(bob, { message: "Bob hello", model_id: bobModels[0].id });
  const bobFirstStream = await collect(bobFirst.res);
  assert(bobFirstStream.content.includes("Bob hello"), "other user can chat with their own provider");
  assertEq((await alice.json("/api/chat/models")).body.data.length, 7, "first user's models are unaffected");

  // ------------------------------------------------------ provider endpoints
  info("provider probe / model add / update / delete");
  const probe = await alice.json("/api/provider/probe", {
    method: "POST",
    data: { url: `${MOCK}/v1/chat/completions` },
  });
  assert(probe.body.data?.probe_ok === true && probe.body.data.models.includes("mock-fast"), "probe discovers models", probe.body.data);

  const addModel = await bob.json("/api/provider/model/add", {
    method: "POST",
    data: { base_url: MOCK, model_id: "mock-long", display_name: "Long" },
  });
  assertEq(addModel.status, 200, "add model -> 200");
  assert((await bob.json("/api/chat/models")).body.data.some(m => m.model_id === "mock-long"), "added model is listed");

  await bob.json("/api/provider/model/delete", { method: "POST", data: { base_url: MOCK, model_id: "mock-long" } });
  assert(!(await bob.json("/api/chat/models")).body.data.some(m => m.model_id === "mock-long"), "deleted model is gone");

  await bob.json("/api/provider/update", { method: "POST", data: { base_url: MOCK, provider_name: "mock-bob" } });
  const bobProviders = (await bob.json("/api/provider/list")).body.data;
  assertEq(bobProviders[0]?.provider_name, "mock-bob", "provider rename is per-user");

  await bob.json("/api/provider/delete", { method: "POST", data: { base_url: MOCK } });
  assertEq((await bob.json("/api/provider/list")).body.data.length, 0, "provider delete removes only the caller's rows");
  assertEq((await alice.json("/api/provider/list")).body.data.length, 1, "other user's provider survives");

  // ------------------------------------------------------------ SPA fallback
  const spa = await alice.raw("/conv/some-client-route");
  assertEq(spa.status, 200, "SPA fallback serves /conv/*");
  assert((await spa.text()).includes("<title>"), "SPA fallback returns index.html");

  // ------------------------------------------------------- first conversation
  info("first message (new conversation, streaming)");
  const first = await send(alice, { message: "Hello Alpha", model_id: FAST });
  assertEq(first.nodeIdx, "0001", "first node idx is 0001");
  assert(/^[0-9a-f-]{36}$/.test(first.convId), "response exposes X-Conv-Id", first.convId);
  const firstStream = await collect(first.res);
  assert(firstStream.done, "first stream ends with [DONE]");
  assert(firstStream.content.includes("## Alpha") && firstStream.content.includes("## Beta"), "mock answer contains both headings", firstStream.content.slice(0, 120));
  assert(firstStream.content.includes("Hello Alpha"), "answer quotes the user message");

  const firstStatus = await status(alice, first.convId, first.nodeIdx);
  assertEq(firstStatus.status, "complete", "node status is complete");
  assertEq(firstStatus.content, firstStream.content, "streamed content equals persisted content");

  // --------------------------------------------------------------- follow-up
  const second = await send(alice, { conv_id: first.convId, message: "Follow up", node_idx: "0001", model_id: FAST });
  assertEq(second.nodeIdx, "0002", "follow-up gets idx 0002");
  assertEq(second.prefixHex, "0001", "follow-up prefix is 0001");
  await collect(second.res);

  // ----------------------------------------------------------------- branch
  const branch = await send(alice, { conv_id: first.convId, message: "Branch from 0001", node_idx: "0001", model_id: FAST, from_heading: "Alpha" });
  assertEq(branch.nodeIdx, "0003", "branch gets idx 0003");
  assertEq(branch.prefixHex, "0001", "branch is a sibling of 0002");
  await collect(branch.res);
  const branchTree = (await alice.json(`/api/chat/tree?conv_id=${first.convId}`)).body.data;
  const branchNode = branchTree.nodes.find(n => n.idx === branch.nodeIdx);
  assertEq(JSON.parse(branchNode.user_meta || "{}").from_heading, "Alpha", "branch remembers which heading it came from");

  // ------------------------------------------------------- concurrent sends
  info("two concurrent sends must become distinct siblings (idx race)");
  const [c1, c2] = await Promise.all([
    send(alice, { conv_id: first.convId, message: "Concurrent A", node_idx: "0002", model_id: FAST }),
    send(alice, { conv_id: first.convId, message: "Concurrent B", node_idx: "0002", model_id: FAST }),
  ]);
  assert(c1.nodeIdx !== c2.nodeIdx, "concurrent sends got different node ids", [c1.nodeIdx, c2.nodeIdx]);
  assert(
    ["0004", "0005"].includes(c1.nodeIdx) && ["0004", "0005"].includes(c2.nodeIdx),
    "concurrent sends use idx 0004/0005",
    [c1.nodeIdx, c2.nodeIdx]
  );
  const [cc1, cc2] = await Promise.all([collect(c1.res), collect(c2.res)]);
  assert(cc1.content.includes("Concurrent A") && cc2.content.includes("Concurrent B"), "both concurrent answers match their messages");
  assertEq((await status(alice, first.convId, c1.nodeIdx)).status, "complete", "concurrent A complete");
  assertEq((await status(alice, first.convId, c2.nodeIdx)).status, "complete", "concurrent B complete");

  const treeA = (await alice.json(`/api/chat/tree?conv_id=${first.convId}`)).body.data;
  assertEq(treeA.nodes.length, 5, "tree has 5 nodes");
  assertEq(treeA.conversation.title, "Hello Alpha", "conversation title comes from first message");

  // ---------------------------------------------------- many concurrent sends
  info("20 concurrent sends must all get unique ids");
  const BURST = 20;
  const burst = await Promise.all(Array.from({ length: BURST }, (_, i) =>
    send(alice, { conv_id: first.convId, message: `Burst ${i}`, node_idx: "0002", model_id: FAST })
  ));
  const burstIds = burst.map(r => r.nodeIdx);
  assertEq(new Set(burstIds).size, BURST, "all burst sends got unique node ids");
  assert(!burstIds.includes(""), "all burst sends returned a node id");
  const burstStreams = await Promise.all(burst.map(r => collect(r.res)));
  assert(burstStreams.every(s => s.done), "all burst streams completed");
  assert(burstStreams.every((s, i) => s.content.includes(`Burst ${i}`)), "each burst answer matches its message");
  const burstTree = (await alice.json(`/api/chat/tree?conv_id=${first.convId}`)).body.data;
  assertEq(burstTree.nodes.length, 5 + BURST, "tree contains every burst node");
  assertEq(new Set(burstTree.nodes.map(n => n.idx)).size, 5 + BURST, "persisted node ids are unique");

  // ---------------------------------------------------------- context budget
  info("context budget truncates very long paths (ADR-027)");
  const logMark = mockLog.length;
  const long1 = await send(alice, { conv_id: first.convId, message: "Long one", node_idx: "0002", model_id: modelBy["mock-long"].id });
  await collect(long1.res);
  const long2 = await send(alice, { conv_id: first.convId, message: "Long two", node_idx: long1.nodeIdx, model_id: modelBy["mock-long"].id });
  await collect(long2.res);
  const afterLong = await send(alice, { conv_id: first.convId, message: "After long", node_idx: long2.nodeIdx, model_id: FAST });
  const afterLongStream = await collect(afterLong.res);
  assert(afterLongStream.done, "request after two 40KB answers completes");
  await sleep(400); // mock logs on response close
  const promptSizes = [...mockLog.slice(logMark).matchAll(/chars=(\d+)/g)].map(m => Number(m[1]));
  const maxPrompt = Math.max(0, ...promptSizes);
  assert(maxPrompt > 20_000, "long history actually reached the model", promptSizes);
  assert(maxPrompt < 60_000, "prompt stays within the 60k character budget", promptSizes);

  // --------------------------------------------------------- multi-user ACL
  info("multi-user isolation");
  const bobTree = await bob.json(`/api/chat/tree?conv_id=${first.convId}`);
  assertEq(bobTree.status, 404, "other user cannot read tree");
  const bobSend = await bob.raw("/api/chat/send/stream", { method: "POST", data: { conv_id: first.convId, message: "hijack" } });
  assertEq(bobSend.status, 404, "other user cannot send into conversation");
  const bobStatus = await bob.json(`/api/chat/node/status?conv_id=${first.convId}&node_idx=0001`);
  assertEq(bobStatus.status, 404, "other user cannot read node status");
  const bobList = (await bob.json("/api/chat/list")).body.data;
  assert(!bobList.some(c => c.id === first.convId), "conversation not in other user's list");

  // ------------------------------------------------------- full-text search
  info("full-text search");
  const assistantHit = await alice.json(`/api/chat/search?q=${encodeURIComponent("mock-beta")}`);
  assertEq(assistantHit.status, 200, "search -> 200");
  assert((assistantHit.body.data.results || []).length > 0, "search finds assistant content");
  assertEq(assistantHit.body.data.results[0].field, "assistant", "assistant matches are labelled");
  assert(/mock-beta/.test(assistantHit.body.data.results[0].snippet || ""), "snippet contains the match", assistantHit.body.data.results[0].snippet);

  const userHit = await alice.json(`/api/chat/search?q=${encodeURIComponent("Hello Alpha")}`);
  const exact = (userHit.body.data.results || []).find(r => r.conv_id === first.convId && r.node_idx === "0001");
  assert(!!exact, "search finds the user message");
  assertEq(exact.field, "user", "user matches are labelled");
  assertEq(exact.conv_title, "Hello Alpha", "results carry the conversation title");

  const bobHit = await bob.json(`/api/chat/search?q=${encodeURIComponent("Hello Alpha")}`);
  assert(!(bobHit.body.data.results || []).some(r => r.conv_id === first.convId), "search is scoped to the owner");

  const missing = await alice.json(`/api/chat/search?q=${encodeURIComponent("needle-not-present-xyz")}`);
  assertEq((missing.body.data.results || []).length, 0, "search returns nothing for a missing term");

  const wildcard = await alice.json(`/api/chat/search?q=${encodeURIComponent("%")}`);
  assertEq((wildcard.body.data.results || []).length, 0, "LIKE wildcards are escaped");

  const empty = await alice.json("/api/chat/search?q=");
  assertEq((empty.body.data.results || []).length, 0, "empty query returns no results");

  // -------------------------------------------------------------- reconnect
  info("reconnect to an in-flight node (SSE subscription)");
  const slow = await send(alice, { conv_id: first.convId, message: "Slow reconnect", node_idx: "0002", model_id: modelBy["mock-slow"].id });
  let seen = 0;
  // Read a couple of chunks, then drop the connection like a closing tab.
  const it = sseEvents(slow.res);
  for await (const ev of it) {
    if (typeof ev.content === "string") seen += 1;
    if (seen >= 2) break;
  }
  assert(seen >= 2, "received some chunks before disconnecting");

  await sleep(300);
  const subRes = await alice.raw(`/api/chat/node/stream?conv_id=${first.convId}&node_idx=${slow.nodeIdx}`);
  assertEq(subRes.status, 200, "reconnect subscription -> 200");
  const sub = await collect(subRes);
  const slowStatus = await status(alice, first.convId, slow.nodeIdx);
  assertEq(slowStatus.status, "complete", "stream finished while disconnected");
  assert(sub.content.length > 0, "reconnect replayed content", sub.content.length);
  assertEq(sub.content, slowStatus.content, "replay + live chunks equals persisted content (no gaps/dupes)");

  const replayRes = await alice.raw(`/api/chat/node/stream?conv_id=${first.convId}&node_idx=${slow.nodeIdx}`);
  const replay = await collect(replayRes);
  assertEq(replay.content, slowStatus.content, "replaying a completed node returns full content");
  assert(replay.done, "completed replay ends with [DONE]");

  // ----------------------------------------------------------------- abort
  info("abort an in-flight generation");
  const hang = await send(alice, { conv_id: first.convId, message: "Hang please", node_idx: "0002", model_id: modelBy["mock-hang"].id });
  // Wait for the first chunk so we know the stream is live.
  const hangIt = sseEvents(hang.res);
  let firstChunk = null;
  for await (const ev of hangIt) {
    if (typeof ev.content === "string") { firstChunk = ev.content; break; }
  }
  assert(!!firstChunk, "hang model delivered one chunk");
  const aborted = await alice.json("/api/chat/node/abort", {
    method: "POST",
    data: { conv_id: first.convId, node_idx: hang.nodeIdx },
  });
  assert(aborted.body.data?.aborted === true, "abort endpoint reports aborted");

  await sleep(500);
  const hangStatus = await status(alice, first.convId, hang.nodeIdx);
  assertEq(hangStatus.status, "interrupted", "aborted node is interrupted");
  assert(hangStatus.content.length > 0, "aborted node keeps partial content", hangStatus.content.length);

  const hangReplay = await collect(await alice.raw(`/api/chat/node/stream?conv_id=${first.convId}&node_idx=${hang.nodeIdx}`));
  assert(hangReplay.interrupted === true, "subscribing to interrupted node signals interrupted");
  assertEq(hangReplay.content, hangStatus.content, "interrupted replay returns partial content");

  // ----------------------------------------------------------------- retry
  info("retry an interrupted node");
  const retryRes = await alice.raw("/api/chat/node/retry", {
    method: "POST",
    data: { conv_id: first.convId, node_idx: hang.nodeIdx, model_id: FAST },
  });
  assertEq(retryRes.status, 200, "retry -> 200");
  const retried = await collect(retryRes);
  assert(retried.content.includes("Hang please"), "retry reuses the original user message");
  const retriedStatus = await status(alice, first.convId, hang.nodeIdx);
  assertEq(retriedStatus.status, "complete", "retry completes");
  assertEq(retriedStatus.content, retried.content, "retry overwrote the partial answer");

  // --------------------------------------------------------------- failures
  info("provider failures");
  const midfail = await send(alice, { conv_id: first.convId, message: "Break", node_idx: "0002", model_id: modelBy["mock-midfail"].id });
  const mid = await collect(midfail.res);
  assert(!!mid.error, "mid-stream failure surfaces an error event", mid.error);
  const midStatus = await status(alice, first.convId, midfail.nodeIdx);
  assertEq(midStatus.status, "error", "mid-stream failure persists status error");
  assert(midStatus.content.length > 0, "mid-stream failure keeps partial content", midStatus.content.length);

  const err = await send(alice, { conv_id: first.convId, message: "Error", node_idx: "0002", model_id: modelBy["mock-error"].id });
  const errStream = await collect(err.res);
  assert(!!errStream.error, "HTTP 500 from provider surfaces an error", errStream.error);
  assertEq((await status(alice, first.convId, err.nodeIdx)).status, "error", "provider error persists status error");

  // ---------------------------------------------------------------- usage
  const usageSend = await send(alice, { conv_id: first.convId, message: "Usage please", node_idx: "0002", model_id: modelBy["mock-usage"].id });
  await collect(usageSend.res);
  const usageStatus = await status(alice, first.convId, usageSend.nodeIdx);
  assert((usageStatus.usage?.total_tokens || 0) > 0, "token usage is persisted", usageStatus.usage);
  assert(Array.isArray(usageStatus.headings) && usageStatus.headings.length === 2, "headings are stored in node meta", usageStatus.headings);

  // --------------------------------------------------------------- export
  info("markdown / json export");
  const mdRes = await alice.raw(`/api/chat/export?conv_id=${first.convId}&node_idx=0002`);
  assertEq(mdRes.status, 200, "markdown export -> 200");
  const md = await mdRes.text();
  assert(md.includes("# Hello Alpha") && md.includes("## You") && md.includes("Follow up"), "markdown export contains the focus path", md.slice(0, 120));
  assert(!md.includes("Branch from 0001"), "markdown export excludes other branches");

  const jsonRes = await alice.raw(`/api/chat/export?conv_id=${first.convId}&format=json`);
  const jsonExport = await jsonRes.json();
  assertEq(jsonExport.conversation?.id, first.convId, "json export includes the conversation");
  assert(jsonExport.nodes.length >= 2, "json export includes all nodes", jsonExport.nodes?.length);

  // ---------------------------------------------------------- node deletion
  info("node deletion removes the subtree");
  const chain1 = await send(alice, { message: "Chain 1", model_id: FAST });
  // fresh conversation so the subtree assertions are simple
  const chainConv = chain1.convId;
  await collect(chain1.res);
  const chain2 = await send(alice, { conv_id: chainConv, message: "Chain 2", node_idx: "0001", model_id: FAST });
  await collect(chain2.res);
  const chain3 = await send(alice, { conv_id: chainConv, message: "Chain 3", node_idx: chain2.nodeIdx, model_id: FAST });
  await collect(chain3.res);
  let chainTree = (await alice.json(`/api/chat/tree?conv_id=${chainConv}`)).body.data;
  assertEq(chainTree.nodes.length, 3, "chain has 3 nodes");
  await alice.json("/api/chat/node/delete", { method: "POST", data: { conv_id: chainConv, node_idx: chain2.nodeIdx } });
  chainTree = (await alice.json(`/api/chat/tree?conv_id=${chainConv}`)).body.data;
  assertEq(chainTree.nodes.length, 1, "deleting middle node removes it and its child");

  // -------------------------------------------------------------- rename
  const renamed = await alice.json("/api/chat/conversation/rename", {
    method: "POST",
    data: { conv_id: chainConv, title: "Renamed chain" },
  });
  assertEq(renamed.body.data?.title, "Renamed chain", "rename returns the new title");
  const list = (await alice.json("/api/chat/list")).body.data;
  assert(list.some(c => c.id === chainConv && c.title === "Renamed chain"), "list reflects the new title");

  // -------------------------------------------------------------- delete
  info("conversation deletion");
  const del = await alice.json("/api/chat/conversation/delete", { method: "POST", data: { conv_id: chainConv } });
  assertEq(del.status, 200, "delete conversation -> 200");
  assertEq((await alice.json(`/api/chat/tree?conv_id=${chainConv}`)).status, 404, "deleted conversation is gone");
  const listAfter = (await alice.json("/api/chat/list")).body.data;
  assert(!listAfter.some(c => c.id === chainConv), "deleted conversation not in list");

  // -------------------------------------------------- invalid parent node
  const badParent = await alice.json("/api/chat/send", {
    method: "POST",
    data: { conv_id: first.convId, message: "bad parent", node_idx: "dead", model_id: FAST },
  });
  assertEq(badParent.status, 400, "send with unknown parent -> 400");

  // ------------------------------------------------------------- logout
  const oldCookie = alice.cookie;
  await alice.raw("/api/auth/logout", { method: "POST", data: {} });
  const afterLogout = await alice.json("/api/chat/list");
  assertEq(afterLogout.status, 401, "logout invalidates the session");
  const revoked = await fetch(`${BASE}/api/chat/list`, { headers: { Cookie: oldCookie } });
  assertEq(revoked.status, 401, "logout revokes the server-side session token");

  console.log(`\n${failures === 0 ? "\x1b[32mALL PASS\x1b[0m" : "\x1b[31mFAILED\x1b[0m"}: ${passes} passed, ${failures} failed\n`);
  return failures === 0 ? 0 : 1;
}

main()
  .then((code) => {
    if (!KEEP) shutdown();
    setTimeout(() => process.exit(code), KEEP ? 0 : 500);
  })
  .catch((err) => {
    console.error("\x1b[31mfatal:\x1b[0m", err);
    if (!KEEP) shutdown();
    setTimeout(() => process.exit(1), 500);
  });
