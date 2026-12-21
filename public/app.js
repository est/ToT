const API = "/api/chat";

async function post(path, data) {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data }),
  });
  const json = await res.json();
  if (json.em === "unauthorized") { location.href = "/login"; return; }
  if (json.em) throw new Error(json.em);
  return json.data;
}

async function get(path) {
  const res = await fetch(`${API}${path}`);
  const json = await res.json();
  if (json.em === "unauthorized") { location.href = "/login"; return null; }
  if (json.em) throw new Error(json.em);
  return json.data;
}

let conversations = [];
let activeConvId = null;
let activeNodeIdx = null;
let treeNodes = [];
let conversation = null;
let sending = false;
let currentUser = null;
let availableModels = [];
let selectedModelId = localStorage.getItem("selectedModel") || "";
let currentStreamNodeIdx = null;
let convFilter = "";

const LANE_W = 24;
const ROW_H = 32;
const DOT_R = 6;
const COLORS = ["#22c55e", "#3b82f6", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#14b8a6"];

function laneColor(i) { return COLORS[i % COLORS.length]; }

// --- Routing ---

function parseRoute() {
  const path = location.pathname;
  const convMatch = path.match(/^\/conv\/([^/]+)(?:\/([^/]+))?$/);
  if (convMatch) {
    return { page: "chat", convId: convMatch[1], nodeIdx: convMatch[2] || null };
  }
  if (path === "/settings") return { page: "settings" };
  return { page: "chat", convId: null, nodeIdx: null };
}

function navigateTo(path) {
  history.pushState(null, "", path);
  applyRoute();
}

function updateUrl() {
  const path = activeConvId
    ? `/conv/${activeConvId}${activeNodeIdx ? "/" + activeNodeIdx : ""}`
    : "/";
  history.replaceState(null, "", path);
}

async function applyRoute() {
  const route = parseRoute();

  if (route.page === "settings") {
    window.location.href = "/providers.html";
    return;
  }

  if (route.convId && route.convId !== activeConvId) {
    activeConvId = route.convId;
    activeNodeIdx = route.nodeIdx;
    try {
      await loadTree(activeConvId);
    } catch {
      activeConvId = null;
      await loadConversations();
      navigateTo("/");
      return;
    }
    if (!activeNodeIdx) activeNodeIdx = defaultFocus();
    if (activeNodeIdx) localStorage.setItem(`focus_${activeConvId}`, activeNodeIdx);
    renderSidebar();
    renderMessages();
  } else if (!route.convId && activeConvId) {
    activeConvId = null;
    activeNodeIdx = null;
    treeNodes = [];
    conversation = null;
    renderSidebar();
    renderMessages();
  }
}

window.addEventListener("popstate", () => applyRoute());

// --- Session ---

async function checkSession() {
  try {
    const res = await fetch("/api/auth/me");
    const json = await res.json();
    if (json.em === "unauthorized") { location.href = "/login"; return false; }
    currentUser = json.data;
    if (currentUser) document.getElementById("main-header-meta").textContent = currentUser.email;
    return true;
  } catch { location.href = "/login"; return false; }
}

// --- Models ---

async function loadModels() {
  try {
    const res = await fetch("/api/chat/models");
    const json = await res.json();
    if (json.em) return;
    availableModels = json.data || [];
    renderModelSelect();
  } catch {}
}

function renderModelSelect() {
  const select = document.getElementById("model-select");
  if (!availableModels.length) {
    select.innerHTML = '<option value="">没有可用模型</option>';
    select.disabled = true;
    return;
  }

  select.disabled = false;

  // Older localStorage values stored model_id instead of the row id.
  if (selectedModelId && !availableModels.some(m => m.id === selectedModelId)) {
    if (!availableModels.some(m => m.model_id === selectedModelId)) {
      selectedModelId = "";
    }
  }

  select.innerHTML = availableModels.map(m => {
    const label = m.display_name || m.model_id;
    const provider = m.provider_name ? ` (${m.provider_name})` : "";
    const defaultMark = m.is_default ? " ★" : "";
    return `<option value="${esc(m.id)}" ${m.id === selectedModelId ? "selected" : ""}>${esc(label)}${esc(provider)}${defaultMark}</option>`;
  }).join("");

  if (!selectedModelId || !availableModels.some(m => m.id === selectedModelId)) {
    const fallback = availableModels.find(m => m.is_default) || availableModels[0];
    selectedModelId = fallback.id;
    localStorage.setItem("selectedModel", selectedModelId);
    select.value = selectedModelId;
  }
}

document.getElementById("model-select").onchange = (e) => {
  selectedModelId = e.target.value;
  localStorage.setItem("selectedModel", selectedModelId);
};

// --- Conversations ---

async function loadConversations() {
  conversations = await get("/list") || [];
  renderSidebar();
}

function defaultFocus() {
  if (!treeNodes.length) return null;
  let idx = treeNodes[treeNodes.length - 1].idx.toLowerCase();
  while (true) {
    const children = nodeChildren(idx);
    if (!children.length) return idx;
    idx = children[children.length - 1].idx.toLowerCase();
  }
}

function renderSidebar() {
  const tree = document.getElementById("tree");
  if (!conversations.length) {
    tree.innerHTML = '<div class="tree-empty">还没有会话</div>';
    return;
  }

  const filtered = conversations.filter(c => {
    if (!convFilter) return true;
    const haystack = `${c.title || ""} ${c.preview || ""}`.toLowerCase();
    return haystack.includes(convFilter.toLowerCase());
  });

  if (!filtered.length) {
    tree.innerHTML = `<div class="tree-empty">没有匹配的会话</div>`;
    return;
  }

  const convListHtml = filtered.map(c => {
    const active = c.id === activeConvId ? " active" : "";
    const label = c.title || c.preview || "未命名";
    const focus = c.id === activeConvId ? (activeNodeIdx || "") : "";
    return `<div class="tree-item${active}" onclick="selectConv('${c.id}')">
      <span class="tree-item-label">${esc(label)}</span>
      <span class="tree-item-time" title="${new Date((c.updated_at || 0) * 1000).toLocaleString()}">${relativeTime(c.updated_at)}</span>
      <span class="conv-actions">
        <button title="导出 Markdown" onclick="event.stopPropagation();exportConv('${c.id}','${focus}')">⇩</button>
        <button title="重命名" onclick="event.stopPropagation();renameConv('${c.id}')">✎</button>
        <button title="删除" onclick="event.stopPropagation();deleteConv('${c.id}')">×</button>
      </span>
    </div>`;
  }).join("");

  if (activeConvId && treeNodes.length) {
    tree.innerHTML = `<div class="conv-list">${convListHtml}</div>
      <div class="tree-divider"></div>
      <div class="graph-wrap" id="graph-wrap">${renderGraph()}</div>`;
    scrollGraphToFocus();
  } else {
    tree.innerHTML = `<div class="conv-list">${convListHtml}</div>`;
  }
}

// --- SVG Graph ---

function renderGraph() {
  if (!treeNodes.length) return "";

  // x = tree depth, y = creation order. Siblings share a column instead of
  // fanning out diagonally, which stays readable with many branches.
  const depthOf = (node) => ((node.prefix_idx || "").length / 4) | 0;
  let maxDepth = 0;
  for (const node of treeNodes) maxDepth = Math.max(maxDepth, depthOf(node));

  const labelX = 14 + (maxDepth + 1) * LANE_W + 10;
  const svgW = labelX + 260;
  const svgH = treeNodes.length * ROW_H + 16;
  const focusIdx = (activeNodeIdx || "").toLowerCase();

  let svg = `<svg width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}" xmlns="http://www.w3.org/2000/svg">`;

  for (let i = 0; i < treeNodes.length; i++) {
    const node = treeNodes[i];
    const idx = node.idx.toLowerCase();
    const prefix = (node.prefix_idx || "").toLowerCase();
    const depth = depthOf(node);
    const cx = 14 + depth * LANE_W;
    const cy = 14 + i * ROW_H;
    const color = laneColor(depth);
    const isFocus = idx === focusIdx;

    let status = "complete";
    try { status = JSON.parse(node.meta || "{}").status || "complete"; } catch {}

    if (prefix) {
      const parentId = prefix.slice(-4);
      const parentRow = treeNodes.findIndex(n => n.idx.toLowerCase() === parentId);
      if (parentRow >= 0) {
        const px = 14 + depthOf(treeNodes[parentRow]) * LANE_W;
        const py = 14 + parentRow * ROW_H;
        svg += `<path d="M${px},${py + DOT_R} C${px},${py + ROW_H / 2} ${cx},${cy - ROW_H / 2} ${cx},${cy - DOT_R}" stroke="${color}" stroke-width="1.5" fill="none" opacity="0.45"/>`;
      }
    }

    const fill = isFocus ? color : (status === "error" ? "#fee2e2" : "#fff");
    const stroke = status === "error" ? "#ef4444" : color;
    svg += `<circle cx="${cx}" cy="${cy}" r="${isFocus ? DOT_R + 1 : DOT_R}" fill="${fill}" stroke="${stroke}" stroke-width="${isFocus ? 2.5 : 2}" style="cursor:pointer" onclick="window._graphClick('${idx}')"/>`;

    const label = node.title || (node.user_content ? node.user_content.slice(0, 50) : "");
    if (label) {
      svg += `<text x="${labelX}" y="${cy + 4}" font-size="12" fill="${isFocus ? "#1a1a1a" : "#888"}" font-weight="${isFocus ? "600" : "400"}" font-family="system-ui" style="cursor:pointer" onclick="window._graphClick('${idx}')">${esc(label)}</text>`;
    }
  }

  svg += `</svg>`;
  return svg;
}

function scrollGraphToFocus() {
  const wrap = document.getElementById("graph-wrap");
  if (!wrap) return;
  const focusIdx = (activeNodeIdx || "").toLowerCase();
  const row = treeNodes.findIndex(n => n.idx.toLowerCase() === focusIdx);
  if (row < 0) return;
  wrap.scrollTop = Math.max(0, row * ROW_H - wrap.clientHeight / 2);
}

window.focusNode = function (idx) {
  idx = (idx || "").toLowerCase();
  if (!activeConvId || !treeNodes.some(n => n.idx.toLowerCase() === idx)) return;
  activeNodeIdx = idx;
  localStorage.setItem(`focus_${activeConvId}`, idx);
  updateUrl();
  renderSidebar();
  renderMessages();
  requestAnimationFrame(() => {
    const el = document.getElementById("msg-" + idx);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      el.classList.add("highlight-flash");
      setTimeout(() => el.classList.remove("highlight-flash"), 1200);
    }
  });
};

window._graphClick = window.focusNode;

// --- Tree navigation helpers ---

function nodeChildren(idx) {
  return treeNodes.filter(n => (n.prefix_idx || "").slice(-4).toLowerCase() === idx);
}

function nodeSiblings(idx) {
  const node = treeNodes.find(n => n.idx.toLowerCase() === idx);
  if (!node) return [];
  const parent = (node.prefix_idx || "").slice(-4).toLowerCase();
  return treeNodes.filter(n => {
    if (n.idx.toLowerCase() === idx) return false;
    return (n.prefix_idx || "").slice(-4).toLowerCase() === parent;
  });
}

function branchChip(node) {
  const idx = node.idx.toLowerCase();
  const isCurrent = idx === (activeNodeIdx || "").toLowerCase();
  let status = "";
  try { status = JSON.parse(node.meta || "{}").status || ""; } catch {}
  const label = (node.title || node.user_content || idx).slice(0, 40);
  const mark = status === "streaming" ? "● " : status === "error" ? "! " : status === "interrupted" ? "‖ " : "";
  return `<button class="branch-chip${isCurrent ? " current" : ""}" title="${esc(node.user_content || "")}" onclick="focusNode('${idx}')">${mark}${esc(label)}</button>`;
}

// --- Actions ---

window.selectConv = async function (convId) {
  try {
    await loadTree(convId);
  } catch {
    await loadConversations();
    if (!conversations.some(c => c.id === convId)) {
      activeConvId = null;
      localStorage.removeItem("activeConv");
      navigateTo("/");
      return;
    }
    return;
  }
  activeConvId = convId;
  localStorage.setItem("activeConv", convId);
  const saved = localStorage.getItem(`focus_${convId}`);
  activeNodeIdx = (saved && treeNodes.some(n => n.idx.toLowerCase() === saved)) ? saved : defaultFocus();
  if (activeNodeIdx) localStorage.setItem(`focus_${convId}`, activeNodeIdx);
  updateUrl();
  renderSidebar();
  renderMessages();
  if (isMobile()) closeSidebar();
};

window.renameConv = async function (convId) {
  const current = conversations.find(c => c.id === convId);
  const title = prompt("重命名会话", current?.title || "");
  if (!title || !title.trim()) return;
  try {
    await post("/conversation/rename", { conv_id: convId, title: title.trim() });
    await loadConversations();
    if (convId === activeConvId) {
      await loadTree(convId);
      renderMessages();
    }
  } catch (err) { alert(err.message); }
};

window.deleteConv = async function (convId) {
  if (!confirm("删除这个会话及其所有分支？不可恢复。")) return;
  try {
    await post("/conversation/delete", { conv_id: convId });
    if (convId === activeConvId) {
      activeConvId = null;
      activeNodeIdx = null;
      treeNodes = [];
      conversation = null;
      localStorage.removeItem("activeConv");
      navigateTo("/");
    }
    await loadConversations();
    renderSidebar();
    renderMessages();
  } catch (err) { alert(err.message); }
};

window.toggleFold = function (idx) {
  const body = document.getElementById("ai-body-" + idx);
  if (!body) return;
  body.classList.toggle("folded");
  const btn = body.parentElement.querySelector(".msg-fold-btn");
  if (btn) btn.textContent = body.classList.contains("folded") ? "展开" : "收起";
};

async function loadTree(convId) {
  const data = await get(`/tree?conv_id=${convId}`);
  if (!data) return;
  conversation = data.conversation;
  treeNodes = data.nodes || [];
}

// --- Messages ---

function renderMessages() {
  const container = document.getElementById("messages");
  const title = document.getElementById("main-header-title");

  if (!activeConvId || !treeNodes.length) {
    title.innerHTML = isMobile() ? '<span class="brand">ToT 🌲</span> 新对话' : "新对话";
    container.innerHTML = `<div class="empty-state"><div class="empty-state-icon">&gt;_</div><div class="empty-state-text">开始新的对话</div></div>`;
    return;
  }

  const focusIdx = (activeNodeIdx || "").toLowerCase();
  let pathNodes = [];

  if (focusIdx) {
    const focusNode = treeNodes.find(n => n.idx.toLowerCase() === focusIdx);
    if (focusNode) {
      const ancestorIdxes = (focusNode.prefix_idx || "").toLowerCase().match(/.{4}/g) || [];
      pathNodes = ancestorIdxes
        .map(hex => treeNodes.find(n => n.idx.toLowerCase() === hex))
        .filter(Boolean);
      pathNodes.push(focusNode);
    }
  } else {
    pathNodes = treeNodes.filter(n => !n.prefix_idx || n.prefix_idx === "");
  }

  pathNodes = pathNodes.filter(n => n.user_content || n.assistant_content);
  const convTitle = conversation?.title || treeNodes[0]?.title || "Chat";
  title.innerHTML = isMobile() ? `<span class="brand">ToT 🌲</span> ${esc(convTitle)}` : esc(convTitle);
  document.title = `${convTitle} · Tree of Threads`;

  if (!pathNodes.length) {
    container.innerHTML = `<div class="empty-state"><div class="empty-state-text">还没有消息</div></div>`;
    return;
  }

  container.innerHTML = pathNodes.map(renderNodeMessage).join("");
  container.scrollTop = container.scrollHeight;
}

function renderNodeMessage(node) {
  const idx = node.idx.toLowerCase();
  let meta = {};
  try { meta = JSON.parse(node.meta || "{}"); } catch {}
  const status = meta.status || "complete";
  const content = node.assistant_content || "";

  const statusBadge =
    status === "streaming" ? '<span class="streaming-indicator">● streaming</span>' :
    status === "interrupted" ? '<span class="msg-status interrupted">已停止</span>' :
    status === "error" ? '<span class="msg-status error">出错了</span>' : "";

  const totalTokens = meta.usage?.total_tokens;
  const usageBadge = totalTokens
    ? `<span class="msg-usage" title="${esc(meta.model_id || "")}">${totalTokens} tok</span>`
    : "";

  const note = (status === "interrupted" || status === "error")
    ? `<div class="msg-note">${status === "error"
        ? esc(meta.error || "generation failed")
        : "生成被中断，已保留当前内容。"}
        <button class="msg-retry-btn" onclick="retryNode('${idx}')">重试</button>
      </div>`
    : "";

  const rendered = content ? renderMarkdown(content) : "";
  const foldBtn = content ? `<span class="msg-fold-btn" onclick="toggleFold('${idx}')">收起</span>` : "";
  const copyBtn = content ? `<span class="msg-fold-btn" onclick="copyMessage('${idx}', this)">复制</span>` : "";

  const children = nodeChildren(idx);
  const siblings = idx === (activeNodeIdx || "").toLowerCase() ? nodeSiblings(idx) : [];
  const chips = (list) => list.slice(0, 10).map(branchChip).join("") +
    (list.length > 10 ? `<span class="branch-more">+${list.length - 10}</span>` : "");

  const childLinks = children.length
    ? `<div class="branch-links"><span class="branch-links-label">分支</span>${chips(children)}</div>`
    : "";
  const siblingLinks = siblings.length
    ? `<div class="branch-links"><span class="branch-links-label">同层</span>${chips(siblings)}</div>`
    : "";

  const userHtml = `<div class="msg msg-user" id="msg-${idx}">
    <div class="msg-content">
      <div class="msg-label">You <button class="msg-del" title="删除这条消息及其子分支" onclick="deleteNode('${idx}')">×</button></div>
      <div class="msg-body">${esc(node.user_content)}</div>
    </div>
  </div>`;

  const aiHtml = `<div class="msg msg-assistant" id="msg-ai-${idx}">
    <div class="msg-content">
      <div class="msg-label">AI ${statusBadge}${usageBadge}</div>
      <div class="msg-body${content ? "" : " empty"}" id="ai-body-${idx}" data-node-idx="${idx}">${rendered}</div>
      ${note}
      ${childLinks}
      ${siblingLinks}
      ${foldBtn}
      ${copyBtn}
    </div>
  </div>`;

  if (status === "streaming") setTimeout(() => connectToStreamingNode(idx), 0);
  return userHtml + aiHtml;
}

// Track which nodes we're already subscribed to.
const streamingConnections = new Set();

async function connectToStreamingNode(nodeIdx) {
  if (streamingConnections.has(nodeIdx) || !activeConvId) return;
  if (!document.getElementById(`ai-body-${nodeIdx}`)) return;

  streamingConnections.add(nodeIdx);
  try {
    const res = await fetch(`${API}/node/stream?conv_id=${activeConvId}&node_idx=${nodeIdx}`);
    if (res.status === 202) {
      streamingConnections.delete(nodeIdx);
      setTimeout(() => connectToStreamingNode(nodeIdx), 600);
      return;
    }
    if (!res.ok) { streamingConnections.delete(nodeIdx); return; }
    await consumeSSE(res, streamHandlers(nodeIdx, ""));
  } catch {
    streamingConnections.delete(nodeIdx);
  }
}

window.retryNode = async function (nodeIdx) {
  if (!activeConvId) return;
  const body = document.getElementById(`ai-body-${nodeIdx}`);
  if (!body) return;
  body.innerHTML = "";
  const wrap = document.getElementById(`msg-ai-${nodeIdx}`);
  if (wrap) {
    wrap.querySelectorAll(".msg-note, .msg-status, .streaming-indicator").forEach(el => el.remove());
    wrap.querySelector(".msg-label")?.insertAdjacentHTML("beforeend", '<span class="streaming-indicator">● streaming</span>');
  }
  currentStreamNodeIdx = nodeIdx;
  setSendingUI(true);

  try {
    const res = await fetch(`${API}/node/retry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: { conv_id: activeConvId, node_idx: nodeIdx, model_id: selectedModelId || undefined } }),
    });
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json.em || `HTTP ${res.status}`);
    }
    await consumeSSE(res, streamHandlers(nodeIdx, ""));
    await refreshAfterStream();
  } catch (err) {
    currentStreamNodeIdx = null;
    if (wrap) wrap.querySelectorAll(".streaming-indicator").forEach(el => el.remove());
    body.innerHTML = `<div class="msg-error"><span>Error: ${esc(err.message)}</span></div>`;
  } finally {
    setSendingUI(false);
  }
};

function streamHandlers(nodeIdx, initialContent) {
  const body = document.getElementById(`ai-body-${nodeIdx}`);
  let content = initialContent || "";
  let framePending = false;

  const paint = () => {
    if (!body) return;
    const container = document.getElementById("messages");
    // Only auto-scroll when the user is already near the bottom; otherwise
    // streaming would yank the page while they read earlier messages.
    const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 120;
    body.innerHTML = renderMarkdown(content);
    body.classList.toggle("empty", !content);
    if (atBottom) container.scrollTop = container.scrollHeight;
  };

  const schedulePaint = () => {
    if (framePending) return;
    framePending = true;
    requestAnimationFrame(() => { framePending = false; paint(); });
  };

  return {
    onReplay(text) {
      content = text || "";
      paint();
    },
    onContent(chunk) {
      content += chunk;
      schedulePaint();
    },
    onError(message) {
      if (!body) return;
      paint();
      const wrap = document.getElementById(`msg-ai-${nodeIdx}`);
      if (wrap) {
        wrap.querySelector(".msg-label").insertAdjacentHTML("beforeend", '<span class="msg-status error">出错了</span>');
        wrap.insertAdjacentHTML("beforeend", `<div class="msg-note">${esc(message)}<button class="msg-retry-btn" onclick="retryNode('${nodeIdx}')">重试</button></div>`);
      }
    },
    onInterrupted() {
      paint();
      const wrap = document.getElementById(`msg-ai-${nodeIdx}`);
      if (wrap) {
        wrap.querySelector(".msg-label").insertAdjacentHTML("beforeend", '<span class="msg-status interrupted">已停止</span>');
        wrap.insertAdjacentHTML("beforeend", `<div class="msg-note">生成被中断，已保留当前内容。<button class="msg-retry-btn" onclick="retryNode('${nodeIdx}')">重试</button></div>`);
      }
    },
    onDone() {
      streamingConnections.delete(nodeIdx);
      paint();
      const wrap = document.getElementById(`msg-ai-${nodeIdx}`);
      if (wrap) {
        const badge = wrap.querySelector(".streaming-indicator");
        if (badge) badge.remove();
      }
      if (currentStreamNodeIdx === nodeIdx) {
        currentStreamNodeIdx = null;
        setSendingUI(false);
      }
    },
  };
}

async function refreshAfterStream() {
  if (!activeConvId) return;
  try {
    await Promise.all([loadTree(activeConvId), loadConversations()]);
    renderSidebar();
    // Re-render so the displayed path matches the server state (needed after branching).
    renderMessages();
  } catch {}
}

// --- Branching from markdown headings ---

document.getElementById("messages").addEventListener("click", (e) => {
  const heading = e.target.closest("h2.branch-heading");
  if (!heading) return;
  const body = heading.closest(".msg-body");
  const nodeIdx = body?.dataset.nodeIdx;
  if (!nodeIdx) return;
  const text = heading.textContent.replace(/^▸\s*/, "").trim();
  window._branch(nodeIdx, text);
});

window._branch = async function (nodeIdx, heading) {
  if (!activeConvId) return;
  const msg = prompt(`深入「${heading}」— 你想问什么？`);
  if (!msg || !msg.trim()) return;
  await sendMessage(msg, { parentIdx: nodeIdx });
};

// --- Send ---

document.getElementById("send").onclick = () => sendMessage();
document.getElementById("input").addEventListener("keydown", (e) => {
  if (e.isComposing) return;
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMessage(); }
});
document.getElementById("input").addEventListener("input", function () {
  this.style.height = "auto";
  this.style.height = Math.min(this.scrollHeight, 120) + "px";
});

function setSendingUI(on) {
  document.getElementById("send").disabled = on;
  const stop = document.getElementById("btn-stop");
  if (stop) stop.style.display = on ? "" : "none";
}

async function sendMessage(textOverride, opts = {}) {
  if (sending) return;
  const input = document.getElementById("input");
  const msg = (typeof textOverride === "string" ? textOverride : input.value).trim();
  if (!msg) return;

  if (typeof textOverride !== "string") {
    input.value = "";
    input.style.height = "auto";
  }

  sending = true;
  setSendingUI(true);

  const convIdBefore = activeConvId;
  const parentIdx = opts.parentIdx !== undefined ? opts.parentIdx : activeNodeIdx;
  const container = document.getElementById("messages");
  const tempId = `tmp-${Date.now()}`;

  container.insertAdjacentHTML("beforeend", `
    <div class="msg msg-user"><div class="msg-content"><div class="msg-label">You</div><div class="msg-body">${esc(msg)}</div></div></div>
    <div class="msg msg-assistant" id="${tempId}"><div class="msg-content"><div class="msg-label">AI <span class="streaming-indicator">● streaming</span></div><div class="msg-body empty"></div></div></div>`);
  container.scrollTop = container.scrollHeight;

  let nodeIdx = null;
  try {
    const res = await fetch(`${API}/send/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        data: {
          conv_id: convIdBefore || undefined,
          message: msg,
          node_idx: parentIdx || undefined,
          model_id: selectedModelId || undefined,
        },
      }),
    });

    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json.em || `HTTP ${res.status}`);
    }

    const newConvId = res.headers.get("X-Conv-Id") || convIdBefore;
    nodeIdx = (res.headers.get("X-Node-Idx") || "").toLowerCase() || null;

    if (!convIdBefore && newConvId) {
      activeConvId = newConvId;
      localStorage.setItem("activeConv", activeConvId);
    }
    if (nodeIdx) {
      activeNodeIdx = nodeIdx;
      localStorage.setItem(`focus_${activeConvId}`, nodeIdx);
      currentStreamNodeIdx = nodeIdx;
      // Turn the optimistic bubbles into real node bubbles.
      const temp = document.getElementById(tempId);
      if (temp) {
        temp.id = `msg-ai-${nodeIdx}`;
        temp.querySelector(".msg-body").id = `ai-body-${nodeIdx}`;
        temp.querySelector(".msg-body").dataset.nodeIdx = nodeIdx;
      }
      const userBubble = temp?.previousElementSibling;
      if (userBubble) userBubble.id = `msg-${nodeIdx}`;
    }
    updateUrl();
    if (!convIdBefore) {
      await Promise.all([loadTree(activeConvId), loadConversations()]);
      renderSidebar();
    }

    await consumeSSE(res, streamHandlers(nodeIdx, ""));

    // Persisted state (status/usage) changed.
    await refreshAfterStream();
  } catch (err) {
    const temp = document.getElementById(tempId) || (nodeIdx && document.getElementById(`msg-ai-${nodeIdx}`));
    if (temp) {
      temp.classList.add("msg-error");
      const body = temp.querySelector(".msg-body");
      if (body) body.innerHTML = `Error: ${esc(err.message)}`;
    }
  } finally {
    sending = false;
    setSendingUI(false);
    input.focus();
  }
}

document.getElementById("btn-stop").onclick = async () => {
  if (!activeConvId || !currentStreamNodeIdx) return;
  try {
    await post("/node/abort", { conv_id: activeConvId, node_idx: currentStreamNodeIdx });
  } catch {}
};

window.copyMessage = async function (nodeIdx, btn) {
  const node = treeNodes.find(n => n.idx.toLowerCase() === nodeIdx);
  if (!node?.assistant_content) return;
  try {
    await navigator.clipboard.writeText(node.assistant_content);
    if (btn) {
      const old = btn.textContent;
      btn.textContent = "已复制";
      setTimeout(() => { btn.textContent = old; }, 1200);
    }
  } catch {
    alert("复制失败，请手动选择文本");
  }
};

window.deleteNode = async function (nodeIdx) {
  if (!activeConvId) return;
  if (!confirm("删除这条消息及其所有子分支？此操作不可恢复。")) return;
  try {
    await post("/node/delete", { conv_id: activeConvId, node_idx: nodeIdx });
    await Promise.all([loadTree(activeConvId), loadConversations()]);
    if (!treeNodes.length) {
      await post("/conversation/delete", { conv_id: activeConvId });
      activeConvId = null;
      activeNodeIdx = null;
      localStorage.removeItem("activeConv");
      await loadConversations();
      navigateTo("/");
      renderSidebar();
      renderMessages();
      return;
    }
    if (!treeNodes.some(n => n.idx.toLowerCase() === (activeNodeIdx || "").toLowerCase())) {
      activeNodeIdx = defaultFocus();
    }
    updateUrl();
    renderSidebar();
    renderMessages();
    if (activeNodeIdx) localStorage.setItem(`focus_${activeConvId}`, activeNodeIdx);
  } catch (err) {
    alert(err.message);
  }
};

// --- Search & keyboard navigation ---

document.getElementById("conv-search").addEventListener("input", (e) => {
  convFilter = e.target.value.trim();
  renderSidebar();
});

document.addEventListener("keydown", (e) => {
  if (!e.altKey || !activeConvId) return;
  if (e.target.closest && e.target.closest("input, textarea, select")) return;
  const idx = (activeNodeIdx || "").toLowerCase();
  const node = treeNodes.find(n => n.idx.toLowerCase() === idx);
  if (!node) return;

  const parent = (node.prefix_idx || "").slice(-4).toLowerCase();
  let target = null;

  if (e.key === "ArrowLeft") {
    target = parent || null;
  } else if (e.key === "ArrowRight") {
    const kids = nodeChildren(idx);
    target = kids.length ? kids[kids.length - 1].idx.toLowerCase() : null;
  } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    const siblings = parent
      ? treeNodes.filter(n => (n.prefix_idx || "").slice(-4).toLowerCase() === parent)
      : treeNodes.filter(n => !n.prefix_idx);
    const pos = siblings.findIndex(n => n.idx.toLowerCase() === idx);
    const next = siblings[pos + (e.key === "ArrowUp" ? -1 : 1)];
    target = next ? next.idx.toLowerCase() : null;
  }

  if (target) {
    e.preventDefault();
    focusNode(target);
  }
});

window.exportConv = async function (convId, nodeIdx) {
  const params = new URLSearchParams({ conv_id: convId });
  if (nodeIdx) params.set("node_idx", nodeIdx);
  try {
    const res = await fetch(`${API}/export?${params.toString()}`);
    if (!res.ok) {
      const json = await res.json().catch(() => ({}));
      throw new Error(json.em || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    let filename = "conversation.md";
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
  } catch (err) {
    alert(err.message);
  }
};

// --- Sidebar toggle ---

const isMobile = () => window.innerWidth <= 768;

function closeSidebar() {
  document.getElementById("sidebar").classList.remove("visible");
  document.getElementById("sidebar-overlay").classList.remove("visible");
}

function setupMobileUI() {
  const mobileBtn = document.getElementById("btn-mobile-menu");
  mobileBtn.style.display = isMobile() ? "" : "none";
  closeSidebar();
}

document.getElementById("btn-mobile-menu").onclick = () => {
  document.getElementById("sidebar").classList.add("visible");
  document.getElementById("sidebar-overlay").classList.add("visible");
};

document.getElementById("sidebar-overlay").onclick = closeSidebar;
document.getElementById("btn-toggle-sidebar").onclick = closeSidebar;
window.addEventListener("resize", setupMobileUI);

// --- New Chat ---

document.getElementById("btn-new-chat").onclick = () => {
  activeConvId = null;
  activeNodeIdx = null;
  treeNodes = [];
  conversation = null;
  localStorage.removeItem("activeConv");
  navigateTo("/");
  renderSidebar();
  renderMessages();
};

function relativeTime(seconds) {
  if (!seconds) return "";
  const diff = Date.now() / 1000 - seconds;
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 7 * 86400) return `${Math.floor(diff / 86400)}d`;
  return new Date(seconds * 1000).toLocaleDateString();
}

function esc(s) {
  const d = document.createElement("div");
  d.textContent = s || "";
  return d.innerHTML;
}

function renderMarkdown(text) {
  let html;
  if (typeof marked !== "undefined") {
    html = marked.parse(text);
  } else {
    html = `<pre style="white-space:pre-wrap">${esc(text)}</pre>`;
  }
  if (window.DOMPurify) html = window.DOMPurify.sanitize(html);
  // Mark ## sections as branch entry points without injecting inline JS.
  return html.replace(/<h2>/g, '<h2 class="branch-heading">');
}

function parseSSEStream(reader, { onContent, onReplay, onError, onInterrupted, onDone }) {
  return new Promise(async (resolve) => {
    const decoder = new TextDecoder();
    let buffer = "";

    const dispatch = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) return false;
      const data = trimmed.slice(5).trim();
      if (data === "[DONE]") { onDone?.(); resolve(); return true; }
      try {
        const parsed = JSON.parse(data);
        if (typeof parsed.replay === "string") onReplay?.(parsed.replay);
        if (typeof parsed.content === "string") onContent?.(parsed.content);
        if (parsed.error) onError?.(parsed.error);
        if (parsed.interrupted) onInterrupted?.();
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
      onError?.(err.message || String(err));
    }
    resolve();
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

// --- Init ---

async function init() {
  if (!await checkSession()) return;
  setupMobileUI();
  await Promise.all([loadConversations(), loadModels()]);

  const route = parseRoute();
  if (route.convId) {
    activeConvId = route.convId;
    localStorage.setItem("activeConv", activeConvId);
    await loadTree(activeConvId);
    activeNodeIdx = route.nodeIdx || defaultFocus();
    if (activeNodeIdx) localStorage.setItem(`focus_${activeConvId}`, activeNodeIdx);
  } else {
    const saved = localStorage.getItem("activeConv");
    if (saved && conversations.some(c => c.id === saved)) {
      activeConvId = saved;
      try {
        await loadTree(saved);
        activeNodeIdx = defaultFocus();
        if (activeNodeIdx) {
          localStorage.setItem(`focus_${saved}`, activeNodeIdx);
          updateUrl();
        }
      } catch {
        activeConvId = null;
        localStorage.removeItem("activeConv");
      }
    }
  }

  renderSidebar();
  renderMessages();
}

init();
