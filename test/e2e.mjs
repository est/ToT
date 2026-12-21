#!/usr/bin/env node
/**
 * Browser end-to-end test with Playwright + system Edge.
 *
 * Runs against a fresh isolated state dir and the mock LLM, using the dev-login
 * bypass (ALLOW_DEV_LOGIN=1). Covers: streaming render, markdown branch click,
 * URL/focus updates, reload/reconnect, stop, retry, rename, delete.
 *
 *   node test/e2e.mjs
 *
 * Requires the globally installed playwright and Microsoft Edge.
 */
import { execSync, spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve, join } from "node:path";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MOCK_PORT = Number(process.env.E2E_MOCK_PORT || 8831);
const WORKER_PORT = Number(process.env.E2E_WORKER_PORT || 8802);
const BASE = `http://127.0.0.1:${WORKER_PORT}`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const PERSIST = ".tmp/e2e";

const children = [];
let passes = 0;
let failures = 0;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function info(m) { console.log(`\x1b[36m• ${m}\x1b[0m`); }
function pass(m) { passes++; console.log(`\x1b[32m✔ ${m}\x1b[0m`); }
function fail(m, detail) {
  failures++;
  console.log(`\x1b[31m✘ ${m}\x1b[0m`);
  if (detail !== undefined) console.log("   ", String(detail).slice(0, 500));
}
function assert(cond, m, detail) { if (cond) pass(m); else fail(m, detail); return !!cond; }

async function waitForHttp(url, timeout = 90_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try { const r = await fetch(url); if (r.status < 500) return; } catch {}
    await sleep(250);
  }
  throw new Error(`timeout waiting for ${url}`);
}

function killPort(port) {
  try {
    const out = execSync(`lsof -tiTCP:${port} -sTCP:LISTEN || true`, { encoding: "utf8" });
    for (const pid of out.split(/\s+/).filter(Boolean)) {
      try { process.kill(Number(pid), "SIGKILL"); } catch {}
    }
  } catch {}
}

async function main() {
  info("preparing isolated state");
  rmSync(resolve(ROOT, PERSIST), { recursive: true, force: true });
  const migrate = spawnSync("npx", ["wrangler", "d1", "migrations", "apply", "tot-db", "--local", "--persist-to", PERSIST], {
    cwd: ROOT, encoding: "utf8",
  });
  if (migrate.status !== 0) { console.error(migrate.stdout, migrate.stderr); throw new Error("migrations failed"); }

  killPort(MOCK_PORT);
  killPort(WORKER_PORT);

  info("starting mock LLM and wrangler dev");
  children.push(spawn(process.execPath, ["mock/llm-server.mjs", "--port", String(MOCK_PORT), "--chunk-delay", "150"], {
    cwd: ROOT, stdio: "ignore", detached: true,
  }));
  await waitForHttp(`${MOCK}/v1/models`);
  children.push(spawn("npx", ["wrangler", "dev", "--port", String(WORKER_PORT), "--persist-to", PERSIST, "--var", "ALLOW_DEV_LOGIN:1"], {
    cwd: ROOT, stdio: "ignore", detached: true,
  }));
  await waitForHttp(`${BASE}/api/health`);

  // ---------------------------------------------------------------- session
  const login = await fetch(`${BASE}/api/auth/dev-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data: { email: "e2e@test.local" } }),
  });
  const cookie = (login.headers.getSetCookie()[0] || "").split(";")[0].split("=")[1];
  assert(!!cookie, "dev login returned a session cookie");

  const api = async (path, data) => {
    const res = await fetch(`${BASE}${path}`, {
      method: data ? "POST" : "GET",
      headers: { "Content-Type": "application/json", Cookie: `session=${cookie}` },
      body: data ? JSON.stringify({ data }) : undefined,
    });
    return await res.json();
  };

  const created = await api("/api/provider/create", {
    provider_name: "mock",
    base_url: MOCK,
    endpoint: "/v1",
    api_format: "openai",
    models: [{ model_id: "mock-fast" }, { model_id: "mock-slow" }, { model_id: "mock-hang" }],
  });
  assert(created.em === "", "mock provider registered", created.em);

  const models = (await api("/api/chat/models")).data;
  const fast = models.find(m => m.model_id === "mock-fast");
  const slow = models.find(m => m.model_id === "mock-slow");
  assert(!!fast && !!slow, "models available to the frontend");

  // ---------------------------------------------------------------- browser
  const globalRoot = execSync("npm root -g").toString().trim();
  const require = createRequire(import.meta.url);
  const { chromium } = require(join(globalRoot, "playwright"));
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{
    name: "session", value: cookie, domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax",
  }]);

  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on("pageerror", (err) => consoleErrors.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const text = msg.text();
      if (!/favicon|Failed to load resource/.test(text)) consoleErrors.push(text);
    }
  });

  const dialogAnswers = [];
  page.on("dialog", async (dialog) => {
    const answer = dialogAnswers.shift();
    try {
      if (dialog.type() === "prompt") await dialog.accept(answer ?? "");
      else await dialog.accept();
    } catch {}
  });

  page.setDefaultTimeout(20_000);

  await page.goto(`${BASE}/`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#conv-list");
  await page.waitForFunction(() => {
    const trigger = document.querySelector("#model-trigger");
    return trigger && !trigger.classList.contains("is-empty")
      && document.querySelector("#model-trigger .model-name").textContent.trim() !== "选择模型";
  });
  assert(await page.locator(".tree-empty").count() === 1, "sidebar starts empty");

  // ------------------------------------------------------------- send/stream
  info("send first message through the UI");
  await page.fill("#input", "Hello browser");
  await page.press("#input", "Enter");

  await page.waitForSelector(".msg-assistant h2.branch-heading", { timeout: 20_000 });
  await page.waitForFunction(() => !document.querySelector(".streaming-indicator"));
  const firstBody = await page.locator(".msg-assistant .msg-body").first().innerText();
  assert(/Alpha/.test(firstBody) && /Beta/.test(firstBody), "streamed markdown rendered with both headings", firstBody.slice(0, 100));
  assert(await page.locator("h2.branch-heading").count() === 2, "headings are branch entry points");
  await page.waitForFunction(() => /\/conv\/[0-9a-f-]+\/0001$/.test(location.pathname));
  pass("URL updated to the new conversation/node");

  await page.waitForFunction(() => document.querySelector(".tree-item.active .tree-item-label")?.textContent === "Hello browser");
  pass("sidebar shows the conversation title");
  await page.waitForFunction(() => document.querySelectorAll("#outline-wide .o-row[data-idx]").length === 1);
  pass("outline shows one node");

  // ----------------------------------------------------------------- branch
  info("branch by clicking a markdown heading");
  dialogAnswers.push("Tell me more about Alpha");
  await page.locator("h2.branch-heading").first().click();
  await page.waitForFunction(() => document.querySelectorAll(".msg-assistant").length === 2);
  await page.waitForFunction(() => /\/conv\/[0-9a-f-]+\/0002$/.test(location.pathname));
  await page.waitForFunction(() => !document.querySelector(".streaming-indicator"));
  const secondBody = await page.locator(".msg-assistant .msg-body").nth(1).innerText();
  assert(/Tell me more about Alpha/.test(secondBody), "branch answer reflects the follow-up question", secondBody.slice(0, 100));
  await page.waitForFunction(() => document.querySelectorAll("#outline-wide .o-row[data-idx]").length === 2);
  pass("outline shows the branch");
  const userBubbles = await page.locator(".msg-user").count();
  assert(userBubbles === 2, "focus path contains the original message and the branch question", userBubbles);

  // ------------------------------------------------------- second branch + nav
  info("second branch, sibling chips and keyboard navigation");
  dialogAnswers.push("Second angle");
  await page.locator('.msg-body[data-node-idx="0001"] h2.branch-heading').first().click();
  await page.waitForFunction(() => /\/conv\/[0-9a-f-]+\/0003$/.test(location.pathname));
  await page.waitForFunction(() => !document.querySelector(".streaming-indicator"));
  await page.waitForFunction(() => document.querySelectorAll("#msg-ai-0001 .branch-chip:not(.ghost)").length === 2);
  pass("parent message lists both child branches");

  const siblingChip = page.locator("#msg-ai-0003 .branch-chip").first();
  assert(/Tell me more about Alpha/.test(await siblingChip.innerText()), "focused branch lists its sibling", await siblingChip.innerText());
  await siblingChip.click();
  await page.waitForFunction(() => /\/0002$/.test(location.pathname));
  pass("clicking a sibling chip switches focus");

  await page.keyboard.press("Alt+ArrowDown");
  await page.waitForFunction(() => /\/0003$/.test(location.pathname));
  pass("Alt+ArrowDown moves to the next sibling");
  await page.keyboard.press("Alt+ArrowLeft");
  await page.waitForFunction(() => /\/0001$/.test(location.pathname));
  pass("Alt+ArrowLeft moves to the parent");
  await page.keyboard.press("Alt+ArrowRight");
  await page.waitForFunction(() => /\/0003$/.test(location.pathname));
  pass("Alt+ArrowRight moves to the latest child");

  await page.evaluate(() => window.focusNode("0002"));
  await page.waitForFunction(() => /\/0002$/.test(location.pathname));

  // ---------------------------------------------------------------- reload
  info("reload and restore focus path");
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".msg-assistant");
  await page.waitForFunction(() => document.querySelectorAll(".msg-assistant").length === 2);
  assert(await page.locator(".msg-user").count() === 2, "reload restores the full focus path");
  assert(await page.locator("h2.branch-heading").count() === 4, "reload keeps branch headings clickable");
  const reloadedUrl = new URL(page.url()).pathname;
  assert(/\/0002$/.test(reloadedUrl), "reload keeps focus on the branch", reloadedUrl);

  await page.locator("#msg-ai-0002 .msg-copy-btn").click();
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  assert(clipboard.includes("Tell me more about Alpha"), "copy button copies the raw markdown", clipboard.slice(0, 80));

  // ---------------------------------------------------------------- outline
  info("outline navigation");
  assert(await page.locator("#outline-wide .o-row[data-idx]").count() === 3, "outline lists all nodes");
  await page.locator('#outline-wide .o-row[data-idx="0001"]').click();
  await page.waitForFunction(() => /\/0001$/.test(location.pathname));
  pass("clicking an outline row focuses that node");

  await page.locator('#outline-wide .o-row[data-idx="0001"]').focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => /\/0002$/.test(location.pathname));
  pass("outline keyboard navigation focuses a child node");

  // ---------------------------------------------------------------- search
  info("full-text search");
  await page.fill("#conv-search", "Second angle");
  await page.waitForSelector(".search-result");
  assert((await page.locator(".search-result").first().innerText()).includes("Second angle"),
    "search result snippet contains the match");
  await page.locator(".search-result").first().click();
  await page.waitForFunction(() => /\/0003$/.test(location.pathname));
  pass("search result jumps to the matching node");
  await page.fill("#conv-search", "");
  await page.waitForFunction(() => document.querySelectorAll(".search-result").length === 0);
  await page.evaluate(() => window.focusNode("0002"));
  await page.waitForFunction(() => /\/0002$/.test(location.pathname));

  // ---------------------------------------------------------------- export
  info("export the focus path as markdown");
  const downloadPromise = page.waitForEvent("download");
  await page.click("#btn-overflow");
  await page.locator(".popover .menu-item", { hasText: "导出 Markdown" }).click();
  const download = await downloadPromise;
  const exportPath = resolve(ROOT, ".tmp/e2e-export.md");
  await download.saveAs(exportPath);
  const exported = readFileSync(exportPath, "utf8");
  assert(exported.includes("Hello browser") && exported.includes("## You") && exported.includes("Tell me more about Alpha"),
    "exported markdown contains the focus path", exported.slice(0, 160));
  await page.screenshot({ path: resolve(ROOT, ".tmp/e2e-branches.png") });

  // ---------------------------------------------------------------- theme
  info("dark mode from the overflow menu");
  await page.click("#btn-overflow");
  await page.locator(".popover .menu-item", { hasText: "深色" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  pass("theme switches to dark");
  await page.click("#btn-overflow");
  await page.locator(".popover .menu-item", { hasText: "浅色" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  pass("theme switches back to light");

  // ------------------------------------------------------- delete a node
  info("delete a branch node from the UI");
  await page.locator("#msg-ai-0002 .branch-chip").first().click();
  await page.waitForFunction(() => /\/0003$/.test(location.pathname));
  await page.hover("#msg-0003");
  await page.click("#msg-0003 .msg-del");
  await page.waitForFunction(() => document.querySelectorAll("#outline-wide .o-row[data-idx]").length === 2);
  await page.waitForFunction(() => /\/0002$/.test(location.pathname));
  pass("deleting a branch node prunes its subtree");

  // ------------------------------------------------------------------ stop
  info("stop a slow generation, then retry");
  await page.click("#model-trigger");
  await page.click(`.popover .menu-item[data-model-id="${slow.id}"]`);
  await page.waitForFunction(() => document.querySelector("#model-trigger .model-name").textContent.includes("mock-slow"));
  await page.fill("#input", "Slow one");
  await page.press("#input", "Enter");
  await page.waitForSelector(".streaming-indicator");
  await sleep(500);
  assert(await page.locator("#btn-stop").isVisible(), "stop button is visible while streaming");
  await page.click("#btn-stop");
  await page.waitForSelector(".msg-status.interrupted", { timeout: 15_000 });
  pass("aborted node is marked interrupted");
  const interruptedNote = await page.locator(".msg-note").last().innerText();
  assert(/已保留/.test(interruptedNote), "interrupted node explains that content was kept", interruptedNote);

  await page.locator(".msg-note .msg-retry-btn").last().click();
  await page.waitForSelector(".streaming-indicator", { timeout: 10_000 });
  await page.waitForFunction(() => !document.querySelector(".streaming-indicator"), { timeout: 30_000 });
  const retriedBody = await page.locator(".msg-assistant .msg-body").last().innerText();
  assert(/Slow one/.test(retriedBody), "retry regenerated the answer", retriedBody.slice(0, 100));

  // ---------------------------------------------------------------- rename
  info("rename and delete from the sidebar");
  await page.locator(".tree-item.active").hover();
  dialogAnswers.push("Renamed in browser");
  await page.click(".tree-item.active .conv-actions button[title='重命名']");
  await page.waitForFunction(() => document.querySelector(".tree-item.active .tree-item-label")?.textContent === "Renamed in browser");
  pass("rename updates the sidebar");

  await page.fill("#conv-search", "Renamed");
  assert(await page.locator(".tree-item").count() === 1, "search filters conversations");
  await page.fill("#conv-search", "no-such-conversation");
  await page.waitForFunction(() => /没有匹配/.test(document.querySelector(".tree-empty")?.textContent || ""));
  pass("search shows an empty state");
  await page.fill("#conv-search", "");
  await page.waitForFunction(() => document.querySelectorAll(".tree-item").length === 1);
  pass("clearing search restores the list");

  // ---------------------------------------------------------------- delete
  await page.locator(".tree-item.active").hover();
  await page.click(".tree-item.active .conv-actions button[title='删除']");
  await page.waitForFunction(() => document.querySelectorAll(".tree-item").length === 0);
  pass("delete removes the conversation from the sidebar");
  await page.waitForFunction(() => location.pathname === "/");
  pass("delete navigates back home");

  // --------------------------------------------------------------- settings
  info("settings page");
  await page.goto(`${BASE}/settings`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#provider-content .provider-card");
  assert(await page.locator(".nav-item.active").innerText() === "供应商与模型", "settings opens on providers");
  await page.click('.nav-item[data-section="account"]');
  await page.waitForFunction(() => document.querySelector("#account-email").textContent.includes("e2e@test.local"));
  pass("account section shows the signed-in user");

  assert(consoleErrors.length === 0, "no uncaught page errors", consoleErrors.join("\n"));

  await page.screenshot({ path: resolve(ROOT, ".tmp/e2e-final.png") });
  await browser.close();

  console.log(`\n${failures === 0 ? "\x1b[32mALL PASS\x1b[0m" : "\x1b[31mFAILED\x1b[0m"}: ${passes} passed, ${failures} failed\n`);
  return failures === 0 ? 0 : 1;
}

function shutdown() {
  for (const child of children) {
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    try { child.kill("SIGTERM"); } catch {}
  }
  killPort(MOCK_PORT);
  killPort(WORKER_PORT);
}

main()
  .then((code) => {
    shutdown();
    setTimeout(() => process.exit(code), 500);
  })
  .catch((err) => {
    console.error("\x1b[31mfatal:\x1b[0m", err);
    shutdown();
    setTimeout(() => process.exit(1), 500);
  });
