const API = "/api/chat";
const THEME_KEY = "tot-theme";

const state = {
  conversations: [],
  activeConvId: null,
  activeNodeIdx: null,
  conversation: null,
  treeNodes: [],
  user: null,
  models: [],
  selectedModelId: localStorage.getItem("selectedModel") || "",
  convFilter: "",
  searchResults: [],
  searchLimited: false,
  searching: false,
  searchSeq: 0,
  searchTimer: null,
  sending: false,
  currentStreamNodeIdx: null,
  expandedPath: false,
  collapsed: new Set(),
  sidebarPane: "conversations",
};

let INDEX = { byId: new Map(), children: new Map() };
const streamingConnections = new Set();
let popoverEl = null;

/* ------------------------------------------------------------------ utils */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function icon(name, cls = "") {
  return `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

function esc(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

function parseMeta(raw) {
  try { return JSON.parse(raw || "{}"); } catch { return {}; }
}

function statusOf(node) {
  return parseMeta(node.meta).status || "complete";
}

function nodeLabel(node, max = 64) {
  const text = (node.title || node.user_content || node.idx || "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function relativeTime(seconds) {
  if (!seconds) return "";
  const diff = Date.now() / 1000 - seconds;
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 7 * 86400) return `${Math.floor(diff / 86400)}d`;
  return new Date(seconds * 1000).toLocaleDateString();
}

function formatTime(seconds) {
  if (!seconds) return "";
  const d = new Date(seconds * 1000);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "numeric", day: "numeric" });
}

function modelName(idOrModelId) {
  if (!idOrModelId) return "";
  const m = state.models.find((x) => x.id === idOrModelId)
    || state.models.find((x) => x.model_id === idOrModelId);
  return m ? (m.display_name || m.model_id) : idOrModelId;
}

/* -------------------------------------------------------------------- api */

async function apiGet(path) {
  const res = await fetch(`${API}${path}`);
  const json = await res.json().catch(() => ({}));
  if (json.em === "unauthorized") {
    location.href = "/login";
    throw new Error("unauthorized");
  }
  if (json.em) throw new Error(json.em);
  return json.data;
}

async function apiPost(path, data) {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data }),
  });
  const json = await res.json().catch(() => ({}));
  if (json.em === "unauthorized") {
    location.href = "/login";
    throw new Error("unauthorized");
  }
  if (json.em) throw new Error(json.em);
  return json.data;
}

/* ------------------------------------------------------------------ theme */

function systemTheme() {
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function themeMode() {
  return localStorage.getItem(THEME_KEY) || "system";
}

function applyTheme(mode, persist = true) {
  if (persist) {
    if (mode === "system") localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, mode);
  }
  document.documentElement.dataset.theme = mode === "system" ? systemTheme() : mode;
}

matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (themeMode() === "system") applyTheme("system", false);
});

/* ------------------------------------------------------------------ toast */

function toast(message, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`.trim();
  el.textContent = message;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

/* --------------------------------------------------------------- popovers */

function closePopover() {
  if (popoverEl) {
    popoverEl.remove();
    popoverEl = null;
  }
}

function openMenu(anchor, items, opts = {}) {
  closePopover();

  const pop = document.createElement("div");
  pop.className = "popover";
  pop.setAttribute("role", "menu");

  let html = "";
  if (opts.search) {
    html += `<div class="menu-search"><input type="search" placeholder="搜索…" aria-label="搜索"></div>`;
  }

  items.forEach((item, i) => {
    if (item.sep) { html += `<div class="menu-sep"></div>`; return; }
    if (item.heading) { html += `<div class="menu-label">${esc(item.label)}</div>`; return; }
    const attrs = item.attrs
      ? Object.entries(item.attrs).map(([k, v]) => `${k}="${esc(v)}"`).join(" ")
      : "";
    const classes = ["menu-item", item.danger ? "danger" : ""].join(" ").trim();
    html += `<button class="${classes}" role="menuitem" data-i="${i}" ${attrs} ${item.disabled ? "disabled" : ""} aria-checked="${item.checked ? "true" : "false"}">
      ${item.icon ? icon(item.icon, "icon-sm") : ""}
      <span>${esc(item.label)}</span>
      ${item.hint ? `<span class="menu-hint">${esc(item.hint)}</span>` : ""}
      ${item.checked !== undefined ? `<svg class="icon icon-sm check" aria-hidden="true"><use href="#i-check"></use></svg>` : ""}
    </button>`;
  });

  pop.innerHTML = html;
  document.body.appendChild(pop);
  pop._anchor = anchor;

  const rect = anchor.getBoundingClientRect();
  pop.style.width = `${opts.width || Math.max(200, rect.width)}px`;
  const pw = pop.offsetWidth;
  const ph = pop.offsetHeight;
  let left = opts.align === "right" ? rect.right - pw : rect.left;
  left = Math.min(Math.max(8, left), innerWidth - pw - 8);
  let top = rect.bottom + 6;
  if (top + ph > innerHeight - 8) top = Math.max(8, rect.top - ph - 6);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;

  pop.addEventListener("click", (e) => {
    const btn = e.target.closest(".menu-item[data-i]");
    if (!btn || btn.disabled) return;
    const item = items[Number(btn.dataset.i)];
    if (!item) return;
    closePopover();
    anchor.focus?.({ preventScroll: true });
    if (item.href) location.href = item.href;
    else item.onClick?.(item);
  });

  if (opts.search) {
    const input = $("input", pop);
    input.addEventListener("input", () => {
      const q = input.value.trim().toLowerCase();
      $$(".menu-item", pop).forEach((btn) => {
        btn.hidden = q && !btn.textContent.toLowerCase().includes(q);
      });
    });
    setTimeout(() => input.focus(), 0);
  }

  pop.addEventListener("keydown", (e) => {
    const focusable = $$(".menu-item:not(:disabled)", pop);
    const pos = focusable.indexOf(document.activeElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusable[Math.min(pos + 1, focusable.length - 1)]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusable[Math.max(pos - 1, 0)]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      focusable[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      focusable[focusable.length - 1]?.focus();
    }
  });
  setTimeout(() => { if (!opts.search) $(".menu-item:not(:disabled)", pop)?.focus({ preventScroll: true }); }, 0);

  popoverEl = pop;
  return pop;
}

document.addEventListener("pointerdown", (e) => {
  if (!popoverEl) return;
  if (popoverEl.contains(e.target)) return;
  if (popoverEl._anchor?.contains(e.target)) return;
  closePopover();
}, true);

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && popoverEl) closePopover();
});

window.addEventListener("resize", closePopover);

/* ---------------------------------------------------------------- session */

async function checkSession() {
  try {
    const res = await fetch("/api/auth/me");
    const json = await res.json();
    if (json.em === "unauthorized") { location.href = "/login"; return false; }
    state.user = json.data;
    renderUser();
    return true;
  } catch {
    location.href = "/login";
    return false;
  }
}

function renderUser() {
  const email = state.user?.email || "";
  $("#user-email").textContent = email || "未登录";
  $("#user-email").title = email;
  $("#user-avatar").textContent = (email[0] || "?").toUpperCase();
}

async function logout() {
  try {
    await fetch("/api/auth/logout", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: {} }),
    });
  } catch {}
  location.href = "/login";
}

/* ----------------------------------------------------------------- models */

async function loadModels() {
  try {
    state.models = (await apiGet("/models")) || [];
  } catch {
    state.models = [];
  }
  // Old localStorage values stored model_id instead of the row id.
  if (state.selectedModelId && !state.models.some((m) => m.id === state.selectedModelId)) {
    const byModelId = state.models.find((m) => m.model_id === state.selectedModelId);
    state.selectedModelId = byModelId ? byModelId.id : "";
  }
  if (!state.selectedModelId && state.models.length) {
    const fallback = state.models.find((m) => m.is_default) || state.models[0];
    state.selectedModelId = fallback.id;
  }
  localStorage.setItem("selectedModel", state.selectedModelId);
  renderModelTrigger();
}

function renderModelTrigger() {
  const trigger = $("#model-trigger");
  const model = state.models.find((m) => m.id === state.selectedModelId);
  $(".model-name", trigger).textContent = model
    ? (model.display_name || model.model_id)
    : (state.models.length ? "选择模型" : "配置模型");
  trigger.classList.toggle("is-empty", !state.models.length);
  trigger.title = model
    ? `${model.model_id}${model.provider_name ? " · " + model.provider_name : ""}`
    : "配置 AI 供应商";
}

function selectModel(id) {
  state.selectedModelId = id;
  localStorage.setItem("selectedModel", id);
  renderModelTrigger();
}

function openModelMenu() {
  const trigger = $("#model-trigger");
  if (!state.models.length) {
    openMenu(trigger, [
      { heading: true, label: "还没有模型" },
      { label: "添加供应商和模型", icon: "settings", href: "/settings" },
    ], { align: "left", width: 240 });
    return;
  }
  const items = state.models.map((m) => ({
    label: m.display_name || m.model_id,
    hint: m.provider_name || m.model_id,
    checked: m.id === state.selectedModelId,
    attrs: { "data-model-id": m.id },
    onClick: () => selectModel(m.id),
  }));
  items.push({ sep: true }, { label: "管理供应商", icon: "settings", href: "/settings" });
  openMenu(trigger, items, { align: "left", width: 280, search: state.models.length > 8 });
}

/* ---------------------------------------------------------------- routing */

function parseRoute() {
  const path = location.pathname;
  const convMatch = path.match(/^\/conv\/([^/]+)(?:\/([^/]+))?$/);
  if (convMatch) return { convId: convMatch[1], nodeIdx: convMatch[2] || null };
  return { convId: null, nodeIdx: null };
}

function updateUrl(push = false) {
  const path = state.activeConvId
    ? `/conv/${state.activeConvId}${state.activeNodeIdx ? "/" + state.activeNodeIdx : ""}`
    : "/";
  if (push) history.pushState(null, "", path);
  else history.replaceState(null, "", path);
}

function navigateTo(path) {
  history.pushState(null, "", path);
  loadRoute();
}

async function loadRoute() {
  const route = parseRoute();
  if (!route.convId) {
    clearActive();
    renderAll();
    return;
  }
  if (route.convId === state.activeConvId) {
    if (route.nodeIdx) focusNode(route.nodeIdx, true, false);
    return;
  }
  await openConv(route.convId, route.nodeIdx, false);
}

window.addEventListener("popstate", () => loadRoute());

function clearActive() {
  state.activeConvId = null;
  state.activeNodeIdx = null;
  state.conversation = null;
  state.treeNodes = [];
  state.expandedPath = false;
  state.currentStreamNodeIdx = null;
  localStorage.removeItem("activeConv");
  refreshIndex();
}

/* ----------------------------------------------------------- data loading */

async function loadConversations() {
  state.conversations = (await apiGet("/list")) || [];
}

async function loadTree(convId) {
  const data = await apiGet(`/tree?conv_id=${encodeURIComponent(convId)}`);
  if (!data) throw new Error("conversation not found");
  state.conversation = data.conversation;
  state.treeNodes = data.nodes || [];
  refreshIndex();
  return data;
}

function refreshIndex() {
  const byId = new Map();
  const children = new Map();
  for (const node of state.treeNodes) {
    byId.set(node.idx.toLowerCase(), node);
  }
  for (const node of state.treeNodes) {
    const parent = (node.prefix_idx || "").slice(-4).toLowerCase();
    if (!parent) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(node);
  }
  INDEX = { byId, children };
}

function kids(idx) { return INDEX.children.get(idx) || []; }

function parentOf(node) {
  return (node.prefix_idx || "").slice(-4).toLowerCase() || null;
}

function siblingsOf(idx) {
  const node = INDEX.byId.get(idx);
  if (!node) return [];
  const parent = parentOf(node);
  if (!parent) return [];
  return kids(parent).filter((n) => n.idx.toLowerCase() !== idx);
}

function computePath() {
  const idx = (state.activeNodeIdx || "").toLowerCase();
  if (!idx) return [];
  const node = INDEX.byId.get(idx);
  if (!node) return [];
  const ancestors = ((node.prefix_idx || "").toLowerCase().match(/.{4}/g) || [])
    .map((hex) => INDEX.byId.get(hex))
    .filter(Boolean);
  return [...ancestors, node];
}

function defaultFocus() {
  if (!state.treeNodes.length) return null;
  let idx = state.treeNodes[state.treeNodes.length - 1].idx.toLowerCase();
  while (true) {
    const children = kids(idx);
    if (!children.length) return idx;
    idx = children[children.length - 1].idx.toLowerCase();
  }
}

/* ---------------------------------------------------------- conversations */

function convRow(c) {
  const active = c.id === state.activeConvId ? " active" : "";
  const label = c.title || c.preview || "未命名";
  return `<div class="tree-item${active}" role="button" tabindex="0" data-conv="${c.id}" title="${esc(label)}">
    <span class="tree-item-label">${esc(label)}</span>
    <span class="tree-item-time">${relativeTime(c.updated_at)}</span>
    <span class="conv-actions">
      <button class="icon-btn" data-rename="${c.id}" title="重命名" aria-label="重命名">${icon("pencil", "icon-sm")}</button>
      <button class="icon-btn danger" data-delete-conv="${c.id}" title="删除" aria-label="删除">${icon("trash", "icon-sm")}</button>
    </span>
  </div>`;
}

function highlightMatch(text, query) {
  const safe = esc(text);
  if (!query) return safe;
  let needle;
  try {
    needle = esc(query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return safe.replace(new RegExp(`(${needle})`, "gi"), "<mark>$1</mark>");
  } catch {
    return safe;
  }
}

function searchRow(r) {
  const idx = (r.node_idx || "").toLowerCase();
  const field = r.field === "user" ? "你" : "AI";
  const title = (r.node_title || "").slice(0, 50);
  return `<button class="search-result" data-hit-conv="${esc(r.conv_id)}" data-hit-node="${esc(idx)}" title="${esc(r.snippet || "")}">
    <span class="sr-top">
      <span class="sr-conv">${esc(r.conv_title || "未命名")}</span>
      <span class="sr-time">${relativeTime(r.created_at)}</span>
    </span>
    <span class="sr-snippet">${highlightMatch(r.snippet || "", state.convFilter)}</span>
    <span class="sr-meta">${field}${title ? " · " + esc(title) : ""}</span>
  </button>`;
}

function renderConvList() {
  const list = $("#conv-list");
  const q = state.convFilter.toLowerCase();
  const filtered = state.conversations.filter((c) => {
    if (!q) return true;
    return `${c.title || ""} ${c.preview || ""}`.toLowerCase().includes(q);
  });

  let html = filtered.map(convRow).join("");

  if (q) {
    const count = state.searchResults.length;
    const meta = state.searching ? "搜索中…" : count ? `${count}${state.searchLimited ? "+" : ""}` : "";
    html += `<div class="search-section"><span>消息</span><span class="count">${meta}</span></div>`;
    if (!state.searching) {
      if (count) html += state.searchResults.map(searchRow).join("");
      else if (!filtered.length) html += `<div class="tree-empty">没有匹配的会话或消息</div>`;
      else html += `<div class="search-empty">消息中没有匹配</div>`;
    }
  } else if (!filtered.length) {
    html = `<div class="tree-empty">${state.conversations.length ? "没有匹配的会话" : "还没有会话"}</div>`;
  }

  list.innerHTML = html;
}

function scheduleSearch() {
  clearTimeout(state.searchTimer);
  state.searchSeq += 1;
  const seq = state.searchSeq;
  const q = state.convFilter;

  if (!q) {
    state.searching = false;
    state.searchResults = [];
    state.searchLimited = false;
    renderConvList();
    return;
  }

  state.searching = true;
  renderConvList();

  state.searchTimer = setTimeout(async () => {
    try {
      const data = await apiGet(`/search?q=${encodeURIComponent(q)}`);
      if (seq !== state.searchSeq) return;
      state.searchResults = data?.results || [];
      state.searchLimited = Boolean(data?.limited);
    } catch {
      if (seq !== state.searchSeq) return;
      state.searchResults = [];
      state.searchLimited = false;
    } finally {
      if (seq === state.searchSeq) {
        state.searching = false;
        renderConvList();
      }
    }
  }, 250);
}

function flashNode(idx) {
  requestAnimationFrame(() => {
    const el = document.getElementById(`msg-${idx}`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.add("highlight-flash");
    setTimeout(() => el.classList.remove("highlight-flash"), 1200);
  });
}

async function openConv(convId, nodeIdx, push = true) {
  if (state.activeConvId && convId !== state.activeConvId && state.currentStreamNodeIdx) {
    try {
      await apiPost("/node/abort", {
        conv_id: state.activeConvId,
        node_idx: state.currentStreamNodeIdx,
      });
    } catch {}
  }
  try {
    await loadTree(convId);
  } catch (err) {
    toast(err.message || "会话不存在", "error");
    await loadConversations().catch(() => {});
    renderConvList();
    if (push) navigateTo("/");
    return;
  }
  state.activeConvId = convId;
  localStorage.setItem("activeConv", convId);
  if (!state.sending) state.currentStreamNodeIdx = null;
  state.expandedPath = false;

  const saved = localStorage.getItem(`focus_${convId}`);
  const valid = (idx) => idx && INDEX.byId.has(idx.toLowerCase());
  state.activeNodeIdx = valid(nodeIdx) ? nodeIdx.toLowerCase()
    : valid(saved) ? saved.toLowerCase()
      : defaultFocus();
  if (state.activeNodeIdx) localStorage.setItem(`focus_${convId}`, state.activeNodeIdx);
  updateUrl(push);
  renderAll();
  closeDrawer();
}

window.selectConv = (convId) => openConv(convId, null, true);

window.focusNode = function focusNode(idx, scroll = true, push = false) {
  idx = (idx || "").toLowerCase();
  if (!state.activeConvId || !INDEX.byId.has(idx)) return;
  state.activeNodeIdx = idx;
  state.expandedPath = false;
  localStorage.setItem(`focus_${state.activeConvId}`, idx);
  updateUrl(push);
  renderOutline();
  renderConvList();
  renderCrumbs();
  renderStream();
  if (scroll) {
    requestAnimationFrame(() => {
      const el = document.getElementById(`msg-${idx}`);
      if (!el) return;
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.add("highlight-flash");
      setTimeout(() => el.classList.remove("highlight-flash"), 1200);
    });
  }
};

/* ----------------------------------------------------------------- outline */

function ghostHeadings(node) {
  const meta = parseMeta(node.meta);
  const headings = Array.isArray(meta.headings) ? meta.headings : [];
  if (!headings.length) return [];
  const children = kids(node.idx.toLowerCase());
  const used = new Set(children
    .map((c) => parseMeta(c.user_meta).from_heading || parseMeta(c.meta).from_heading)
    .filter(Boolean));
  // If legacy children exist without from_heading we cannot tell which headings
  // were explored, so don't claim anything is unexplored.
  if (children.length && used.size === 0) return [];
  return headings.filter((h) => !used.has(h));
}

function outlineNode(node, depth, pathSet) {
  const idx = node.idx.toLowerCase();
  const children = kids(idx);
  const status = statusOf(node);
  const current = idx === (state.activeNodeIdx || "");
  const onPath = pathSet.has(idx);
  const collapsed = state.collapsed.has(`${state.activeConvId}:${idx}`) && !pathSet.has(idx);
  const hasChildren = children.length > 0;

  let html = `<div class="o-node">
    <div class="o-row${onPath ? " on-path" : ""}${current ? " current" : ""}" role="treeitem" tabindex="0"
      data-idx="${idx}" data-depth="${depth}" style="--depth:${depth}" aria-level="${depth + 1}"
      ${current ? 'aria-current="true"' : ""} ${hasChildren ? `aria-expanded="${!collapsed}"` : ""}
      title="${esc(node.user_content || "")}">
      <button class="o-toggle${hasChildren ? "" : " leaf"}${collapsed ? " collapsed" : ""}" data-toggle="${idx}" tabindex="-1" aria-label="${collapsed ? "展开" : "折叠"}">
        ${icon("chevron-down", "icon-sm")}
      </button>
      <span class="o-dot ${status}" aria-hidden="true"></span>
      <span class="o-label">${esc(nodeLabel(node, 80))}</span>
    </div>`;

  if (hasChildren && !collapsed) {
    html += children.map((child) => outlineNode(child, depth + 1, pathSet)).join("");
  }
  if (!collapsed && pathSet.has(idx)) {
    for (const heading of ghostHeadings(node).slice(0, 3)) {
      html += `<div class="o-row o-ghost" role="treeitem" tabindex="0" data-heading="${esc(heading)}" data-parent="${idx}"
        data-depth="${depth + 1}" style="--depth:${depth + 1}" title="未探索：${esc(heading)}">
        <span class="o-toggle leaf"></span>
        <span class="o-dot" aria-hidden="true"></span>
        <span class="o-label">${esc(heading)}（未探索）</span>
      </div>`;
    }
  }
  return html + `</div>`;
}

function renderOutline() {
  refreshIndex();
  const path = computePath();
  const pathSet = new Set(path.map((n) => n.idx.toLowerCase()));
  const roots = state.treeNodes.filter((n) => !(n.prefix_idx || "").length);

  let html = "";
  if (!state.activeConvId || !state.treeNodes.length) {
    html = `<div class="outline-empty">发送第一条消息后，<br>这里会长出一棵路径树。</div>`;
  } else {
    html = roots.map((root) => outlineNode(root, 0, pathSet)).join("");
  }

  $("#outline").innerHTML = html;
  $("#outline-wide").innerHTML = html;

  const count = state.treeNodes.length ? `${state.treeNodes.length} 个节点` : "";
  $("#outline-count").textContent = count;
  $("#outline-count-pane").textContent = count;
  renderMeta();

  requestAnimationFrame(() => {
    for (const el of [$("#outline-wide"), $("#outline")]) {
      el.querySelector(".o-row.current")?.scrollIntoView({ block: "nearest" });
    }
  });
}

function renderMeta() {
  const el = $("#conv-meta");
  if (!state.activeConvId || !state.conversation) {
    el.innerHTML = `<div class="account-note">未选择会话</div>`;
    return;
  }
  const rel = relativeTime(state.conversation.updated_at);
  el.innerHTML = `<div class="account-note">${state.treeNodes.length} 个节点 · ${rel === "刚刚" ? "刚刚更新" : `${rel}前更新`}</div>`;
}

function toggleCollapse(idx) {
  const key = `${state.activeConvId}:${idx}`;
  if (state.collapsed.has(key)) state.collapsed.delete(key);
  else state.collapsed.add(key);
  renderOutline();
  const target = $(`#outline-wide .o-row[data-idx="${idx}"]`) || $(`#outline .o-row[data-idx="${idx}"]`);
  target?.focus();
}

function focusOutlineRow(idx) {
  const selector = `.o-row[data-idx="${idx}"]`;
  const visible = $("#outline-wide").offsetParent ? $("#outline-wide") : $("#outline");
  visible.querySelector(selector)?.focus();
}

function outlineKeydown(e, container) {
  const row = e.target.closest(".o-row");
  if (!row) return;
  const rows = $$(".o-row", container);
  const pos = rows.indexOf(row);

  if (e.key === "ArrowDown") { e.preventDefault(); rows[Math.min(pos + 1, rows.length - 1)]?.focus(); return; }
  if (e.key === "ArrowUp") { e.preventDefault(); rows[Math.max(pos - 1, 0)]?.focus(); return; }
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    if (row.dataset.heading) window._branch(row.dataset.parent, row.dataset.heading);
    else if (row.dataset.idx) { focusNode(row.dataset.idx); closeDrawer(); }
    return;
  }

  const idx = row.dataset.idx;
  if (!idx) return;

  if (e.key === "ArrowLeft") {
    e.preventDefault();
    const toggle = $(`[data-toggle="${idx}"]`, row);
    if (toggle && !toggle.classList.contains("leaf") && !toggle.classList.contains("collapsed")) {
      toggleCollapse(idx);
    } else {
      const parent = parentOf(INDEX.byId.get(idx) || {});
      if (parent) focusOutlineRow(parent);
    }
    return;
  }
  if (e.key === "ArrowRight") {
    e.preventDefault();
    const toggle = $(`[data-toggle="${idx}"]`, row);
    if (toggle && toggle.classList.contains("collapsed")) {
      toggleCollapse(idx);
    } else {
      const first = kids(idx)[0];
      if (first) focusOutlineRow(first.idx.toLowerCase());
    }
  }
}

/* ------------------------------------------------------------------ crumbs */

function renderCrumbs() {
  const el = $("#crumbs");
  if (!state.activeConvId) {
    el.innerHTML = `<span class="crumb current">新对话</span>`;
    document.title = "Tree of Threads";
    return;
  }
  const path = computePath();
  const title = state.conversation?.title || "未命名";
  document.title = `${title} · Tree of Threads`;

  if (!path.length) {
    el.innerHTML = `<span class="crumb current">${esc(title)}</span>`;
    return;
  }

  const crumb = (node, current) => {
    const idx = node.idx.toLowerCase();
    return `<button class="crumb${current ? " current" : ""}" data-focus="${idx}"
      ${current ? 'aria-current="page"' : ""} title="${esc(node.user_content || "")}">${esc(nodeLabel(node, 34))}</button>`;
  };
  const sep = `<span class="crumb-sep" aria-hidden="true">›</span>`;

  if (path.length <= 4) {
    el.innerHTML = path.map((n, i) => crumb(n, i === path.length - 1)).join(sep);
  } else {
    const items = [
      crumb(path[0], false),
      `<button class="crumb-more" data-crumb-all="1" aria-label="展开完整路径">… ${path.length - 3}</button>`,
      crumb(path[path.length - 2], false),
      crumb(path[path.length - 1], true),
    ];
    el.innerHTML = items.join(sep);
  }
}

/* ------------------------------------------------------------------ stream */

function renderStream(opts = {}) {
  refreshIndex();
  const wrap = $("#stream-wrap");
  const el = $("#messages");
  const nearBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 120;
  const prevTop = wrap.scrollTop;

  if (!state.activeConvId || !state.treeNodes.length) {
    el.classList.add("is-empty");
    el.innerHTML = emptyStateHtml();
    if (!opts.keepScroll) wrap.scrollTop = 0;
    renderComposerState();
    return;
  }
  el.classList.remove("is-empty");

  let path = computePath();
  if (!path.length) path = state.treeNodes.filter((n) => !n.prefix_idx);

  let html = "";
  let hidden = 0;
  if (!state.expandedPath && path.length > 12) {
    hidden = path.length - 9;
    html += renderNode(path[0]);
    html += `<button class="path-fold" data-path-fold="1">${icon("chevron-down", "icon-sm")} 前面还有 ${hidden} 条消息，展开</button>`;
    html += path.slice(path.length - 8).map(renderNode).join("");
  } else {
    html += path.map(renderNode).join("");
  }

  el.innerHTML = html;

  for (const node of path) {
    if (statusOf(node) === "streaming") {
      setTimeout(() => connectToStreamingNode(state.activeConvId, node.idx.toLowerCase()), 0);
    }
  }

  if (opts.keepScroll) {
    wrap.scrollTop = nearBottom ? wrap.scrollHeight : prevTop;
  } else {
    wrap.scrollTop = wrap.scrollHeight;
  }
  renderComposerState();
}

function emptyStateHtml() {
  const isNew = !state.activeConvId;
  return `<div class="empty-state">
    <div class="empty-mark" aria-hidden="true">🌲</div>
    <h1 class="empty-title">${isNew ? "开始新的对话" : "这个会话还没有消息"}</h1>
    <p class="empty-text">AI 会把回答用 <code>## 标题</code> 拆成几个方向。点标题，就能沿着一个方向继续长。</p>
    <div class="empty-hints">
      <button class="hint-chip" data-suggest="帮我把这个问题拆成几个方向">帮我把问题拆成几个方向</button>
      <button class="hint-chip" data-suggest="先给我一个提纲，再展开">先给我一个提纲</button>
      <button class="hint-chip" data-suggest="有哪些不同的思路？对比一下">对比几种思路</button>
    </div>
  </div>`;
}

function statusBadge(status) {
  if (status === "streaming") return `<span class="streaming-indicator">生成中</span>`;
  if (status === "interrupted") return `<span class="msg-status interrupted">已停止</span>`;
  if (status === "error") return `<span class="msg-status error">出错了</span>`;
  return "";
}

function renderNode(node) {
  const idx = node.idx.toLowerCase();
  const meta = parseMeta(node.meta);
  const status = meta.status || "complete";
  const content = node.assistant_content || "";
  const isFocus = idx === (state.activeNodeIdx || "");
  const children = kids(idx);
  const siblings = isFocus ? siblingsOf(idx) : [];

  const usage = meta.usage?.total_tokens
    ? `<span class="msg-usage">${meta.usage.total_tokens} tok</span>`
    : "";

  const note = (status === "error" || status === "interrupted")
    ? `<div class="msg-note">${status === "error" ? esc(meta.error || "生成失败") : "生成被中断，已保留当前内容。"}
        <button class="msg-retry-btn" data-retry="${idx}">重试</button>
      </div>`
    : "";

  const userActions = `<span class="msg-actions">
    <button class="icon-btn" data-copy-user="${idx}" title="复制" aria-label="复制消息">${icon("copy", "icon-sm")}</button>
    <button class="icon-btn danger msg-del" data-delete-node="${idx}" title="删除这条消息及其子分支" aria-label="删除消息">${icon("trash", "icon-sm")}</button>
  </span>`;

  const aiActions = `<span class="msg-actions">
    <button class="icon-btn msg-copy-btn" data-copy-ai="${idx}" title="复制 Markdown" aria-label="复制回答">${icon("copy", "icon-sm")}</button>
    <button class="icon-btn msg-fold-btn${content ? "" : " hidden"}" data-fold="${idx}" title="折叠/展开" aria-label="折叠回答" aria-pressed="false">${icon("chevron-down", "icon-sm")}</button>
    <button class="icon-btn danger msg-del" data-delete-node="${idx}" title="删除这条消息及其子分支" aria-label="删除消息">${icon("trash", "icon-sm")}</button>
  </span>`;

  return `<article class="node${isFocus ? " is-focus" : ""}" data-node="${idx}" style="--depth:${(node.prefix_idx || "").length / 4}">
    <span class="node-marker" aria-hidden="true"></span>
    <div class="msg msg-user" id="msg-${idx}">
      <div class="msg-content">
        <div class="msg-label"><span>你</span>${userActions}</div>
        <div class="msg-body user-text">${esc(node.user_content)}</div>
      </div>
    </div>
    <div class="msg msg-assistant" id="msg-ai-${idx}">
      <div class="msg-content">
        <div class="msg-label">
          <span>AI</span>
          ${statusBadge(status)}
          ${usage}
          ${meta.model_id ? `<span class="msg-usage">${esc(modelName(meta.model_id)).slice(0, 36)}</span>` : ""}
          <span class="msg-usage">${formatTime(node.created_at)}</span>
          ${aiActions}
        </div>
        <div class="msg-body md${content ? "" : " empty"}" id="ai-body-${idx}" data-node-idx="${idx}">${content ? renderMarkdown(content) : ""}</div>
        ${note}
        ${renderBranchNav(idx, children, siblings)}
      </div>
    </div>
  </article>`;
}

function chip(node, current) {
  const idx = node.idx.toLowerCase();
  const status = statusOf(node);
  const mark = status === "streaming" ? "● " : status === "error" ? "! " : status === "interrupted" ? "‖ " : "";
  return `<button class="branch-chip${current ? " current" : ""}" data-focus="${idx}" title="${esc(node.user_content || "")}">${mark}${esc(nodeLabel(node, 34))}</button>`;
}

function renderBranchNav(idx, children, siblings) {
  const isFocus = idx === (state.activeNodeIdx || "");
  const parts = [];

  if (children.length) {
    const shown = children.slice(0, 4).map((c) => chip(c, c.idx.toLowerCase() === state.activeNodeIdx)).join("");
    const more = children.length > 4
      ? `<button class="branch-more" data-branch-menu="children:${idx}">+${children.length - 4}</button>`
      : "";
    parts.push(`<div class="branchnav-line"><span class="branchnav-label">${icon("branch", "icon-sm")} 分支</span>${shown}${more}</div>`);
  }

  if (siblings.length) {
    const node = INDEX.byId.get(idx);
    const group = [node, ...siblings].sort((a, b) => a.idx.localeCompare(b.idx));
    const pos = group.findIndex((n) => n.idx.toLowerCase() === idx);
    const prev = group[(pos - 1 + group.length) % group.length];
    const next = group[(pos + 1) % group.length];
    const shown = siblings.slice(0, 2).map((s) => chip(s, false)).join("");
    const more = siblings.length > 2
      ? `<button class="branch-more" data-branch-menu="siblings:${idx}">+${siblings.length - 2}</button>`
      : "";
    parts.push(`<div class="branchnav-line">
      <span class="branchnav-label">同层</span>
      <button class="branch-arrow prev" data-focus="${prev.idx.toLowerCase()}" aria-label="上一个同层分支">${icon("chevron-right", "icon-sm")}</button>
      <span class="branch-count">${pos + 1}/${group.length}</span>
      <button class="branch-arrow" data-focus="${next.idx.toLowerCase()}" aria-label="下一个同层分支">${icon("chevron-right", "icon-sm")}</button>
      ${shown}${more}
    </div>`);
  }

  // Only advertise unexplored headings when this node already has branches;
  // for a leaf the headings themselves are the affordance.
  const ghosts = isFocus && children.length
    ? ghostHeadings(INDEX.byId.get(idx) || { meta: "{}" }).slice(0, 4)
    : [];
  if (ghosts.length) {
    parts.push(`<div class="branchnav-line"><span class="branchnav-label">未探索</span>${ghosts
      .map((h) => `<button class="branch-chip ghost" data-heading="${esc(h)}" data-parent="${idx}">○ ${esc(h)}</button>`)
      .join("")}</div>`);
  }

  return parts.length ? `<div class="branchnav">${parts.join("")}</div>` : "";
}

/* ---------------------------------------------------------------- markdown */

function renderMarkdown(text) {
  let html;
  if (typeof marked !== "undefined") html = marked.parse(text);
  else html = `<pre>${esc(text)}</pre>`;
  if (window.DOMPurify) html = window.DOMPurify.sanitize(html);
  return html.replace(/<h2>/g, '<h2 class="branch-heading" tabindex="0" role="button" aria-label="从这里开分支">');
}

/* -------------------------------------------------------------------- sse */

function parseSSEStream(reader, handlers) {
  return new Promise(async (resolve) => {
    const decoder = new TextDecoder();
    let buffer = "";
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(); } };

    const dispatch = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return false;
      const data = trimmed.slice(5).trim();
      if (data === "[DONE]") { handlers.onDone?.(); finish(); return true; }
      try {
        const parsed = JSON.parse(data);
        if (typeof parsed.replay === "string") handlers.onReplay?.(parsed.replay);
        if (typeof parsed.content === "string") handlers.onContent?.(parsed.content);
        if (parsed.error) handlers.onError?.(parsed.error);
        if (parsed.interrupted) handlers.onInterrupted?.();
      } catch {}
      return false;
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) if (dispatch(line)) return;
      }
      buffer += decoder.decode();
      if (buffer) dispatch(buffer);
    } catch (err) {
      handlers.onError?.(err.message || String(err));
    }
    finish();
  });
}

async function consumeSSE(response, handlers) {
  const type = response.headers.get("Content-Type") || "";
  if (!type.includes("text/event-stream") || !response.body) {
    const json = await response.json().catch(() => ({}));
    if (json.em) handlers.onError?.(json.em);
    handlers.onDone?.();
    return;
  }
  await parseSSEStream(response.body.getReader(), handlers);
}

function ensureNote(convId, idx, kind, message) {
  if (state.activeConvId !== convId) return;
  const wrap = document.getElementById(`msg-ai-${idx}`);
  if (!wrap) return;
  const label = wrap.querySelector(".msg-label");
  if (label && !label.querySelector(".msg-status, .streaming-indicator")) {
    label.insertAdjacentHTML("beforeend",
      kind === "error"
        ? '<span class="msg-status error">出错了</span>'
        : '<span class="msg-status interrupted">已停止</span>');
  }
  label?.querySelector(".streaming-indicator")?.remove();
  if (wrap.querySelector(".msg-note")) return;
  const content = wrap.querySelector(".msg-content");
  content.insertAdjacentHTML("beforeend",
    `<div class="msg-note">${esc(message)}<button class="msg-retry-btn" data-retry="${idx}">重试</button></div>`);
}

function streamHandlers(convId, idx, initialContent = "") {
  let content = initialContent;
  let framePending = false;

  const body = () => document.getElementById(`ai-body-${idx}`);
  const paint = () => {
    if (state.activeConvId !== convId) return;
    const el = body();
    if (!el) return;
    const wrap = $("#stream-wrap");
    const nearBottom = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight < 120;
    el.innerHTML = renderMarkdown(content);
    el.classList.remove("empty");
    if (nearBottom) wrap.scrollTop = wrap.scrollHeight;
  };
  const schedule = () => {
    if (framePending) return;
    framePending = true;
    requestAnimationFrame(() => { framePending = false; paint(); });
  };

  return {
    onReplay(text) { content = text || ""; paint(); },
    onContent(chunk) { content += chunk; schedule(); },
    onError(message) {
      paint();
      ensureNote(convId, idx, "error", message);
    },
    onInterrupted() {
      paint();
      ensureNote(convId, idx, "interrupted", "生成被中断，已保留当前内容。");
    },
    onDone() {
      streamingConnections.delete(`${convId}:${idx}`);
      if (state.currentStreamNodeIdx === idx) {
        state.currentStreamNodeIdx = null;
        renderComposerState();
      }
      if (state.activeConvId !== convId) return;
      document.querySelector(`#msg-ai-${idx} .streaming-indicator`)?.remove();
      paint();
    },
  };
}

async function connectToStreamingNode(convId, idx) {
  if (!convId || convId !== state.activeConvId) return;
  const key = `${convId}:${idx}`;
  if (streamingConnections.has(key)) return;
  if (!document.getElementById(`ai-body-${idx}`)) return;

  streamingConnections.add(key);
  state.currentStreamNodeIdx = idx;
  renderComposerState();

  try {
    const res = await fetch(`${API}/node/stream?conv_id=${convId}&node_idx=${idx}`);
    if (res.status === 202) {
      streamingConnections.delete(key);
      if (state.currentStreamNodeIdx === idx) state.currentStreamNodeIdx = null;
      renderComposerState();
      setTimeout(() => connectToStreamingNode(convId, idx), 700);
      return;
    }
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json.em || `HTTP ${res.status}`);
    }
    await consumeSSE(res, streamHandlers(convId, idx));
    await refreshAfterStream(convId);
  } catch (err) {
    streamingConnections.delete(key);
    ensureNote(convId, idx, "error", err.message || String(err));
    if (state.currentStreamNodeIdx === idx) state.currentStreamNodeIdx = null;
    renderComposerState();
  }
}

/* -------------------------------------------------------------- generation */

function appendOptimistic(message) {
  const list = $("#messages");
  list.querySelector(".empty-state")?.remove();
  const art = document.createElement("article");
  art.className = "node is-focus";
  art.id = `optimistic-${Date.now()}`;
  art.innerHTML = `<span class="node-marker" aria-hidden="true"></span>
    <div class="msg msg-user">
      <div class="msg-content">
        <div class="msg-label"><span>你</span></div>
        <div class="msg-body user-text">${esc(message)}</div>
      </div>
    </div>
    <div class="msg msg-assistant">
      <div class="msg-content">
        <div class="msg-label"><span>AI</span><span class="streaming-indicator">生成中</span></div>
        <div class="msg-body md empty"></div>
      </div>
    </div>`;
  list.appendChild(art);
  return art;
}

function adoptOptimistic(art, nodeIdx) {
  art.dataset.node = nodeIdx;
  const userMsg = art.querySelector(".msg-user");
  const aiMsg = art.querySelector(".msg-assistant");
  const body = aiMsg.querySelector(".msg-body");
  if (userMsg) userMsg.id = `msg-${nodeIdx}`;
  if (aiMsg) aiMsg.id = `msg-ai-${nodeIdx}`;
  if (body) {
    body.id = `ai-body-${nodeIdx}`;
    body.dataset.nodeIdx = nodeIdx;
  }
}

function markOptimisticError(art, message) {
  if (!art) return;
  art.querySelector(".streaming-indicator")?.remove();
  const content = art.querySelector(".msg-assistant .msg-content");
  if (content && !content.querySelector(".msg-note")) {
    content.insertAdjacentHTML("beforeend", `<div class="msg-note">${esc(message)}</div>`);
  }
}

async function sendMessage(textOverride, opts = {}) {
  if (state.sending) return;
  const input = $("#input");
  const message = (typeof textOverride === "string" ? textOverride : input.value).trim();
  if (!message) return;

  if (typeof textOverride !== "string") {
    input.value = "";
    autoresize(input);
  }

  const convBefore = state.activeConvId;
  const parentIdx = opts.parentIdx === undefined ? state.activeNodeIdx : opts.parentIdx;
  state.sending = true;
  renderComposerState();

  const art = appendOptimistic(message);
  scrollToBottom();

  let nodeIdx = null;
  let convId = convBefore;

  try {
    const res = await fetch(`${API}/send/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        data: {
          conv_id: convBefore || undefined,
          message,
          node_idx: parentIdx || undefined,
          model_id: state.selectedModelId || undefined,
          from_heading: opts.fromHeading || undefined,
        },
      }),
    });

    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json.em || `HTTP ${res.status}`);
    }

    convId = res.headers.get("X-Conv-Id") || convBefore;
    nodeIdx = (res.headers.get("X-Node-Idx") || "").toLowerCase() || null;

    if (!convBefore && convId) {
      state.activeConvId = convId;
      localStorage.setItem("activeConv", convId);
    }
    if (nodeIdx) {
      state.activeNodeIdx = nodeIdx;
      state.currentStreamNodeIdx = nodeIdx;
      localStorage.setItem(`focus_${convId}`, nodeIdx);
      adoptOptimistic(art, nodeIdx);
      updateUrl();
    }
    renderComposerState();

    if (!convBefore) {
      await Promise.all([loadTree(convId), loadConversations()]);
      renderConvList();
      renderOutline();
      renderCrumbs();
      renderComposerState();
    }

    await consumeSSE(res, streamHandlers(convId, nodeIdx));
    await refreshAfterStream(convId);
  } catch (err) {
    markOptimisticError(art, err.message || String(err));
  } finally {
    state.sending = false;
    if (nodeIdx && state.currentStreamNodeIdx === nodeIdx) state.currentStreamNodeIdx = null;
    renderComposerState();
    input.focus();
  }
}

function scrollToBottom() {
  const wrap = $("#stream-wrap");
  requestAnimationFrame(() => { wrap.scrollTop = wrap.scrollHeight; });
}

async function refreshAfterStream(convId) {
  convId = convId || state.activeConvId;
  if (!convId || state.activeConvId !== convId) return;
  try {
    await loadTree(convId);
    if (state.activeConvId !== convId) return;
    await loadConversations();
    renderConvList();
    renderOutline();
    renderCrumbs();
    renderStream({ keepScroll: true });
  } catch {}
}

window.retryNode = async function retryNode(idx) {
  if (!state.activeConvId) return;
  idx = idx.toLowerCase();
  const wrap = document.getElementById(`msg-ai-${idx}`);
  const body = document.getElementById(`ai-body-${idx}`);
  if (!wrap || !body) return;

  wrap.querySelectorAll(".msg-note, .msg-status, .streaming-indicator").forEach((el) => el.remove());
  body.innerHTML = "";
  $(".msg-label", wrap)?.insertAdjacentHTML("beforeend", '<span class="streaming-indicator">生成中</span>');
  state.currentStreamNodeIdx = idx;
  renderComposerState();

  try {
    const res = await fetch(`${API}/node/retry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        data: {
          conv_id: state.activeConvId,
          node_idx: idx,
          model_id: state.selectedModelId || undefined,
        },
      }),
    });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json.em || `HTTP ${res.status}`);
    }
    await consumeSSE(res, streamHandlers(state.activeConvId, idx));
    await refreshAfterStream();
  } catch (err) {
    ensureNote(state.activeConvId, idx, "error", err.message || String(err));
    if (state.currentStreamNodeIdx === idx) state.currentStreamNodeIdx = null;
    renderComposerState();
  }
};

async function stopGeneration() {
  if (!state.activeConvId || !state.currentStreamNodeIdx) return;
  try {
    await apiPost("/node/abort", {
      conv_id: state.activeConvId,
      node_idx: state.currentStreamNodeIdx,
    });
  } catch (err) {
    toast(err.message, "error");
  }
}

/* ----------------------------------------------------------------- branch */

window._branch = async function branch(parentIdx, heading) {
  if (!state.activeConvId) return;
  const q = prompt(`深入「${heading}」— 你想问什么？`);
  if (!q || !q.trim()) return;
  await sendMessage(q, { parentIdx, fromHeading: heading });
};

function openBranchMenu(anchor, spec) {
  const [mode, idx] = spec.split(":");
  let list = [];
  if (mode === "children") list = kids(idx);
  else {
    const node = INDEX.byId.get(idx);
    list = [node, ...siblingsOf(idx)].filter(Boolean).sort((a, b) => a.idx.localeCompare(b.idx));
  }
  openMenu(anchor, list.map((n) => ({
    label: nodeLabel(n, 48),
    hint: formatTime(n.created_at),
    checked: n.idx.toLowerCase() === state.activeNodeIdx,
    onClick: () => focusNode(n.idx.toLowerCase()),
  })));
}

/* --------------------------------------------------------------- actions */

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    toast(label || "已复制");
  } catch {
    toast("复制失败，请手动选择文本", "error");
  }
}

function toggleFold(idx, btn) {
  const body = document.getElementById(`ai-body-${idx}`);
  if (!body) return;
  body.classList.toggle("folded");
  if (btn) btn.setAttribute("aria-pressed", body.classList.contains("folded") ? "true" : "false");
}

async function deleteNode(idx) {
  if (!state.activeConvId) return;
  if (!confirm("删除这条消息及其所有子分支？此操作不可恢复。")) return;
  try {
    await apiPost("/node/delete", { conv_id: state.activeConvId, node_idx: idx });
    await loadTree(state.activeConvId);
    if (!state.treeNodes.length) {
      await apiPost("/conversation/delete", { conv_id: state.activeConvId });
      clearActive();
      await loadConversations();
      navigateTo("/");
      return;
    }
    if (!INDEX.byId.has(state.activeNodeIdx || "")) state.activeNodeIdx = defaultFocus();
    if (state.activeNodeIdx) localStorage.setItem(`focus_${state.activeConvId}`, state.activeNodeIdx);
    await loadConversations();
    updateUrl();
    renderAll();
    toast("已删除");
  } catch (err) {
    toast(err.message, "error");
  }
}

async function renameConv(convId) {
  const conv = state.conversations.find((c) => c.id === convId);
  const title = prompt("重命名会话", conv?.title || "");
  if (!title || !title.trim()) return;
  try {
    await apiPost("/conversation/rename", { conv_id: convId, title: title.trim() });
    await loadConversations();
    if (convId === state.activeConvId) await loadTree(convId);
    renderConvList();
    renderCrumbs();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function deleteConv(convId) {
  if (!confirm("删除这个会话及其所有分支？不可恢复。")) return;
  try {
    await apiPost("/conversation/delete", { conv_id: convId });
    if (convId === state.activeConvId) {
      clearActive();
      navigateTo("/");
    }
    await loadConversations();
    renderConvList();
  } catch (err) {
    toast(err.message, "error");
  }
}

async function exportConv(format = "markdown") {
  if (!state.activeConvId) return;
  const params = new URLSearchParams({ conv_id: state.activeConvId });
  if (state.activeNodeIdx) params.set("node_idx", state.activeNodeIdx);
  if (format === "json") params.set("format", "json");
  try {
    const res = await fetch(`${API}/export?${params.toString()}`);
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json.em || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    let filename = format === "json" ? "conversation.json" : "conversation.md";
    const disposition = res.headers.get("Content-Disposition") || "";
    const match = disposition.match(/filename\*=UTF-8''([^;]+)/);
    if (match) filename = decodeURIComponent(match[1]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`已导出 ${filename}`);
  } catch (err) {
    toast(err.message, "error");
  }
}

/* ---------------------------------------------------------------- composer */

function autoresize(input = $("#input")) {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
}

function renderComposerState() {
  const input = $("#input");
  if (!input) return;
  const hasText = input.value.trim().length > 0;
  $("#send").disabled = state.sending || !hasText;
  const stop = $("#btn-stop");
  stop.hidden = !state.currentStreamNodeIdx;
}

/* ------------------------------------------------------------------ menus */

function openOverflow() {
  const items = [];
  if (state.activeConvId) {
    items.push({ label: "重命名会话", icon: "pencil", onClick: () => renameConv(state.activeConvId) });
    items.push({ label: "导出 Markdown", icon: "download", onClick: () => exportConv("markdown") });
    items.push({ label: "导出 JSON", icon: "download", onClick: () => exportConv("json") });
    items.push({ sep: true });
  }
  const mode = themeMode();
  items.push({ heading: true, label: "外观" });
  items.push({ label: "浅色", checked: mode === "light", onClick: () => applyTheme("light") });
  items.push({ label: "深色", checked: mode === "dark", onClick: () => applyTheme("dark") });
  items.push({ label: "跟随系统", checked: mode === "system", onClick: () => applyTheme("system") });
  items.push({ sep: true });
  items.push({ label: "设置", icon: "settings", href: "/settings" });
  items.push({ label: "退出登录", icon: "logout", danger: true, onClick: logout });
  openMenu($("#btn-overflow"), items, { align: "right", width: 220 });
}

function openUserMenu() {
  openMenu($("#btn-user-menu"), [
    { heading: true, label: state.user?.email || "未登录" },
    { label: "设置", icon: "settings", href: "/settings" },
    { label: "退出登录", icon: "logout", danger: true, onClick: logout },
  ], { align: "left", width: 230 });
}

function openPathMenu(anchor) {
  const path = computePath();
  openMenu(anchor || $("#btn-overflow"), path.map((n) => ({
    label: nodeLabel(n, 48),
    hint: formatTime(n.created_at),
    checked: n.idx.toLowerCase() === state.activeNodeIdx,
    onClick: () => focusNode(n.idx.toLowerCase()),
  })), { align: "right", width: 280 });
}

/* ------------------------------------------------------------- drawer/tabs */

function openDrawer() {
  $("#sidebar").classList.add("visible");
  $("#scrim").classList.add("visible");
}

function closeDrawer() {
  $("#sidebar").classList.remove("visible");
  $("#scrim").classList.remove("visible");
}

function setSidebarPane(pane) {
  state.sidebarPane = pane;
  for (const tab of $$(".tab")) {
    tab.setAttribute("aria-selected", tab.dataset.pane === pane ? "true" : "false");
  }
  $("#pane-conversations").hidden = pane !== "conversations";
  $("#pane-outline").hidden = pane !== "outline";
  if (pane === "outline") renderOutline();
}

/* -------------------------------------------------------------- rendering */

function renderAll() {
  renderConvList();
  renderOutline();
  renderCrumbs();
  renderStream();
  renderModelTrigger();
  renderUser();
  renderMeta();
}

/* ------------------------------------------------------------------ events */

$("#btn-new-chat").addEventListener("click", async () => {
  if (state.activeConvId && state.currentStreamNodeIdx) {
    try {
      await apiPost("/node/abort", { conv_id: state.activeConvId, node_idx: state.currentStreamNodeIdx });
    } catch {}
  }
  clearActive();
  setSidebarPane("conversations");
  navigateTo("/");
  renderAll();
  closeDrawer();
  $("#input").focus();
});

$("#btn-mobile-menu").addEventListener("click", openDrawer);
$("#btn-close-sidebar").addEventListener("click", closeDrawer);
$("#scrim").addEventListener("click", closeDrawer);
$("#btn-overflow").addEventListener("click", openOverflow);
$("#btn-user-menu").addEventListener("click", openUserMenu);
$("#model-trigger").addEventListener("click", openModelMenu);
$("#btn-stop").addEventListener("click", stopGeneration);

for (const tab of $$(".tab")) {
  tab.addEventListener("click", () => setSidebarPane(tab.dataset.pane));
}

$("#conv-search").addEventListener("input", (e) => {
  state.convFilter = e.target.value.trim();
  renderConvList();
  scheduleSearch();
});

$("#conv-search").addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  e.target.value = "";
  state.convFilter = "";
  scheduleSearch();
});

$("#conv-list").addEventListener("click", async (e) => {
  const hit = e.target.closest("[data-hit-conv]");
  if (hit) {
    const convId = hit.dataset.hitConv;
    const nodeIdx = (hit.dataset.hitNode || "").toLowerCase();
    await openConv(convId, nodeIdx, true);
    flashNode(nodeIdx);
    return;
  }
  const rename = e.target.closest("[data-rename]");
  if (rename) { e.stopPropagation(); renameConv(rename.dataset.rename); return; }
  const del = e.target.closest("[data-delete-conv]");
  if (del) { e.stopPropagation(); deleteConv(del.dataset.deleteConv); return; }
  const row = e.target.closest("[data-conv]");
  if (row) openConv(row.dataset.conv, null, true);
});

$("#conv-list").addEventListener("keydown", (e) => {
  const row = e.target.closest("[data-conv]");
  if (!row) return;
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    openConv(row.dataset.conv, null, true);
  }
});

for (const container of [$("#outline"), $("#outline-wide")]) {
  container.addEventListener("click", (e) => {
    const toggle = e.target.closest("[data-toggle]");
    if (toggle) { e.stopPropagation(); toggleCollapse(toggle.dataset.toggle); return; }
    const ghost = e.target.closest("[data-heading]");
    if (ghost) { window._branch(ghost.dataset.parent, ghost.dataset.heading); return; }
    const row = e.target.closest(".o-row[data-idx]");
    if (row) { focusNode(row.dataset.idx); closeDrawer(); }
  });
  container.addEventListener("keydown", (e) => outlineKeydown(e, container));
}

$("#crumbs").addEventListener("click", (e) => {
  const more = e.target.closest("[data-crumb-all]");
  if (more) { openPathMenu(more); return; }
  const crumb = e.target.closest("[data-focus]");
  if (crumb) focusNode(crumb.dataset.focus);
});

$("#messages").addEventListener("click", (e) => {
  const suggest = e.target.closest("[data-suggest]");
  if (suggest) {
    $("#input").value = suggest.dataset.suggest;
    autoresize();
    $("#input").focus();
    renderComposerState();
    return;
  }

  const heading = e.target.closest("h2.branch-heading");
  if (heading) {
    const body = heading.closest(".msg-body");
    const idx = body?.dataset.nodeIdx;
    if (idx) {
      const text = heading.textContent.replace(/^⑂\s*/, "").trim();
      window._branch(idx, text);
      return;
    }
  }

  const ghost = e.target.closest("[data-heading]");
  if (ghost) { window._branch(ghost.dataset.parent, ghost.dataset.heading); return; }

  const focus = e.target.closest("[data-focus]");
  if (focus) { focusNode(focus.dataset.focus); return; }

  const branchMenu = e.target.closest("[data-branch-menu]");
  if (branchMenu) { openBranchMenu(branchMenu, branchMenu.dataset.branchMenu); return; }

  const pathFold = e.target.closest("[data-path-fold]");
  if (pathFold) { state.expandedPath = true; renderStream({ keepScroll: true }); return; }

  const retry = e.target.closest("[data-retry]");
  if (retry) { window.retryNode(retry.dataset.retry); return; }

  const copyAi = e.target.closest("[data-copy-ai]");
  if (copyAi) {
    const node = INDEX.byId.get(copyAi.dataset.copyAi);
    if (node) copyText(node.assistant_content || "", "已复制回答");
    return;
  }

  const copyUser = e.target.closest("[data-copy-user]");
  if (copyUser) {
    const node = INDEX.byId.get(copyUser.dataset.copyUser);
    if (node) copyText(node.user_content || "", "已复制消息");
    return;
  }

  const fold = e.target.closest("[data-fold]");
  if (fold) { toggleFold(fold.dataset.fold, fold); return; }

  const del = e.target.closest("[data-delete-node]");
  if (del) { deleteNode(del.dataset.deleteNode); return; }
});

$("#messages").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const heading = e.target.closest("h2.branch-heading");
  if (!heading) return;
  e.preventDefault();
  const body = heading.closest(".msg-body");
  const idx = body?.dataset.nodeIdx;
  if (idx) {
    const text = heading.textContent.replace(/^⑂\s*/, "").trim();
    window._branch(idx, text);
  }
});

$("#composer").addEventListener("submit", (e) => {
  e.preventDefault();
  sendMessage();
});

$("#input").addEventListener("keydown", (e) => {
  if (e.isComposing) return;
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

$("#input").addEventListener("input", () => {
  autoresize();
  renderComposerState();
});

/* --------------------------------------------------------- keyboard nav */

document.addEventListener("keydown", (e) => {
  if (!e.altKey || !state.activeConvId) return;
  if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;

  const idx = (state.activeNodeIdx || "").toLowerCase();
  const node = INDEX.byId.get(idx);
  if (!node) return;
  const parent = parentOf(node);
  let target = null;

  if (e.key === "ArrowLeft") {
    target = parent;
  } else if (e.key === "ArrowRight") {
    const children = kids(idx);
    target = children.length ? children[children.length - 1].idx.toLowerCase() : null;
  } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    const group = parent
      ? kids(parent)
      : state.treeNodes.filter((n) => !n.prefix_idx);
    const pos = group.findIndex((n) => n.idx.toLowerCase() === idx);
    const next = group[pos + (e.key === "ArrowUp" ? -1 : 1)];
    target = next ? next.idx.toLowerCase() : null;
  }

  if (target) {
    e.preventDefault();
    focusNode(target);
  }
});

/* -------------------------------------------------------------------- init */

async function init() {
  if (!(await checkSession())) return;

  applyTheme(themeMode(), false);
  await Promise.all([loadConversations(), loadModels()]);

  const route = parseRoute();
  if (route.convId) {
    await openConv(route.convId, route.nodeIdx, false);
  } else {
    const saved = localStorage.getItem("activeConv");
    if (saved && state.conversations.some((c) => c.id === saved)) {
      await openConv(saved, null, false);
    } else {
      renderAll();
    }
  }
}

init();
