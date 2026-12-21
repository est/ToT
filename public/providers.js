const API = "/api/provider";
const AUTH = "/api/auth";
const THEME_KEY = "tot-theme";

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

function toast(message, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`.trim();
  el.textContent = message;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

async function get(path) {
  const res = await fetch(`${API}${path}`);
  const json = await res.json().catch(() => ({}));
  if (json.em === "unauthorized") { location.href = "/login"; throw new Error("unauthorized"); }
  if (json.em) throw new Error(json.em);
  return json.data;
}

async function post(path, data) {
  const res = await fetch(`${API}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data }),
  });
  const json = await res.json().catch(() => ({}));
  if (json.em === "unauthorized") { location.href = "/login"; throw new Error("unauthorized"); }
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

function applyTheme(mode) {
  if (mode === "system") localStorage.removeItem(THEME_KEY);
  else localStorage.setItem(THEME_KEY, mode);
  document.documentElement.dataset.theme = mode === "system" ? systemTheme() : mode;
  syncThemeOptions();
}

function syncThemeOptions() {
  const mode = themeMode();
  for (const btn of $$("[data-theme-choice]")) {
    btn.setAttribute("aria-checked", btn.dataset.themeChoice === mode ? "true" : "false");
  }
}

matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  if (themeMode() === "system") applyTheme("system");
});

/* ------------------------------------------------------------------ state */

let providers = [];
let probeData = null;
let availableModels = [];
let selectedModels = new Set();
let addModelBaseUrl = "";
let currentSection = "providers";

/* --------------------------------------------------------------- sections */

const SECTION_META = {
  providers: { title: "供应商与模型", sub: "每个账号独立配置，互相不可见；API Key 只保存在服务端。" },
  appearance: { title: "外观", sub: "默认跟随系统，选择只保存在当前浏览器。" },
  account: { title: "账户", sub: "Passkey 登录与会话管理。" },
};

function showSection(name) {
  currentSection = name;
  for (const btn of $$(".nav-item")) {
    const active = btn.dataset.section === name;
    btn.classList.toggle("active", active);
    if (active) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  }
  for (const section of ["providers", "appearance", "account"]) {
    $(`#section-${section}`).hidden = section !== name;
  }
  const meta = SECTION_META[name];
  $("#settings-title").textContent = meta.title;
  $("#settings-sub").textContent = meta.sub;
  $("#btn-add-provider").hidden = name !== "providers";
  if (name === "account") loadAccount();
  history.replaceState(null, "", name === "providers" ? "/settings" : `/settings#${name}`);
}

/* ----------------------------------------------------------------- account */

async function loadAccount() {
  try {
    const res = await fetch(`${AUTH}/me`);
    const json = await res.json();
    if (json.em === "unauthorized") { location.href = "/login"; return; }
    const user = json.data;
    $("#account-email").textContent = user.email;
    $("#account-note").textContent = "Passkey 登录 · 会话 30 天";
    $("#account-avatar").textContent = (user.email[0] || "?").toUpperCase();
  } catch {
    $("#account-email").textContent = "无法加载账户信息";
  }
}

$("#btn-logout").addEventListener("click", async () => {
  try {
    await fetch(`${AUTH}/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data: {} }),
    });
  } catch {}
  location.href = "/login";
});

/* --------------------------------------------------------------- providers */

async function loadProviders() {
  try {
    providers = await get("/list");
  } catch (err) {
    if (err.message !== "unauthorized") toast(err.message, "error");
    providers = [];
  }
  renderProviders();
}

function providerHasKey(p) {
  return p.models.some((m) => m.has_key);
}

function renderProviders() {
  const container = $("#provider-content");
  if (!providers.length) {
    container.innerHTML = `<div class="settings-empty">
      <p>还没有配置 AI 供应商。</p>
      <p style="margin-top:6px">添加一个 OpenAI 兼容的 API 地址，就能开始聊天。</p>
      <button class="btn btn-primary" id="btn-add-provider-empty" style="margin-top:16px">${icon("plus", "icon-sm")} 添加供应商</button>
    </div>`;
    $("#btn-add-provider-empty")?.addEventListener("click", openAddProvider);
    return;
  }

  container.innerHTML = providers.map((p) => {
    const keyBadge = providerHasKey(p)
      ? `<span class="model-badge">Key 已保存</span>`
      : `<span class="model-display">无 Key</span>`;
    return `<div class="provider-card">
      <div class="provider-card-header">
        <div style="min-width:0">
          <div class="provider-card-name">${esc(p.provider_name)} ${keyBadge}</div>
          <div class="provider-card-url">${esc(p.base_url)}${esc(p.endpoint)}</div>
        </div>
        <div class="provider-card-actions">
          <button class="btn btn-ghost btn-sm" data-edit-provider="${esc(p.base_url)}">重命名</button>
          <button class="btn btn-ghost btn-sm" data-delete-provider="${esc(p.base_url)}">删除</button>
        </div>
      </div>
      <div class="provider-card-models">
        ${p.models.map((m) => `<div class="model-row">
          <span class="model-id">${esc(m.model_id)}</span>
          ${m.display_name ? `<span class="model-display">${esc(m.display_name)}</span>` : ""}
          ${m.is_default ? `<span class="model-badge">默认</span>` : ""}
          <button class="model-del" data-delete-model="${esc(m.model_id)}" data-base="${esc(p.base_url)}" title="删除模型" aria-label="删除模型">${icon("trash", "icon-sm")}</button>
        </div>`).join("")}
        <button class="btn-add-model-row" data-add-model="${esc(p.base_url)}" data-provider-name="${esc(p.provider_name)}">＋ 添加模型</button>
      </div>
    </div>`;
  }).join("");
}

$("#provider-content").addEventListener("click", (e) => {
  const edit = e.target.closest("[data-edit-provider]");
  if (edit) { renameProvider(edit.dataset.editProvider); return; }
  const del = e.target.closest("[data-delete-provider]");
  if (del) { deleteProvider(del.dataset.deleteProvider); return; }
  const delModel = e.target.closest("[data-delete-model]");
  if (delModel) { deleteModel(delModel.dataset.base, delModel.dataset.deleteModel); return; }
  const addModel = e.target.closest("[data-add-model]");
  if (addModel) { openAddModel(addModel.dataset.addModel, addModel.dataset.providerName); return; }
});

async function renameProvider(baseUrl) {
  const p = providers.find((x) => x.base_url === baseUrl);
  const name = prompt("供应商名称", p?.provider_name || "");
  if (!name || !name.trim() || name === (p?.provider_name || "")) return;
  try {
    await post("/update", { base_url: baseUrl, provider_name: name.trim() });
    await loadProviders();
    toast("已重命名");
  } catch (err) { toast(err.message, "error"); }
}

async function deleteProvider(baseUrl) {
  if (!confirm("删除该供应商及其所有模型？")) return;
  try {
    await post("/delete", { base_url: baseUrl });
    await loadProviders();
    toast("已删除供应商");
  } catch (err) { toast(err.message, "error"); }
}

async function deleteModel(baseUrl, modelId) {
  try {
    await post("/model/delete", { base_url: baseUrl, model_id: modelId });
    await loadProviders();
    toast("已删除模型");
  } catch (err) { toast(err.message, "error"); }
}

/* --------------------------------------------------------- add provider */

const dialogAdd = $("#dialog-add-provider");
const formProbe = $("#form-probe");
const formConfirm = $("#form-confirm");

function openAddProvider() {
  formProbe.reset();
  formConfirm.style.display = "none";
  formProbe.style.display = "";
  $("#probe-status").textContent = "";
  $("#probe-status").className = "probe-status";
  probeData = null;
  dialogAdd.showModal();
}

$("#btn-add-provider").addEventListener("click", openAddProvider);
$("#btn-cancel").addEventListener("click", () => dialogAdd.close());

formProbe.addEventListener("submit", async (e) => {
  e.preventDefault();
  const url = $("#input-url").value;
  const key = $("#input-key").value;
  const status = $("#probe-status");

  status.textContent = "探测中…";
  status.className = "probe-status";

  try {
    probeData = await post("/probe", { url, api_key: key || undefined });
    $("#confirm-name").value = probeData.name;
    $("#confirm-base-url").value = probeData.base_url;
    $("#confirm-endpoint").value = probeData.endpoint;
    $("#confirm-key").value = key;

    availableModels = probeData.models || [];
    selectedModels = new Set(availableModels);
    renderModelCheckboxes();

    formProbe.style.display = "none";
    formConfirm.style.display = "";
    if (!probeData.probe_ok) {
      toast("没有探测到模型列表，请手动输入模型名", "error");
    }
  } catch (err) {
    status.textContent = `探测失败：${err.message}`;
    status.className = "probe-status err";
  }
});

$("#btn-back").addEventListener("click", () => {
  formConfirm.style.display = "none";
  formProbe.style.display = "";
});

function renderModelCheckboxes() {
  const container = $("#model-checkboxes");
  const list = [...new Set([...availableModels, ...selectedModels])];
  container.innerHTML = list.map((m) => `
    <label class="model-check">
      <input type="checkbox" value="${esc(m)}" ${selectedModels.has(m) ? "checked" : ""}>
      <span>${esc(m)}</span>
    </label>`).join("") || `<p class="hint">没有探测到模型，请在下方手动输入。</p>`;

  for (const cb of $$("input[type=checkbox]", container)) {
    cb.addEventListener("change", () => {
      if (cb.checked) selectedModels.add(cb.value);
      else selectedModels.delete(cb.value);
    });
  }
}

$("#btn-add-model").addEventListener("click", () => {
  const input = $("#input-manual-model");
  const id = input.value.trim();
  if (!id) return;
  selectedModels.add(id);
  input.value = "";
  renderModelCheckboxes();
});

formConfirm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const models = [...selectedModels].map((id) => ({ model_id: id }));
  if (!models.length) { toast("至少选择一个模型", "error"); return; }

  try {
    await post("/create", {
      provider_name: $("#confirm-name").value,
      base_url: $("#confirm-base-url").value,
      endpoint: $("#confirm-endpoint").value,
      api_format: probeData?.api_format || "openai",
      api_key: $("#confirm-key").value || undefined,
      models,
    });
    dialogAdd.close();
    await loadProviders();
    toast("已保存供应商");
  } catch (err) {
    toast(err.message, "error");
  }
});

/* -------------------------------------------------------------- add model */

const dialogModel = $("#dialog-add-model");
const formAddModel = $("#form-add-model");
let addModelProviderName = "";

function openAddModel(baseUrl, providerName) {
  addModelBaseUrl = baseUrl;
  addModelProviderName = providerName || "";
  $("#add-model-provider").textContent = addModelProviderName;
  $("#input-model-id").value = "";
  $("#input-model-display").value = "";
  $("#probe-models-section").style.display = "none";
  $("#probe-model-checkboxes").innerHTML = "";
  dialogModel.showModal();
  setTimeout(() => $("#input-model-id").focus(), 0);
}

$("#btn-cancel-model").addEventListener("click", () => dialogModel.close());

$("#btn-probe-model").addEventListener("click", async () => {
  const p = providers.find((x) => x.base_url === addModelBaseUrl);
  if (!p) return;
  const key = prompt("重新探测需要 API Key（留空则不发送）", "");
  try {
    const result = await post("/probe", {
      url: p.base_url + p.endpoint,
      api_key: key || undefined,
    });
    if (result.models?.length) {
      $("#probe-models-section").style.display = "";
      $("#probe-model-checkboxes").innerHTML = result.models.map((m) => `
        <label class="model-check">
          <input type="checkbox" value="${esc(m)}" data-model-pick>
          <span>${esc(m)}</span>
        </label>`).join("");
    } else {
      toast("没有探测到模型", "error");
    }
  } catch (err) {
    toast(`探测失败：${err.message}`, "error");
  }
});

formAddModel.addEventListener("submit", async (e) => {
  e.preventDefault();
  const picked = [...$$("[data-model-pick]:checked")].map((cb) => ({ model_id: cb.value }));
  const manualId = $("#input-model-id").value.trim();
  if (manualId && !picked.some((m) => m.model_id === manualId)) {
    picked.push({
      model_id: manualId,
      display_name: $("#input-model-display").value || undefined,
    });
  }
  if (!picked.length) { toast("输入或选择至少一个模型", "error"); return; }

  try {
    for (const model of picked) {
      await post("/model/add", { base_url: addModelBaseUrl, ...model });
    }
    dialogModel.close();
    await loadProviders();
    toast("已添加模型");
  } catch (err) {
    toast(err.message, "error");
  }
});

/* ------------------------------------------------------------------- init */

function initNav() {
  for (const btn of $$(".nav-item")) {
    btn.addEventListener("click", () => showSection(btn.dataset.section));
  }
  for (const btn of $$("[data-theme-choice]")) {
    btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
  }
  syncThemeOptions();

  const hash = location.hash.replace("#", "");
  showSection(SECTION_META[hash] ? hash : "providers");
}

async function init() {
  initNav();
  await loadProviders();
}

init();
