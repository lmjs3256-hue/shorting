const state = {
  busy: false,
  page: "trade",
  status: null,
  positions: null,
  action: "open",
  side: "short",
  spot: 0,
  linking: false,
  panelHidden: false,
  opens: [],
  closes: [],
  history: [],
  markets: [],
  marketRules: null,
  marketSort: { key: "short_room_tao", dir: "desc" },
  closeScan: null,
  network: "finney",
  openSort: { key: "proceeds_tao", dir: "desc" },
  closeSort: { key: "block", dir: "desc" },
};

let orderDoc = document;
let orderWindow = null;
let orderWindowWatch = null;
const ORDER_WINDOW_BOUNDS_KEY = "lend.orderWindowBounds";
const ORDER_WINDOW_DEFAULTS = { width: 400, height: 760 };
const $ = (id) => orderDoc.getElementById(id) || document.getElementById(id);

function loadOrderWindowBounds() {
  const screenW = Number(window.screen?.availWidth) || Number(window.screen?.width) || 1920;
  const screenH = Number(window.screen?.availHeight) || Number(window.screen?.height) || 1080;
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(ORDER_WINDOW_BOUNDS_KEY) || "null"); } catch { /* 用默认 */ }
  const width = Math.min(Math.max(Number(raw?.width) || ORDER_WINDOW_DEFAULTS.width, 280), screenW);
  const height = Math.min(Math.max(Number(raw?.height) || ORDER_WINDOW_DEFAULTS.height, 320), screenH);
  let left = Number(raw?.left);
  let top = Number(raw?.top);
  if (!Number.isFinite(left) || !Number.isFinite(top)) return { width, height, left: null, top: null };
  left = Math.min(Math.max(Math.round(left), 0), Math.max(0, screenW - 80));
  top = Math.min(Math.max(Math.round(top), 0), Math.max(0, screenH - 80));
  return { width, height, left, top };
}

function saveOrderWindowBounds(win = orderWindow) {
  if (!win || win.closed) return;
  const width = Number(win.outerWidth || win.innerWidth);
  const height = Number(win.outerHeight || win.innerHeight);
  const left = Number(win.screenX ?? win.screenLeft);
  const top = Number(win.screenY ?? win.screenTop);
  if (![width, height, left, top].every(Number.isFinite)) return;
  if (width < 80 || height < 80) return;
  try {
    localStorage.setItem(ORDER_WINDOW_BOUNDS_KEY, JSON.stringify({
      width: Math.round(width), height: Math.round(height), left: Math.round(left), top: Math.round(top),
    }));
  } catch { /* 无存储时仍可用 */ }
}

function orderWindowFeatures(bounds = loadOrderWindowBounds()) {
  const parts = [
    "popup=yes",
    `width=${Math.round(bounds.width)}`,
    `height=${Math.round(bounds.height)}`,
    "resizable=yes",
    "scrollbars=yes",
  ];
  if (bounds.left != null && bounds.top != null) {
    parts.push(`left=${Math.round(bounds.left)}`, `top=${Math.round(bounds.top)}`);
  }
  return parts.join(",");
}

function applyOrderWindowBounds(win, bounds = loadOrderWindowBounds()) {
  if (!win || win.closed) return;
  try {
    if (bounds.left != null && bounds.top != null) win.moveTo(Math.round(bounds.left), Math.round(bounds.top));
  } catch { /* 部分浏览器禁止 moveTo */ }
  try {
    win.resizeTo(Math.round(bounds.width), Math.round(bounds.height));
  } catch { /* 忽略 */ }
}

function watchOrderWindow(win) {
  if (orderWindowWatch) {
    clearInterval(orderWindowWatch);
    orderWindowWatch = null;
  }
  if (!win) return;
  orderWindowWatch = setInterval(() => {
    if (!orderWindow || orderWindow.closed || orderWindow !== win) {
      clearInterval(orderWindowWatch);
      orderWindowWatch = null;
      return;
    }
    saveOrderWindowBounds(win);
  }, 1000);
}

function escapeHtml(text) {
  return String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function tao(value, precision = 6) {
  if (value === null || value === undefined || value === "") return "—";
  const number = Number(value);
  if (!Number.isFinite(number)) return escapeHtml(value);
  return number.toLocaleString("zh-CN", { maximumFractionDigits: precision });
}

function tao5(value) {
  if (value === null || value === undefined || value === "") return "—";
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return number.toLocaleString("zh-CN", { minimumFractionDigits: 5, maximumFractionDigits: 5 });
}

function tao2(value) {
  if (value === null || value === undefined || value === "") return "—";
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return number.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function compactAlpha(value, precision = 6) {
  if (value === null || value === undefined || value === "") return "—";
  const number = Number(value);
  if (!Number.isFinite(number)) return escapeHtml(value);
  const abs = Math.abs(number);
  const thousands = Number((abs / 1000).toFixed(2));
  if (abs >= 10000 || (abs >= 1000 && thousands >= 10)) {
    return `${(number / 10000).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}W`;
  }
  if (abs >= 1000) {
    return `${(number / 1000).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}K`;
  }
  return tao(value, precision);
}

function compactAlphaCell(value, precision = 6) {
  const full = tao(value, precision);
  if (full === "—") return "—";
  const shown = compactAlpha(value, precision);
  if (shown === full) return `${shown} α`;
  return `<span title="${escapeHtml(full)} α">${shown} α</span>`;
}

function sizeText(number) {
  if (!Number.isFinite(number)) return "";
  const rounded = Math.round(number * 1e6) / 1e6;
  return String(rounded);
}

function subnetLabel(netuid, name) {
  const title = (name || "").trim();
  return title ? `${netuid} · ${escapeHtml(title)}` : String(netuid);
}

function subnetPick(netuid, name = "") {
  const id = Number(netuid);
  const label = name ? subnetLabel(id, name) : `SN${id}`;
  const selected = Number(orderNetuid().value) === id ? " is-selected" : "";
  return `<button type="button" class="subnet-pick${selected}" data-pick-netuid="${id}"
    title="${label} · 带入开仓面板">${label}</button>`;
}

function shortAddress(address) {
  if (!address || address.length < 8) return address || "";
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function addressButton(row) {
  const address = String(row.coldkey || "").trim();
  if (!/^[a-zA-Z0-9]+$/.test(address)) return "—";
  return `<button type="button" class="copy record-copy" data-copy="${address}" title="复制完整地址">
    ${row.mine ? "我的 " : ""}${shortAddress(address)}<span>复制</span></button>`;
}

async function copyAddress(address) {
  try {
    await navigator.clipboard.writeText(address);
    return true;
  } catch {
    // 非安全上下文或剪贴板接口不可用时，尝试浏览器的选区复制。
    const previous = document.activeElement;
    const field = document.createElement("textarea");
    field.value = address;
    field.readOnly = true;
    field.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
    document.body.append(field);
    try {
      field.select();
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      field.remove();
      previous?.focus({ preventScroll: true });
    }
  }
}

let copyTimer;
function showCopyResult(address, ok) {
  const notice = $("copy-notice");
  clearTimeout(copyTimer);
  notice.classList.toggle("bad", !ok);
  notice.textContent = ok ? `已复制完整地址 ${shortAddress(address)}` : "复制失败，请允许浏览器访问剪贴板后重试。";
  notice.hidden = false;
  copyTimer = setTimeout(() => { notice.hidden = true; }, ok ? 1800 : 4000);
}

function cls(value) {
  const number = Number(value);
  if (number > 0) return "up";
  if (number < 0) return "down";
  return "";
}

function duration(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  if (days > 0) return hours > 0 ? `${days} 天 ${hours} 小时` : `${days * 24} 小时`;
  const minutes = Math.floor((total % 3600) / 60);
  return `${hours} 小时 ${minutes} 分`;
}

async function api(path, options = {}) {
  const { timeoutMs = 0, ...fetchOptions } = options;
  const wait = Number(timeoutMs || 0);
  const controller = wait > 0 ? new AbortController() : null;
  const timer = controller
    ? window.setTimeout(() => controller.abort(), wait)
    : null;
  try {
    const response = await fetch(path, {
      ...fetchOptions,
      signal: controller ? controller.signal : fetchOptions.signal,
    });
    const text = await response.text();
    let body = {};
    if (text) body = JSON.parse(text);
    if (!response.ok) {
      const detail = body.detail || body.message || response.statusText;
      const message = typeof detail === "string" ? detail : JSON.stringify(detail);
      const busy = response.status === 429 || /rpc work limit exceeded|http 429|too many requests/i.test(message);
      const error = new Error(!busy ? message : path.endsWith("/submit")
        ? "节点限流，交易结果待核实。请先查仓位和链上记录，不要重复提交。"
        : "节点繁忙，请稍后重试。");
      error.status = busy ? 429 : response.status;
      error.retryAfter = Number(response.headers?.get("Retry-After")) || 0;
      throw error;
    }
    return body;
  } catch (error) {
    if (error && error.name === "AbortError") {
      throw new Error(`请求超时（${Math.round(wait / 1000)} 秒）。服务可能卡住，请用桌面快捷方式重开后再试。`);
    }
    // fetch 网络层失败（服务停了 / 端口不通）会抛 TypeError，原始信息是英文的 Failed to fetch。
    if (error instanceof TypeError) {
      throw new Error("连不上本机服务（Failed to fetch）。请确认桌面「做空借贷」还在运行；停了就重新双击启动，再刷新页面。");
    }
    throw error;
  } finally {
    if (timer != null) window.clearTimeout(timer);
  }
}

// 授权只存在当前页面内存里，不放入 DOM、URL、浏览器存储或报价。
const signing = (() => {
  const dialog = $("unlock-dialog");
  const input = $("unlock-password");
  const note = $("wallet-note");
  let lease = null;
  let target = null;
  let unlocking = false;
  let clock = null;

  function clear() {
    lease = null;
    clearInterval(clock);
    clock = null;
  }

  function render() {
    const status = state.status;
    if (!status) return;
    if (lease && (Date.now() >= lease.until || !matchesWallet(lease))) clear();
    const encrypted = status.wallet_encrypted === true;
    $("wallet-unlock").hidden = !encrypted || !!lease;
    $("wallet-lock").hidden = !lease;
    note.className = "hint";
    if (lease) {
      const seconds = Math.ceil((lease.until - Date.now()) / 1000);
      note.textContent = `${lease.once ? "仅下一笔" : "已解锁"} · ${duration(seconds)}后锁定`;
      note.classList.add("unlocked");
    } else if (encrypted) {
      note.textContent = "已锁定 · 可查仓、看报价。交易前请解锁。";
    } else {
      note.classList.add("warning");
      note.textContent = status.signing_available === false ? "本机缺少可读的签名文件。"
        : status.wallet_encrypted === false ? "本机钱包未加密，无法定时锁定。"
        : "请重启桌面「做空借贷」加载交易解锁功能。";
    }
  }

  function headers() {
    return lease ? { Authorization: `Bearer ${lease.token}` } : {};
  }

  async function lock() {
    if (!lease) return;
    const auth = headers();
    clear();
    render();
    try {
      await api("/api/wallets/lock", {
        method: "POST", headers: { ...auth, "Content-Type": "application/json" },
        body: "{}", keepalive: true, timeoutMs: 5000,
      });
    } catch {
      note.className = "hint warning";
      note.textContent = "本页授权已清除，未确认服务锁定。可重启借贷台清除内存。";
    }
  }

  function open() {
    if (dialog.open || unlocking || !state.status || !matchesWallet(state.status)) return;
    const { wallet, address, network } = state.status;
    target = { wallet, address, network };
    $("unlock-target").textContent = `${network === "finney" ? "主网" : "测试网"} · ${wallet} · ${shortAddress(address)}`;
    $("unlock-error").textContent = "";
    input.value = "";
    try { window.focus(); } catch { /* 解锁在主页面输入 */ }
    dialog.showModal();
    input.focus();
  }

  function ready() {
    render();
    if (!state.status || !matchesWallet(state.status) || state.status.signing_available !== true) {
      const message = !state.status || !matchesWallet(state.status)
        ? "请等钱包加载完成后重新核对。" : note.textContent;
      if ($("mine-dialog").open) $("mine-details").textContent = message;
      else if (quick.quote) quickInfo(message, "bad");
      else say(message, "bad");
      return false;
    }
    if (lease || state.status.wallet_encrypted === false) return true;
    open();
    return false;
  }

  $("wallet-unlock").addEventListener("click", open);
  $("wallet-lock").addEventListener("click", lock);
  $("unlock-cancel").addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", (event) => { if (unlocking) event.preventDefault(); });
  dialog.addEventListener("close", () => { input.value = ""; target = null; });
  window.addEventListener("pagehide", () => {
    input.value = "";
    if (dialog.open) dialog.close();
    lock();
  });
  $("unlock-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (unlocking || !target || !input.value) return;
    if (!matchesWallet(target)) {
      input.value = "";
      $("unlock-error").textContent = "钱包或网络已变更，请关闭窗口重新核对。";
      return;
    }
    const scope = target;
    const minutes = Number($("unlock-minutes").value);
    unlocking = true;
    $("unlock-submit").disabled = $("unlock-cancel").disabled = input.disabled = $("unlock-minutes").disabled = true;
    $("unlock-submit").textContent = "正在解锁…";
    $("unlock-error").textContent = "";
    try {
      const pending = api("/api/wallets/unlock", {
        method: "POST", headers: { "Content-Type": "application/json" }, timeoutMs: 30000,
        body: JSON.stringify({ name: scope.wallet, address: scope.address, network: scope.network, minutes, password: input.value }),
      });
      input.value = "";
      const result = await pending;
      refreshGen++;
      clear();
      lease = { ...scope, token: result.token, once: result.once, until: Date.now() + result.seconds * 1000 };
      if (!matchesWallet(scope) || !dialog.open) {
        await lock();
        throw new Error("钱包或网络已变更，请重新解锁。");
      }
      dialog.close();
      clock = setInterval(render, 1000);
      render();
      if (!$("mine-dialog").open) say("已解锁，尚未提交交易。请核对报价后确认。", "good");
    } catch (error) {
      $("unlock-error").textContent = error.status === 404 ? "请重启桌面「做空借贷」加载新功能。" : error.message;
    } finally {
      input.value = "";
      unlocking = false;
      $("unlock-submit").disabled = $("unlock-cancel").disabled = input.disabled = $("unlock-minutes").disabled = false;
      $("unlock-submit").textContent = "仅解锁，不下单";
      if (dialog.open) input.focus();
    }
  });

  return {
    render, ready, headers, lock, clear,
    sync(sent, status) {
      if (lease && sent.Authorization === headers().Authorization && !status.signing_ready) clear();
    },
    consumed() { if (lease?.once) lock(); },
  };
})();

function showPage(name) {
  if (state.busy) return;
  const changed = state.page !== name;
  if (changed) {
    refreshGen++;
    rpcNote("");
    state.page = name;
    renderOrderMode();
  }
  const leavingMine = mineVisible() && name !== "mine";
  if (leavingMine) clearMine();
  document.querySelectorAll("[data-page]").forEach((section) => {
    section.hidden = section.dataset.page !== name;
    if (section.hidden && recordLoads.has(section.dataset.page)) resetRecords(section.dataset.page);
  });
  document.querySelectorAll("[data-nav]").forEach((button) => {
    button.classList.toggle("is-on", button.dataset.nav === name);
  });
  if (recordPaths[name]) loadRecords(name);
  else if (changed) refresh();
}

let refreshGen = 0;
let refreshing = null;
let nextPoll = 0;
const pollMs = { trade: 8000, mine: 8000, opens: 24000, closes: 16000, subnets: 48000, history: 16000 };

function rpcNote(text) {
  $("rpc-note").textContent = text;
  $("rpc-note").hidden = !text;
}

function backgroundError(error) {
  if (error.status === 429) {
    nextPoll = Date.now() + 1000 * Math.max(8, error.retryAfter || 0);
    return "节点繁忙，数据暂未更新，稍后自动重查。";
  }
  if (error.status === 504 || error.message.startsWith("请求超时")) {
    return "查询超时，数据暂未更新，稍后自动重查。";
  }
  return `后台刷新失败：${error.message}`;
}

const recordPaths = {
  mine: "/api/my-shorts", opens: "/api/open-shorts", closes: "/api/closes", subnets: "/api/markets",
};
const recordLoads = new Map();

function setRefreshBusy(page, busy) {
  const button = $(`${page}-refresh`);
  button.disabled = busy || state.busy;
  button.setAttribute("aria-busy", String(busy));
  button.textContent = busy ? "刷新中" : "刷新";
}

function resetRecords(page) {
  recordLoads.delete(page);
  setRefreshBusy(page, false);
  $(`${page}-update`).textContent = "";
}

async function loadRecords(page, manual = false) {
  if (state.busy || document.querySelector(`[data-page=${page}]`).hidden) return;
  if (page === "mine" && $("mine-dialog").open) return;
  // 自动轮询不打断慢查询。手动刷新可取代在途的轮询，只渲染最新请求的结果。
  const previous = recordLoads.get(page);
  if (previous && (!manual || previous.manual)) return;
  const request = { manual, network: state.network };
  nextPoll = Date.now() + pollMs[page];
  recordLoads.set(page, request);
  const info = $(`${page}-update`);
  if (manual) setRefreshBusy(page, true);
  if (manual || !info.textContent) {
    info.dataset.state = "loading";
    info.textContent = "正在获取最新记录…";
  }
  try {
    const path = page === "subnets" && manual ? "/api/markets?refresh=true" : recordPaths[page];
    const data = await api(path, {
      cache: "no-store", timeoutMs: page === "mine" ? 23000 : 45000,
    });
    if (recordLoads.get(page) !== request) return;
    if (data.network !== request.network || data.network !== state.network) {
      throw new Error("网络已变更，请重新刷新。");
    }
    if (page === "mine") {
      if (!matchesWallet(data)) throw new Error("钱包已变更，请重新选择。");
      mine.data = data;
      renderMine();
      if (state.action === "close") {
        preferCloseNetuid();
        renderCloseTargets();
      }
    } else if (page === "opens") {
      state.opens = data.rows;
      renderOpens();
    } else if (page === "subnets") {
      state.markets = data.rows;
      state.marketRules = data.rules;
      if (filters.subnets.addr.value.trim()) loadMarketOwners();
      else marketOwners = ownerRequest = null;
      renderMarkets();
    } else {
      state.closes = data.rows;
      state.closeScan = data;
      renderCloses();
    }
    const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    info.dataset.state = manual ? "done" : "updated";
    info.textContent = `${manual ? "✓ 已刷新" : "更新于"} ${time}`;
  } catch (error) {
    if (recordLoads.get(page) !== request) return;
    if (page === "mine") clearMine({ keepMessage: true });
    const text = error.message === "Not Found" ? "请重启桌面「做空借贷」加载新功能。" : backgroundError(error);
    info.dataset.state = "error";
    info.textContent = text;
  } finally {
    if (recordLoads.get(page) === request) {
      recordLoads.delete(page);
      if (manual) setRefreshBusy(page, false);
    }
  }
}

for (const page of Object.keys(recordPaths)) {
  $(`${page}-refresh`).addEventListener("click", () => loadRecords(page, true));
}

function createPager(id, render) {
  const bar = $(`${id}-pager`);
  const storageKey = `lend.pageSize.${id}`;
  const sizes = [10, 50, 100];
  let size = 10;
  let page = 1;
  let pages = 1;
  try {
    const saved = Number(localStorage.getItem(storageKey));
    if (sizes.includes(saved)) size = saved;
  } catch { /* 禁用本地存储时使用会话内设置。 */ }

  bar.innerHTML = `
    <span class="page-count"></span>
    <label>每页<select>${sizes.map((n) => `<option value="${n}">${n}</option>`).join("")}</select>条</label>
    <button type="button" data-step="first">首页</button>
    <button type="button" data-step="prev">上一页</button>
    <span class="page-current"></span>
    <button type="button" data-step="next">下一页</button>
    <button type="button" data-step="last">末页</button>`;
  const select = bar.querySelector("select");
  select.value = String(size);
  select.addEventListener("change", () => {
    size = Number(select.value);
    try { localStorage.setItem(storageKey, String(size)); } catch { /* 仍可翻页 */ }
    page = 1;
    render();
  });
  bar.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-step]");
    if (!button || button.disabled) return;
    page = { first: 1, prev: page - 1, next: page + 1, last: pages }[button.dataset.step];
    render();
  });

  return {
    reset() { page = 1; },
    clear() { page = 1; bar.hidden = true; },
    slice(rows, total) {
      pages = Math.max(1, Math.ceil(rows.length / size));
      page = Math.min(page, pages);
      const start = (page - 1) * size;
      const end = Math.min(rows.length, start + size);
      const count = rows.length === total ? `共 ${total} 条` : `筛选 ${rows.length} 条 / 共 ${total} 条`;
      bar.hidden = false;
      bar.querySelector(".page-count").textContent = count + (end ? ` · 第 ${start + 1}–${end} 条` : "");
      bar.querySelector(".page-current").textContent = `${page} / ${pages} 页`;
      bar.querySelectorAll("button").forEach((button) => {
        button.disabled = ["first", "prev"].includes(button.dataset.step) ? page === 1 : page === pages;
      });
      return rows.slice(start, end).map((row, i) => ({ row, number: start + i + 1 }));
    },
  };
}

const openPager = createPager("opens", renderOpens);
const closePager = createPager("closes", renderCloses);
const mineOpenPager = createPager("mine-open", renderMine);
const mineClosedPager = createPager("mine-closed", renderMine);
const marketPager = createPager("subnets", renderMarkets);

const sideNames = { short: "做空", long: "做多", borrow: "借贷" };
const filters = {};
function initFilters() {
  const renders = { trade: renderPositions, mine: renderMine, opens: renderOpens,
    closes: renderCloses, subnets: renderMarkets, history: renderHistory };
  const pagers = { mine: [mineOpenPager, mineClosedPager], opens: [openPager],
    closes: [closePager], subnets: [marketPager] };
  for (const bar of document.querySelectorAll("[data-filters]")) {
    const page = bar.dataset.filters;
    const prefix = { opens: "filter", closes: "close-filter" }[page] || `${page}-filter`;
    const subnetId = { mine: "mine-filter", subnets: "filter" }[page] || `${prefix}-netuid`;
    bar.innerHTML = `
      <label class="filter-field">方向<select id="${prefix}-side" aria-label="筛选方向">
        <option value="">全部</option><option value="long">做多</option>
        <option value="short">做空</option><option value="borrow">借贷</option>
      </select></label>
      <label class="filter-field">子网<input id="${subnetId}" type="text" autocomplete="off"
        placeholder="${page === "subnets" ? "编号或名称" : "编号"}"></label>
      <label class="filter-field">${page === "subnets" ? "持仓地址" : "地址"}<input id="${prefix}-addr"
        type="text" autocomplete="off" spellcheck="false" placeholder="尾号或全文"></label>
      <button type="button" class="ghost">重置</button>`;
    const side = $(`${prefix}-side`), net = $(subnetId), addr = $(`${prefix}-addr`);
    const reset = () => {
      side.value = net.value = addr.value = "";
      for (const pager of pagers[page] || []) pager.reset();
    };
    filters[page] = { side, net, addr, reset };
    const update = () => {
      for (const pager of pagers[page] || []) pager.reset();
      if (page === "subnets" && addr.value.trim() && !marketOwners && !ownerRequest) loadMarketOwners();
      renders[page]();
    };
    side.addEventListener("change", () => {
      if (page === "subnets") {
        state.marketSort = { key: side.value && side.value !== "short" ? "long_room_tao" : "short_room_tao", dir: "desc" };
      }
      update();
    });
    net.addEventListener("input", update);
    addr.addEventListener("input", update);
    bar.querySelector("button").addEventListener("click", () => { reset(); update(); });
  }
}

function filterFor(page) {
  const fields = filters[page];
  const side = fields.side.value;
  const net = fields.net.value.trim().toLowerCase();
  const addr = fields.addr.value.trim();
  const subnet = (row) => !net || (/^(sn)?\d+$/.test(net)
    ? Number(row.netuid) === Number(net.replace(/^sn/, ""))
    : page === "subnets" && String(row.name || "").toLowerCase().includes(net));
  const address = (key) => !addr || (key && (addr.length >= 46
    ? key === addr
    : key.toLowerCase().endsWith(addr.toLowerCase()) || shortAddress(key) === addr));
  const owner = (row) => (!side || side === row.side) && address(row.coldkey);
  const match = (row) => owner(row) && subnet(row);
  return { side, addr, subnet, owner, match, active: Boolean(side || net || addr) };
}

let marketOwners = null, ownerRequest = null, ownerError = "";
async function loadMarketOwners() {
  const ticket = ownerRequest = {};
  ownerError = "";
  try {
    const data = await api("/api/open-shorts?index_only=true", { timeoutMs: 20000 });
    if (ticket !== ownerRequest) return;
    if (data.network !== state.network) throw new Error("网络已变更，请重新刷新。");
    marketOwners = data.rows;
  } catch (error) {
    if (ticket !== ownerRequest) return;
    marketOwners = null;
    ownerError = backgroundError(error);
  } finally {
    if (ticket === ownerRequest) {
      ownerRequest = null;
      renderMarkets();
    }
  }
}

function whenText(row) {
  if (!row.closed_at) return `#${row.block}`;
  const date = new Date(row.closed_at);
  if (Number.isNaN(date.getTime())) return `#${row.block}`;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  const second = String(date.getSeconds()).padStart(2, "0");
  return `${month}-${day} ${hour}:${minute}:${second}`;
}

function price5(row, field) {
  if (row.side !== "short") return "—";
  const value = row[field];
  if (value === null || value === undefined || value === "") return "—";
  return tao5(value);
}

function refundText(row) {
  if (row.refund === null || row.refund === undefined || row.refund === "") return "—";
  if (row.refund_unit === "alpha") return `${tao(row.refund)} α`;
  return `${tao2(row.refund)} TAO`;
}

const closeMethods = {
  voluntary: "主动平仓", forced: "强制平仓", expiry: "到期平仓", dissolution: "解散结算",
};

function renderCloses() {
  const { key, dir } = state.closeSort;
  const mul = dir === "asc" ? 1 : -1;
  const { match, active: filtering } = filterFor("closes");
  const rows = state.closes
    .filter((row) => !row.network || row.network === state.network)
    .filter(match)
    .sort((a, b) => (Number(a[key]) - Number(b[key])) * mul);
  const labels = { block: "时间", netuid: "子网", entry_price: "开仓价格", close_price: "平仓价格", pnl_tao: "盈亏" };
  document.querySelectorAll("table.closes th.sortable").forEach((header) => {
    const sort = header.dataset.sort;
    const mark = sort === key ? (dir === "asc" ? " ↑" : " ↓") : "";
    header.textContent = labels[sort] + mark;
  });
  const visible = closePager.slice(rows, state.closes.length);
  $("closes").innerHTML = visible.map(({ row, number }) => `
    <tr class="${row.mine ? "mine" : ""}">
      <td class="c-index">${number}</td>
      <td>${whenText(row)}</td>
      <td class="method-${row.method}">${closeMethods[row.method] || row.method}</td>
      <td>${sideNames[row.side] || "—"}</td>
      <td>${subnetPick(row.netuid, row.name)}</td>
      <td>${addressButton(row)}</td>
      <td>${row.alpha ? (row.side === "long" ? compactAlphaCell(row.alpha) : `${tao(row.alpha)} α`) : "—"}</td>
      <td>${refundText(row)}</td>
      <td>${price5(row, "entry_price")}</td>
      <td>${price5(row, "close_price")}</td>
      <td class="${row.pnl_tao === null || row.pnl_tao === undefined || row.pnl_tao === "" ? "" : cls(row.pnl_tao)}">${row.side === "short" && row.pnl_tao !== null && row.pnl_tao !== undefined && row.pnl_tao !== "" ? tao2(row.pnl_tao) : "—"}</td>
    </tr>`).join("") || `<tr><td colspan="11" class="empty">${filtering ? "没有符合筛选的平仓。" : "这段时间还没有读到平仓。"}</td></tr>`;
  const scan = state.closeScan;
  if (!scan) {
    $("closes-note").textContent = "按平仓时间从新到旧。";
    return;
  }
  if (scan.catching_up) {
    const reached = scan.back_next == null ? "最新区块" : `区块 ${Number(scan.back_next) + 1}`;
    $("closes-note").textContent = `按平仓时间从新到旧。正在往前补，已读到${reached}。`;
  } else {
    $("closes-note").textContent = `按平仓时间从新到旧。最近这段区块已经读完，读到区块 ${scan.floor}。`;
  }
}

const mine = { data: null, generation: 0, confirmation: null };
const mineVisible = () => !document.querySelector("[data-page=mine]").hidden;

function mineMessage(text, kind = "") {
  $("mine-message").className = `message ${kind}`;
  $("mine-message").textContent = text;
}

function clearMine({ keepMessage = false } = {}) {
  resetRecords("mine");
  mine.generation++;
  mine.data = null;
  mine.confirmation = null;
  if ($("mine-dialog").open) $("mine-dialog").close();
  $("mine-address").hidden = true;
  $("mine-wallet").textContent = $("mine-status").textContent = $("mine-scan").textContent = "";
  $("mine-open").replaceChildren();
  $("mine-closed").replaceChildren();
  mineOpenPager.clear();
  mineClosedPager.clear();
  if (!keepMessage) mineMessage("");
}

function renderMine() {
  const data = mine.data;
  if (!data) return;
  const { match, active } = filterFor("mine");
  const all = [...data.shorts, ...(data.longs || []), ...(data.borrows || [])]
    .sort((a, b) => b.opened_at - a.opened_at);
  $("mine-wallet").textContent = `${data.network === "finney" ? "主网" : "测试网"} · ${data.wallet}`;
  $("mine-address").hidden = false;
  $("mine-address").textContent = `${shortAddress(data.address)} 复制`;
  $("mine-address").dataset.copy = data.address;
  $("mine-status").textContent = `区块 ${data.block} · 共 ${all.length} 笔未平`;
  $("mine-scan").textContent = `最近 100 笔已索引记录${data.catching_up ? " · 历史补录中" : ""}`;
  const live = mineOpenPager.slice(all.filter(match), all.length);
  const closed = mineClosedPager.slice(data.closed.filter(match), data.closed.length);
  $("mine-open").innerHTML = live.map(({ row, number }) => {
    const short = row.side === "short";
    const pnl = short ? row.pnl_tao : row.pnl_alpha;
    const unit = short ? "" : " α";
    return `
    <tr>
      <td class="c-index">${number}</td><td>${sideNames[row.side]}</td>
      <td>${subnetPick(row.netuid)}</td><td>#${row.opened_at}</td><td>${short ? `${tao(row.amount_alpha)} α` : `${tao(row.amount_tao)} τ`}</td>
      <td>${tao5(row.entry_price)}</td><td>${tao5(row.spot_price)}</td>
      <td>${tao2(short ? row.debt_value_tao : row.collateral_value_tao)}</td>
      <td>${short ? tao2(row.collateral_tao) : compactAlphaCell(row.collateral_alpha, 2)}</td>
      <td>${row.quote_error ? "报价失败" : tao2(short ? row.quote?.refund_tao : row.quote?.collateral_returned_alpha) + unit}</td>
      <td class="${cls(pnl)}">${tao2(pnl)}${pnl == null ? "" : unit}</td>
      <td>${row.overdue ? "已到期" : duration(row.seconds_left)}</td>
      <td>${short ? `<button type="button" data-mine-close="${row.netuid}">加密平仓</button>`
        : `<button type="button" data-close="${row.side}" data-netuid="${row.netuid}">平仓报价</button>`}</td>
    </tr>`;
  }).join("") || `<tr><td colspan="13" class="empty">${active ? "没有符合条件的仓位。" : "当前钱包没有未平仓位。"}</td></tr>`;
  $("mine-closed").innerHTML = closed.map(({ row, number }) => `
    <tr>
      <td class="c-index">${number}</td><td>${sideNames[row.side]}</td>
      <td>${subnetPick(row.netuid)}</td><td>${whenText(row)}</td><td>${closeMethods[row.method] || "其他"}</td>
      <td>${row.side === "long" && compactAlpha(row.alpha) !== tao(row.alpha) ? `<span title="${escapeHtml(tao(row.alpha))} α">${compactAlpha(row.alpha)}</span>` : (row.side === "long" ? compactAlpha(row.alpha) : tao(row.alpha))}</td><td>${price5(row, "entry_price")}</td><td>${price5(row, "close_price")}</td>
      <td>${refundText(row)}</td><td class="${cls(row.pnl_tao)}">${tao2(row.pnl_tao)}</td>
    </tr>`).join("") || `<tr><td colspan="10" class="empty">已索引范围内没有匹配的平仓记录。</td></tr>`;
}

$("mine-cancel").addEventListener("click", () => $("mine-dialog").close());
$("mine-dialog").addEventListener("close", () => {
  mine.confirmation = null;
});
$("mine-open").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-mine-close]");
  const data = mine.data;
  if (!button || !data || state.busy || $("mine-dialog").open) return;
  if (!matchesWallet(data)) return mineMessage("钱包已变更，请刷新空单。", "bad");
  const row = data.shorts.find((item) => item.netuid === Number(button.dataset.mineClose));
  if (!row) return;
  const ticket = ++mine.generation;
  resetRecords("mine");
  mine.confirmation = null;
  mineMessage("");
  $("mine-confirm").disabled = true;
  $("mine-target").textContent = `${data.network === "finney" ? "主网 · 真实 TAO" : "测试网"} · ${shortAddress(data.address)} · SN${row.netuid}`;
  $("mine-details").textContent = "正在核对原空单并获取平仓报价…";
  $("mine-dialog").showModal();
  try {
    const quote = await api("/api/my-shorts/preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, timeoutMs: 23000,
      body: JSON.stringify({
        network: data.network, address: data.address, netuid: row.netuid,
        opened_at: row.opened_at, amount_alpha: row.amount_alpha,
      }),
    });
    if (ticket !== mine.generation || !$("mine-dialog").open) return;
    const p = quote.preview;
    $("mine-details").textContent = [
      `开仓区块 #${row.opened_at} · ${row.amount_alpha} α`,
      `预计买回 ${tao(p.buyback_cost_tao)} TAO · 利息 ${tao(p.interest_tao)} TAO`,
      `预计退回 ${tao(p.refund_tao)} TAO · 手续费 ${tao(quote.fee_tao)} TAO`,
    ].join("\n");
    mine.confirmation = { token: quote.token, netuid: row.netuid };
    $("mine-confirm").disabled = false;
  } catch (error) {
    if (ticket === mine.generation) $("mine-details").textContent = error.message;
  }
});
$("mine-confirm-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const order = mine.confirmation;
  if (!order || state.busy || !mine.data || !matchesWallet(mine.data)) return;
  if (!signing.ready()) return;
  mine.confirmation = null;
  $("mine-dialog").close();
  submit({ token: order.token }, { closeOrder: order }).catch((error) => mineMessage(`SN${order.netuid} · ${error.message}`, "bad"));
});

function renderOpens() {
  const { key, dir } = state.openSort;
  const mul = dir === "asc" ? 1 : -1;
  const { match, active: filtering } = filterFor("opens");
  const rows = state.opens
    .filter((row) => !row.network || row.network === state.network)
    .filter(match)
    .sort((a, b) => (Number(a[key]) - Number(b[key])) * mul);
  const labels = {
    netuid: "子网",
    opened_at: "开仓时间",
    proceeds_tao: "开仓额度",
    room_tao: "剩余额度",
    pnl_tao: "盈亏",
  };
  document.querySelectorAll("table.opens th.sortable").forEach((header) => {
    const sort = header.dataset.sort;
    const mark = sort === key ? (dir === "asc" ? " ↑" : " ↓") : "";
    header.textContent = labels[sort] + mark;
  });
  const visible = openPager.slice(rows, state.opens.length);
  $("opens").innerHTML = visible.map(({ row, number }) => `
    <tr class="${row.mine ? "mine" : ""}">
      <td class="c-index">${number}</td>
      <td>${sideNames[row.side] || "—"}</td>
      <td>${subnetPick(row.netuid, row.name)}</td>
      <td>${tao5(row.spot_price)}</td>
      <td>${addressButton(row)}</td>
      <td>${row.alpha ? (row.side === "long" ? compactAlphaCell(row.alpha) : `${tao(row.alpha)} α`) : "—"}</td>
      <td>${tao2(row.proceeds_tao)}</td>
      <td>${tao5(row.entry_price)}</td>
      <td>${row.side === "short" ? tao(row.collateral_tao) : compactAlphaCell(row.collateral_alpha)}</td>
      <td>${tao(row.room_tao)}</td>
      <td class="${cls(row.pnl_tao)}">${tao2(row.pnl_tao)}</td>
      <td>${duration(row.seconds_ago)}前</td>
    </tr>`).join("") || `<tr><td colspan="12" class="empty">${filtering ? "没有符合筛选的仓位。" : "这个网络现在没有未平仓位。"}</td></tr>`;
}

let planGeneration = 0;
let marketGeneration = 0;
let longMarket = null;
let capacityTicket = 0;
const amounts = { short: $("amount").value, long: "", borrow: "" };

function orderNetuid() {
  return $(state.action === "open" && state.side === "short" ? "quick-netuid" : "netuid");
}

function syncPanelChrome() {
  const detached = Boolean(orderWindow && !orderWindow.closed);
  $("panel-pop").hidden = detached;
  $("panel-focus").hidden = !detached;
  $("panel-hide").textContent = detached ? "收回" : "收起";
  $("panel-hide").title = detached ? "收回到本页" : "收起面板";
  document.getElementById("panel-show").textContent = detached ? "定位交易窗口" : "交易窗口";
}

function showOrderPanel() {
  state.panelHidden = false;
  try { localStorage.setItem("lend.panelHidden", "0"); } catch { /* 会话内仍可用 */ }
  $("order-panel").classList.remove("is-hidden");
  if (orderWindow && !orderWindow.closed) {
    try { orderWindow.focus(); } catch { /* 被系统拦截时仍保留窗口 */ }
  }
  syncPanelChrome();
  $("order-panel").scrollTop = 0;
}

function hideOrderPanel() {
  if (orderWindow && !orderWindow.closed) {
    dockOrderWindow();
    return;
  }
  state.panelHidden = true;
  try { localStorage.setItem("lend.panelHidden", "1"); } catch { /* 会话内仍可用 */ }
  $("order-panel").classList.add("is-hidden");
  syncPanelChrome();
}

function focusOrderWindow() {
  if (orderWindow && !orderWindow.closed) {
    try { orderWindow.focus(); } catch { /* 忽略 */ }
    return true;
  }
  return openOrderWindow();
}

function dockOrderWindow() {
  const panel = $("order-panel");
  const win = orderWindow;
  saveOrderWindowBounds(win);
  if (orderWindowWatch) {
    clearInterval(orderWindowWatch);
    orderWindowWatch = null;
  }
  orderWindow = null;
  orderDoc = document;
  if (panel.parentElement !== document.body) document.body.append(panel);
  panel.classList.remove("is-hidden");
  state.panelHidden = false;
  try { localStorage.setItem("lend.panelHidden", "0"); } catch { /* 忽略 */ }
  if (win && !win.closed) {
    try { win.close(); } catch { /* 忽略 */ }
  }
  syncPanelChrome();
}

function openOrderWindow() {
  if (orderWindow && !orderWindow.closed) {
    try { orderWindow.focus(); } catch { /* 忽略 */ }
    syncPanelChrome();
    return true;
  }
  let win;
  try {
    const bounds = loadOrderWindowBounds();
    win = window.open("", "lend-order", orderWindowFeatures(bounds));
    if (!win || win.closed) {
      say("浏览器拦截了弹窗。请允许本站弹窗后，再点「移到桌面」。", "bad");
      return false;
    }
    applyOrderWindowBounds(win, bounds);
    const doc = win.document;
    doc.open();
    doc.write("<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>借贷交易</title></head><body class=\"order-popout\"></body></html>");
    doc.close();
    for (const sheet of document.querySelectorAll('link[rel="stylesheet"]')) {
      const link = doc.createElement("link");
      link.rel = "stylesheet";
      link.href = sheet.href;
      doc.head.appendChild(link);
    }
    const panel = $("order-panel");
    panel.classList.remove("is-hidden");
    panel.style.left = panel.style.top = panel.style.right = panel.style.bottom = "";
    doc.body.append(panel);
    orderDoc = doc;
    orderWindow = win;
    state.panelHidden = false;
    try { localStorage.setItem("lend.panelHidden", "0"); } catch { /* 忽略 */ }
    doc.addEventListener("click", onOrderDocumentClick);
    win.addEventListener("pagehide", () => {
      saveOrderWindowBounds(win);
      if (orderWindow === win) dockOrderWindow();
    }, { once: true });
    watchOrderWindow(win);
    syncPanelChrome();
    try { win.focus(); } catch { /* 忽略 */ }
    return true;
  } catch {
    if (orderWindow === win) orderWindow = null;
    orderDoc = document;
    if (orderWindowWatch) {
      clearInterval(orderWindowWatch);
      orderWindowWatch = null;
    }
    try { win?.close(); } catch { /* 忽略 */ }
    if ($("order-panel").parentElement !== document.body) document.body.append($("order-panel"));
    say("无法打开桌面交易窗口，已留在本页。", "bad");
    syncPanelChrome();
    return false;
  }
}

async function onOrderDocumentClick(event) {
  const closeTarget = event.target.closest("[data-close-target]");
  if (closeTarget) {
    quoteClose(closeTarget.dataset.closeTarget, Number(closeTarget.dataset.netuid));
    return;
  }
  const copy = event.target.closest("[data-copy]");
  if (copy) {
    const address = copy.dataset.copy;
    showCopyResult(address, await copyAddress(address));
    return;
  }
  const confirm = event.target.closest("#confirm-btn");
  if (confirm) {
    const plan = JSON.parse($("quote").dataset.plan || "{}");
    submit(plan).catch((error) => say(error.message, "bad"));
  }
}

function clearPlan() {
  planGeneration++;
  $("quote").replaceChildren();
  delete $("quote").dataset.plan;
}

function clearMarket() {
  marketGeneration++;
  capacityTicket++;
  longMarket = null;
  $("long-tools").hidden = true;
  $("long-hotkey").replaceChildren();
  $("long-capacity").textContent = "";
  state.spot = 0;
  $("market").replaceChildren();
  $("exposure").value = "";
}

function highlightSubnet() {
  const selected = orderNetuid().value;
  document.querySelectorAll("[data-pick-netuid]").forEach((button) => {
    button.classList.toggle("is-selected", button.dataset.pickNetuid === selected);
  });
}

let closeTargetsLoad = 0;

function walletPositions(side = state.side) {
  // /api/positions 始终是当前钱包；/api/my-shorts 带 wallet/address，优先用后者。
  let bag = null;
  if (mine.data && matchesWallet(mine.data)) bag = mine.data;
  else if (state.positions && state.positions.network === state.network
    && state.positions.network === state.status?.network) bag = state.positions;
  if (!bag) return null;
  const key = side === "short" ? "shorts" : side === "long" ? "longs" : "borrows";
  return [...(bag[key] || [])]
    .map((row) => ({ ...row, side: row.side || side, netuid: Number(row.netuid) }))
    .filter((row) => Number.isInteger(row.netuid) && row.netuid > 0)
    .sort((a, b) => a.netuid - b.netuid || Number(b.opened_at || 0) - Number(a.opened_at || 0));
}

function preferCloseNetuid(rows = walletPositions()) {
  if (state.action !== "close" || !rows?.length) return;
  const current = Number($("netuid").value);
  if (rows.some((row) => row.netuid === current)) return;
  $("netuid").value = rows[0].netuid;
  $("quick-netuid").value = String(rows[0].netuid);
}

function renderCloseTargets() {
  const box = $("close-targets");
  const list = $("close-target-list");
  const label = $("close-targets-label");
  if (!box || !list) return;
  const closing = state.action === "close";
  box.hidden = !closing;
  if (!closing) {
    list.replaceChildren();
    return;
  }
  const name = sideNames[state.side] || state.side;
  label.textContent = state.side === "short" ? "当前空单" : `当前${name}仓`;
  const rows = walletPositions();
  if (rows == null) {
    list.innerHTML = `<span class="hint">正在读取当前地址的${name}仓…</span>`;
    return;
  }
  if (!rows.length) {
    list.innerHTML = `<span class="hint">当前地址没有未平${name}仓。</span>`;
    return;
  }
  const selected = Number($("netuid").value);
  list.innerHTML = rows.map((row) => {
    const on = row.netuid === selected ? " is-on" : "";
    return `<button type="button" class="close-target${on}" data-close-target="${row.side}" data-netuid="${row.netuid}" title="点击报价平仓 SN${row.netuid}">SN${row.netuid}</button>`;
  }).join("");
}

async function ensureCloseTargets() {
  if (state.action !== "close" || state.busy) return;
  preferCloseNetuid();
  renderCloseTargets();
  if (walletPositions()) return;
  const ticket = ++closeTargetsLoad;
  try {
    const data = await api("/api/my-shorts", { cache: "no-store", timeoutMs: 23000 });
    if (ticket !== closeTargetsLoad || state.action !== "close") return;
    if (!matchesWallet(data)) return;
    mine.data = data;
    if (state.page === "mine") renderMine();
    preferCloseNetuid();
    renderCloseTargets();
  } catch {
    if (ticket === closeTargetsLoad) renderCloseTargets();
  }
}

function renderOrderMode() {
  const closing = state.action === "close";
  const short = state.side === "short";
  $("order-panel").classList.toggle("is-closing", closing);
  $("quick-card").hidden = closing || !short;
  $("standard-card").hidden = !closing && short;
  orderDoc.querySelectorAll("#dock-actions .pick").forEach((button) => {
    const active = button.dataset.action === state.action;
    button.classList.toggle("is-on", active);
    button.setAttribute("aria-pressed", String(active));
  });
  orderDoc.querySelectorAll("#dock-sides .pick, #sides .pick").forEach((button) => {
    const active = button.dataset.side === state.side;
    button.classList.toggle("is-on", active);
    button.setAttribute("aria-pressed", String(active));
  });
  $("dock-title").textContent = closing ? "快速平仓" : "快速开仓";
  $("amount-name").textContent = short ? "卖出 α" : state.side === "long" ? "做多金额 (TAO)" : "借入金额 (TAO)";
  $("exposure-label").classList.toggle("is-hidden", !short || closing);
  $("amount-hint").textContent = closing
    ? "平仓只按子网和方向整笔关闭，强制 MevShield 加密。点下方当前仓位编号可直接报价。"
    : short
      ? "敞口按这个子网的当前价格估算。提交时按左边的 alpha 数量卖出。"
      : state.side === "long" ? "填借入的 TAO。仅能抵押同一热键的本子网 α。借款买入的 α 一并锁定，利息会卖出 α 支付，价格下跌会放大损失。"
        : "抵押已质押的 α，借入 TAO。以实际报价为准。";
  $("quote-btn").textContent = closing
    ? "平仓报价"
    : short ? "看报价" : state.side === "long" ? "做多报价" : "借贷报价";
  $("market-btn").hidden = closing;
  if (!closing && short) syncExposureFromAlpha();
  if (closing) renderCloseTargets();
  else if ($("close-targets")) $("close-targets").hidden = true;
  highlightSubnet();
}

function setAction(action) {
  if (state.busy || state.action === action) return;
  state.action = action;
  resetQuick(action === "open" ? "输入编号或按回车刷新抢额报价。" : "");
  clearPlan();
  clearMarket();
  say("");
  showOrderPanel();
  renderOrderMode();
  if (action === "close") ensureCloseTargets();
  if (action === "open" && !$("standard-card").hidden && $("netuid").value) {
    loadMarket().catch((error) => say(error.message, "bad"));
  }
}

function setSide(side) {
  if (state.busy || state.side === side) return;
  const netuid = orderNetuid().value;
  amounts[state.side] = $("amount").value;
  state.side = side;
  // 不把卖出的 α 数量或另一交易方向的草稿当成要借入的 TAO。
  $("amount").value = amounts[side];
  orderNetuid().value = netuid;
  if (state.side === "short") $("netuid").value = netuid;
  else $("quick-netuid").value = netuid;
  resetQuick(state.action === "open" ? "输入编号或按回车刷新抢额报价。" : "");
  clearPlan();
  clearMarket();
  say("");
  showOrderPanel();
  renderOrderMode();
  if (state.action === "close") ensureCloseTargets();
  if (state.action === "open" && !$("standard-card").hidden && $("netuid").value) {
    loadMarket().catch((error) => say(error.message, "bad"));
  }
}

function pickSubnet(netuid) {
  if (state.busy) return;
  showOrderPanel();
  const input = orderNetuid();
  input.value = netuid;
  if (state.action === "open" && state.side === "short") $("netuid").value = netuid;
  else $("quick-netuid").value = netuid;
  clearPlan();
  clearMarket();
  say("");
  highlightSubnet();
  if (state.action === "close") previewTrade().catch((error) => say(error.message, "bad"));
  else if (state.side === "short") requestQuickQuote(0);
  else loadMarket().catch((error) => say(error.message, "bad"));
}

function quoteClose(side, netuid) {
  if (state.busy) return;
  showOrderPanel();
  state.action = "close";
  state.side = side;
  $("netuid").value = netuid;
  $("quick-netuid").value = netuid;
  resetQuick("");
  clearPlan();
  clearMarket();
  say("");
  renderOrderMode();
  renderCloseTargets();
  previewTrade().catch((error) => say(error.message, "bad"));
}

function syncExposureFromAlpha() {
  if (state.linking || state.side !== "short" || !state.spot) return;
  const alpha = Number($("amount").value);
  if (!Number.isFinite(alpha) || alpha <= 0) return;
  state.linking = true;
  $("exposure").value = sizeText(alpha * state.spot);
  state.linking = false;
}

function syncAlphaFromExposure() {
  if (state.linking || state.side !== "short" || !state.spot) return;
  const exposure = Number($("exposure").value);
  if (!Number.isFinite(exposure) || exposure <= 0) return;
  state.linking = true;
  $("amount").value = sizeText(exposure / state.spot);
  state.linking = false;
}

function setConn(ok, network) {
  const box = $("conn");
  box.classList.toggle("ok", ok);
  box.classList.toggle("bad", !ok);
  const name = network === "finney" ? "主网" : "测试网";
  $("conn-text").textContent = ok ? `${name} · 已连接` : `${name} · 未连接`;
  // 悬浮交易窗口头部也显示同一盏灯（移到桌面后也能看到连接状态）。
  const dock = $("dock-conn");
  if (dock) {
    dock.classList.toggle("ok", ok);
    dock.classList.toggle("bad", !ok);
    dock.title = ok ? `${name} · 已连接` : `${name} · 未连接`;
  }
}

function shortAddr(address) {
  return shortAddress(address);
}

function renderWalletSelect(wallets) {
  const select = $("wallet-select");
  if (!select) return;
  const payload = wallets || state.status?.wallets || { items: [], active: "" };
  const items = payload.items || [];
  const active = payload.active || state.status?.wallet || "";
  select.innerHTML = items.map((row) => {
    const mark = row.active ? " · 当前" : "";
    const missing = row.on_disk === false ? " · 本机缺失" : "";
    const addr = row.address ? ` (${shortAddr(row.address)})` : "";
    return `<option value="${escapeHtml(row.name)}" ${row.name === active ? "selected" : ""}>${escapeHtml(row.name + addr)}${mark}${missing}</option>`;
  }).join("");
  signing.render();
  $("wallet-label").textContent = active || "开仓地址";
}

function renderStatus() {
  const status = state.status;
  if (!status) return;
  const version = document.getElementById("app-version");
  if (version && status.app_version) {
    version.textContent = status.app_version;
    version.title = `当前运行中的程序版本 ${status.app_version}`;
  }
  $("dock-network").textContent = status.network === "finney" ? "主网 · 实盘" : "测试网";
  $("dock-wallet").hidden = !status.address;
  $("dock-wallet").dataset.copy = status.address || "";
  $("dock-wallet").textContent = `${shortAddress(status.address)} 复制`;
  if ($("quote").dataset.plan && !matchesWallet(JSON.parse($("quote").dataset.plan))) clearPlan();
  if (quick.quote && !matchesWallet(quick.quote)) resetQuick("网络或钱包已变更，请刷新报价。");
  if (mine.data && !matchesWallet(mine.data)) clearMine();
  if (longMarket && !matchesWallet(longMarket)) clearMarket();
  if (state.action === "close") ensureCloseTargets();
  const pill = (on, name) => `<span class="pill ${on == null ? "" : on ? "on" : "off"}">${name} ${on == null ? "待更新" : on ? "可开" : "已关"}</span>`;
  $("switches").innerHTML = [
    pill(status.shorting_enabled, "做空"),
    pill(status.borrowing_enabled, "借贷"),
    pill(status.longing_enabled, "做多"),
  ].join("");
  state.network = status.network;
  document.getElementById("net-test").classList.toggle("is-on", status.network === "test");
  document.getElementById("net-finney").classList.toggle("is-on", status.network === "finney");
  setConn(true, status.network);
  renderWalletSelect(status.wallets);
  const walletName = status.wallet || "—";
  $("net-note").textContent = status.network === "finney"
    ? `主网使用真实资金，开仓以链上开关和报价为准。当前钱包 ${walletName}。`
    : `测试网可以开仓和平仓。当前钱包 ${walletName}。`;
  const pnl = state.positions ? state.positions.unrealized_pnl_tao : null;
  $("stats").innerHTML = `
    <span class="metric">钱包 <b>${escapeHtml(walletName)}</b></span>
    <span class="metric">地址 <button type="button" class="copy" data-copy="${status.address}">${shortAddress(status.address)} 复制</button></span>
    <span class="metric">可用 <b>${tao2(status.free_tao)}</b></span>
    <span class="metric">空单浮盈亏 <b class="${cls(pnl)}">${tao2(pnl)}</b></span>
    <span class="metric">区块 <b>${status.block ?? "—"}</b></span>
    <span class="metric">最小仓 <b>${tao2(status.min_notional_tao)}</b></span>
  `;
}

function positionRow(row) {
  const side = row.side === "short" ? "做空" : row.side === "borrow" ? "借贷" : "做多";
  const qty = row.side === "short" ? `${tao(row.amount_alpha)} α` : `${tao(row.amount_tao)} τ`;
  const exposure = row.side === "short" ? tao2(row.debt_value_tao) : tao2(row.collateral_value_tao);
  const collateral = row.side === "short" ? tao(row.collateral_tao) : compactAlphaCell(row.collateral_alpha);
  const refund = row.side === "short"
    ? tao(row.quote && row.quote.refund_tao)
    : `${tao(row.quote?.collateral_returned_alpha)} α`;
  const pnl = row.side === "short" ? tao2(row.pnl_tao) : tao2(row.pnl_alpha);
  const error = row.quote_error ? ` title="${row.quote_error.replaceAll('"', "'")}"` : "";
  return `<tr${error}>
    <td>${side}</td>
    <td>${row.netuid}</td>
    <td>${qty}</td>
    <td>${exposure}</td>
    <td>${collateral}</td>
    <td>${refund}</td>
    <td class="${cls(pnl)}">${pnl}${row.side !== "short" && row.pnl_alpha != null ? " α" : ""}</td>
    <td>${(Number(row.rate_bps) / 100).toFixed(2)}%</td>
    <td>${duration(row.seconds_left)}</td>
    <td><button type="button" class="ghost" data-close="${row.side}" data-netuid="${row.netuid}">平仓</button></td>
  </tr>`;
}

function sumField(rows, field) {
  return rows.reduce((total, row) => total + (Number(row[field]) || 0), 0);
}

function renderOverview(rows) {
  const shorts = rows.filter((row) => row.side === "short");
  const pnl = sumField(shorts, "pnl_tao");
  const collateral = sumField(shorts, "collateral_tao");
  const refund = shorts.reduce((total, row) => total + (Number(row.quote && row.quote.refund_tao) || 0), 0);
  const entryRows = shorts.filter((row) => row.pnl_vs_entry_tao != null && row.pnl_vs_entry_tao !== "");
  const entry = entryRows.length ? sumField(entryRows, "pnl_vs_entry_tao") : null;
  const chips = rows.map((row) => {
    const value = row.side === "short" ? row.pnl_tao : row.pnl_alpha;
    const unit = row.side === "short" ? " TAO" : " α";
    const name = row.side === "short" ? "做空" : row.side === "borrow" ? "借贷" : "做多";
    return `<span>子网 ${row.netuid} ${name} <b class="${cls(value)}">${tao2(value)}${unit}</b></span>`;
  }).join("");
  $("pnl-overview").innerHTML = `
    <div class="box"><span>匹配仓位</span><b>${rows.length}</b></div>
    ${shorts.length ? `<div class="box"><span>空单浮动盈亏</span><b class="${cls(pnl)}">${tao2(pnl)} TAO</b></div>
    <div class="box"><span>空单锁定抵押</span><b>${tao(collateral)}</b></div>
    <div class="box"><span>空单预计退回</span><b>${tao(refund)}</b></div>` : ""}
    ${entry == null ? "" : `<div class="box"><span>空单相对开仓</span><b class="${cls(entry)}">${tao2(entry)} TAO</b></div>`}
    <div class="strip">${chips}</div>`;
}

function renderPositions() {
  const data = state.positions;
  const { match, active } = filterFor("trade");
  const rows = data ? [...data.shorts, ...data.borrows, ...data.longs].filter(match) : [];
  renderOverview(rows);
  $("positions").innerHTML = rows.length
    ? rows.map(positionRow).join("")
    : `<tr><td colspan="10" class="empty">${active ? "没有符合筛选的持仓。" : "现在没有持仓。"}</td></tr>`;
  $("chart").hidden = active;
  if (!active) drawChart(data ? data.samples : []);
}

function drawChart(samples) {
  const canvas = $("chart");
  const ctx = canvas.getContext("2d");
  const width = canvas.width;
  const height = canvas.height;
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "#171512";
  ctx.fillRect(0, 0, width, height);
  if (!samples.length) {
    ctx.fillStyle = "#a89b8c";
    ctx.fillText("还没有采样", 16, 28);
    return;
  }
  const values = samples.map((item) => Number(item.pnl_tao));
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const span = max - min || 1;
  const x = (index) => 12 + (index * (width - 24)) / Math.max(values.length - 1, 1);
  const y = (value) => height - 16 - ((value - min) / span) * (height - 32);
  ctx.strokeStyle = "#3a342c";
  ctx.beginPath();
  ctx.moveTo(12, y(0));
  ctx.lineTo(width - 12, y(0));
  ctx.stroke();
  ctx.strokeStyle = values[values.length - 1] >= 0 ? "#3dd68c" : "#ff7b72";
  ctx.lineWidth = 2;
  ctx.beginPath();
  values.forEach((value, index) => {
    if (index === 0) ctx.moveTo(x(index), y(value));
    else ctx.lineTo(x(index), y(value));
  });
  ctx.stroke();
}

function renderQuote(plan) {
  const reasons = plan.reasons?.length ? plan.reasons : plan.violations || [];
  if (!plan.ok && !reasons.length) reasons.push("报价没有通过，请核对参数后重试。");
  const blocked = [...new Set(reasons)]
    .map((item) => `<span class="down">${escapeHtml(item)}</span>`).join("");
  const fee = plan.fee_tao != null ? `<span>手续费 <b>${tao(plan.fee_tao)}</b></span>` : "";
  const button = plan.ok ? `<button type="button" id="confirm-btn">确认${plan.action === "close" ? "平仓" : plan.side_label} · SN${plan.netuid}</button>` : "";
  const cells = Object.entries(plan.preview || {}).map(([key, value]) => {
    const label = (plan.labels && plan.labels[key]) || key;
    return `<span>${escapeHtml(label)} <b>${tao(value, key === "collateral_alpha" ? 9 : 6)}</b></span>`;
  }).join("");
  const actionLabel = plan.action === "close" ? "平仓" : "开仓";
  const shield = plan.shielded === false
    ? `<span class="down">明文提交</span>`
    : `<span>MevShield 加密${plan.action === "close" ? "（平仓强制）" : ""}</span>`;
  const wallet = plan.wallet
    ? `<span>钱包 <b>${escapeHtml(plan.wallet)}</b> ${plan.address ? shortAddress(plan.address) : ""}</span>`
    : "";
  const network = plan.network === "finney" ? "主网 · 真实 TAO" : "测试网";
  let risk = "";
  if (plan.side === "long" && plan.action === "open" && plan.hotkey) {
    const p = plan.preview || {};
    const base = Number(p.collateral_alpha);
    const rate = Number(longMarket?.long_base_rate_bps) / 10000;
    risk = `<span>抵押热键 ${addressButton({ coldkey: plan.hotkey })}</span>`;
    if (base > 0 && p.bought_alpha != null) {
      risk += `<span title="（抵押 α + 新买入 α）÷ 抵押 α">预计杠杆 <b>${(1 + Number(p.bought_alpha) / base).toFixed(2)}×</b></span>`;
    }
    if (Number.isFinite(rate) && p.borrowed_tao) {
      risk += `<span title="借款 × 基础年化 ÷ 365，实际利率会变动">日息估算 <b>${tao(Number(p.borrowed_tao) * rate / 365)} TAO</b></span>`;
    }
  }
  $("quote").innerHTML = `<b>${network} · SN${plan.netuid} · ${plan.side_label}${actionLabel}</b>${wallet}${shield}${cells}${risk}${fee}${blocked}${button}`;
  $("quote").dataset.plan = JSON.stringify({
    side: plan.side,
    action: plan.action,
    netuid: plan.netuid,
    amount: plan.amount,
    network: plan.network,
    wallet: plan.wallet,
    address: plan.address,
    hotkey: plan.hotkey,
    shielded: plan.shielded !== false,
    max_collateral_alpha: plan.hotkey ? plan.preview?.collateral_alpha : undefined,
  });
}

function renderMarket(market) {
  state.spot = Number(market.spot_price) || 0;
  syncExposureFromAlpha();
  const buying = state.side === "long";
  if (buying) {
    longMarket = market;
    const select = $("long-hotkey");
    const previous = select.value;
    const OptionCtor = orderDoc.defaultView.Option;
    select.replaceChildren(...market.stakes.map((r) =>
      new OptionCtor(`${shortAddress(r.hotkey)} · ${tao(r.available, 9)} α`, r.hotkey)));
    if (!market.stakes.length) select.add(new OptionCtor("该子网暂无质押", market.hotkey || ""));
    if (previous && market.stakes.some((r) => r.hotkey === previous)) select.value = previous;
    select.disabled = market.stakes.length < 2;
    $("long-tools").hidden = false;
    resetCapacity();
  }
  $("market").innerHTML = `
    <span>子网 <b>${subnetLabel(market.netuid, market.name)}</b></span>
    <span>价格 <b>${tao(market.spot_price)}</b></span>
    <span>池内 <b>${tao(market.pool_tao)}</b></span>
    <span>${buying ? "本子网总质押" : "默认热键质押"} <b>${tao(market.staked_alpha)} α</b></span>
    ${buying ? `<span>现价折合 <b>≈ ${tao2(Number(market.staked_alpha) * state.spot)} TAO</b></span>
      <span>子网可用上限 <b>${tao(market.available_alpha)} α</b></span>
      <span>基础年化 <b>${tao2(market.long_base_rate_bps / 100)}%</b></span>` : ""}
    ${state.side === "short" ? `<span>还能做空 <b>${tao(market.short_room_tao)}</b></span>`
      : `<span>池内剩余额度 <b>${tao(market.long_room_tao)} TAO</b></span>`}`;
}

function resetCapacity() {
  capacityTicket++;
  const selected = longMarket?.stakes.find((r) => r.hotkey === $("long-hotkey").value);
  const available = Number(selected?.available || 0);
  $("long-max").disabled = !available || !Number(longMarket?.long_room_tao);
  $("long-capacity").textContent = !available ? "最大做多 0 TAO · 此热键无可用抵押"
    : $("long-max").disabled ? "最大做多 0 TAO · 池内额度不足" : "";
}

$("long-hotkey").addEventListener("change", () => {
  clearPlan();
  resetCapacity();
  say("");
});
$("long-max").addEventListener("click", async () => {
  if (!longMarket || state.busy || !matchesWallet(longMarket)) return;
  const ticket = ++capacityTicket;
  const hotkey = $("long-hotkey").value;
  const netuid = longMarket.netuid;
  $("long-max").disabled = true;
  $("long-capacity").textContent = "按当前质押测算中…";
  try {
    const result = await api(`/api/long-capacity?netuid=${netuid}&hotkey=${encodeURIComponent(hotkey)}`, { timeoutMs: 28000 });
    if (ticket !== capacityTicket) return;
    if (!matchesWallet(result) || result.hotkey !== hotkey || result.netuid !== netuid) throw new Error("钱包或热键已变更，请刷新。");
    $("long-capacity").textContent = `预计最多 ${tao2(result.maximum_tao)} TAO · 含 5% 抵押缓冲，以报价为准`;
  } catch (error) {
    if (ticket === capacityTicket) $("long-capacity").textContent = error.message;
  } finally {
    if (ticket === capacityTicket) $("long-max").disabled = false;
  }
});

function renderMarkets() {
  const { owner, active, addr, side, subnet } = filterFor("subnets");
  const held = addr && new Set((marketOwners || []).filter(owner).map((r) => r.netuid));
  const { key, dir } = state.marketSort;
  const enabled = state.marketRules?.[side] ?? { long: state.status?.longing_enabled, short: state.status?.shorting_enabled,
    borrow: state.status?.borrowing_enabled }[side];
  const minimum = Number(state.marketRules?.minimum ?? state.status?.min_notional_tao ?? 0);
  const rows = state.markets.filter((row) => {
    if (!subnet(row) || (held && !held.has(row.netuid))) return false;
    if (!side) return true;
    const room = Number(side === "short" ? row.short_room_tao : row.long_room_tao);
    return enabled !== false && !row.is_dissolving && Number(row.netuid) > 0 && room > 0 && room >= minimum;
  }).sort((a, b) => (Number(a[key]) - Number(b[key])) * (dir === "asc" ? 1 : -1));
  document.querySelectorAll("table.subnets th.sortable").forEach((header) => {
    const active = header.dataset.sort === key;
    const title = header.textContent.replace(/ [↑↓]$/, "");
    header.textContent = title + (active ? dir === "asc" ? " ↑" : " ↓" : "");
    header.setAttribute("aria-sort", active ? dir === "asc" ? "ascending" : "descending" : "none");
  });
  const visible = marketPager.slice(rows, state.markets.length);
  const empty = addr && !marketOwners ? ownerError || "正在查询持仓地址…"
    : enabled === false ? "该方向暂未开放。" : active ? "没有匹配的子网。" : "没有读到有池子的子网。";
  $("markets").innerHTML = visible.map(({ row, number }) => `
    <tr data-netuid="${row.netuid}">
      <td class="c-index">${number}</td>
      <td>${subnetPick(row.netuid, row.name)}</td>
      <td>${tao(row.spot_price)}</td>
      <td>${tao2(row.pool_tao)}</td>
      <td>${(row.short_base_rate_bps / 100).toFixed(2)}%</td>
      <td>${tao2(row.short_room_tao)}</td>
      <td>${(row.long_base_rate_bps / 100).toFixed(2)}%</td>
      <td>${tao2(row.long_room_tao)}</td>
    </tr>`).join("") || `<tr><td colspan="8" class="empty">${escapeHtml(empty)}</td></tr>`;
}

function renderHistory() {
  const { match, active } = filterFor("history");
  const rows = state.history.filter(match);
  const names = { short: "做空", borrow: "借贷", long: "做多", open: "开仓", close: "平仓", ended: "链上结束" };
  $("history").innerHTML = rows.length ? rows.map((row) => `
    <article class="history-row">
      <strong>${row.ts.replace("T", " ").replace("+00:00", " UTC")} · ${names[row.side] || row.side} ${names[row.action] || row.action} · 子网 ${row.netuid}</strong>
      ${row.coldkey ? addressButton(row) : "地址未记录"}
      <p class="hint">${row.success ? "成功" : "失败"}${row.extrinsic_id ? " · " + escapeHtml(row.extrinsic_id) : ""} ${escapeHtml(row.detail.note || row.detail.message || "")}</p>
    </article>`).join("") : `<p class="empty">${active ? "没有匹配的操作。" : "还没有从这页提交过。"}</p>`;
}

function say(text, kind) {
  $("message").className = `message ${kind || ""}`;
  $("message").textContent = text;
}

async function loadMarket() {
  const ticket = ++marketGeneration;
  const netuid = Number($("netuid").value);
  if (!Number.isInteger(netuid) || netuid < 1 || netuid > 65535) throw new Error("请输入 1–65535 的子网编号。");
  const buying = state.side === "long";
  if (buying) {
    clearPlan();
    longMarket = null;
    capacityTicket++;
    $("long-tools").hidden = true;
    $("market").textContent = "正在读取本子网质押及可用抵押…";
  }
  try {
    const market = await api(`/api/market?netuid=${netuid}${buying ? "&collateral=true" : ""}`, { timeoutMs: 20000 });
    if (buying && (!Array.isArray(market.stakes) || !matchesWallet(market) || market.netuid !== netuid)) {
      throw new Error("质押信息未匹配，请确认已重启借贷台并刷新。");
    }
    if (ticket === marketGeneration && netuid === Number($("netuid").value)) renderMarket(market);
  } catch (error) {
    if (ticket === marketGeneration) {
      clearMarket();
      $("market").textContent = error.status === 429 ? "节点繁忙，暂未获取价格。可稍后刷新。" : `行情未更新：${error.message}`;
    }
  }
}

async function refresh({ initialStatus = null, manual = false } = {}) {
  if (state.busy) return;
  const page = state.page;
  if (recordPaths[page]) return loadRecords(page, manual);
  if (refreshing === refreshGen) return;
  const ticket = ++refreshGen;
  refreshing = ticket;
  nextPoll = Date.now() + pollMs[page];
  const network = state.network;
  const headers = signing.headers();
  try {
    if (page === "history") {
      const history = await api("/api/history", { timeoutMs: 10000 });
      if (ticket === refreshGen && history.network === network) {
        state.history = history.rows;
        renderHistory();
        rpcNote("");
      }
      return;
    }
    const status = initialStatus || await api("/api/status", { headers, timeoutMs: 15000 });
    if (ticket !== refreshGen || status.network !== network || state.busy) return;
    if (!initialStatus) signing.sync(headers, status);
    state.status = status;
    renderStatus();
    if (status.rpc_warning) return rpcNote(status.rpc_warning);
    const positions = await api("/api/positions", { timeoutMs: 24000 });
    if (ticket !== refreshGen || state.busy || (positions.network && positions.network !== network)) return;
    state.positions = positions;
    renderStatus();
    renderPositions();
    if (state.action === "close") {
      preferCloseNetuid();
      renderCloseTargets();
    }
    rpcNote(status.backup_reads ? "后台查询使用备用节点" : "");
  } catch (error) {
    if (ticket === refreshGen) rpcNote(backgroundError(error));
  } finally {
    if (refreshing === ticket) refreshing = null;
  }
}

async function previewTrade() {
  if (state.busy || $("standard-card").hidden) return;
  showOrderPanel();
  clearPlan();
  const ticket = planGeneration;
  const closing = state.action === "close";
  const order = {
    side: state.side,
    action: closing ? "close" : "open",
    netuid: Number($("netuid").value),
    shielded: closing ? true : (state.side === "short" ? openShielded() : true),
  };
  if (!Number.isInteger(order.netuid) || order.netuid < 1 || order.netuid > 65535) return say("请填写有效的子网编号。", "bad");
  if (!closing) {
    order.amount = $("amount").value.trim();
    if (!/^\d{1,11}(?:\.\d{1,9})?$/.test(order.amount) || Number(order.amount) <= 0) {
      return say("请输入大于 0 的金额，最多 9 位小数。", "bad");
    }
    if (order.side === "long") {
      if (!longMarket || !matchesWallet(longMarket) || longMarket.netuid !== order.netuid) {
        return say("请等质押信息加载完成，或点刷新价格重新核对。", "bad");
      }
      order.hotkey = $("long-hotkey").value;
      if (!order.hotkey) return say("该子网暂无可用于抵押的热键。", "bad");
    }
  }
  say(state.network === "finney"
    ? (closing ? "正在向主网获取平仓报价…" : "正在向主网报价…")
    : (closing ? "正在向测试网获取平仓报价…" : "正在向测试网报价…"));
  let plan;
  try {
    plan = await api("/api/preview", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(order), timeoutMs: 30000,
    });
  } catch (error) {
    if (ticket === planGeneration) throw error;
    return;
  }
  if (ticket !== planGeneration || state.busy) return;
  if (!matchesWallet(plan) || plan.side !== order.side || plan.action !== order.action
      || plan.netuid !== order.netuid || (!closing && (plan.amount !== order.amount || plan.hotkey !== order.hotkey))) {
    return say("报价与当前交易不匹配，请重新报价。", "bad");
  }
  renderQuote(plan);
  say(plan.ok ? (closing ? "平仓报价好了。确认后加密上链。" : "报价好了。确认后才会上链。") : "", plan.ok ? "good" : "");
}

const quick = { generation: 0, timer: null, quote: null, pending: Promise.resolve() };

function openShielded() {
  const box = $("open-shield");
  return !box || box.checked;
}

function syncOpenShield() {
  const box = $("open-shield");
  if (!box) return;
  try {
    const saved = localStorage.getItem("lend.openShielded");
    if (saved === "0" || saved === "1") box.checked = saved === "1";
  } catch { /* 默认加密 */ }
}

function syncQuickExposureButtons() {
  const input = $("quick-exposure");
  if (!input) return;
  const raw = input.value.trim();
  const num = /^\d{1,11}(?:\.\d{1,9})?$/.test(raw) ? Number(raw) : NaN;
  orderDoc.querySelectorAll("#quick-exposure-row [data-exposure]").forEach((button) => {
    const active = num === Number(button.dataset.exposure);
    button.classList.toggle("is-on", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

function quickInfo(text, kind = "") {
  $("quick-info").className = `hint ${kind}`;
  $("quick-info").textContent = text;
}

function renderQuickQuote(quote, exposure) {
  const adjusted = quote.shrunk ? `已缩单 ${exposure} → ${quote.exposure_tao} TAO` : "";
  const lines = [
    ["剩余额度", `${quote.room_tao} TAO`],
    ["卖出数量", `${quote.amount} α`],
    ["预计所得", `${quote.proceeds_tao} TAO`],
    ["另锁抵押", `${quote.collateral_tao} TAO`],
  ];
  if (quote.fee_tao != null) lines.push(["手续费", `${quote.fee_tao} TAO`]);
  const shield = quote.shielded === false
    ? `明文开空 · 容差 5% · ${quote.valid_seconds} 秒内有效`
    : `MevShield 加密 · 容差 5% · ${quote.valid_seconds} 秒内有效`;
  quickInfo(adjusted);
  for (const [name, value] of [...lines, [shield]]) {
    const line = orderDoc.createElement("span");
    line.className = "quote-line";
    line.textContent = name;
    if (value) {
      const number = orderDoc.createElement("b");
      number.textContent = value;
      line.append(number);
    }
    $("quick-info").append(line);
  }
}

function resetQuick(text = "") {
  clearTimeout(quick.timer);
  quick.generation++;
  quick.quote = null;
  $("quick-confirm").hidden = true;
  $("quick-stop").hidden = true;
  quickInfo(text);
}

function matchesWallet(quote) {
  return quote.network === state.network && quote.network === state.status?.network
    && quote.wallet === state.status.wallet && quote.address === state.status.address
    && quote.wallet === $("wallet-select").value;
}

function requestQuickQuote(delay, attempt = 0) {
  if (state.busy || state.action !== "open" || state.side !== "short") return;
  showOrderPanel();
  resetQuick();
  const raw = $("quick-netuid").value.trim();
  const netuid = Number(raw);
  $("netuid").value = raw;
  const exposure = $("quick-exposure").value.trim();
  const shrink = $("quick-shrink").checked;
  const retry = $("quick-retry").checked;
  const shielded = openShielded();
  if (!raw && delay) {
    return quickInfo(shielded
      ? "输入子网编号后自动报价，确认后才会加密上链。"
      : "输入子网编号后自动报价，当前为明文开空，确认后上链。");
  }
  if (!/^\d+$/.test(raw) || netuid < 1 || netuid > 65535) {
    return quickInfo("请输入 1–65535 的子网编号。", "bad");
  }
  if (!/^\d{1,11}(?:\.\d{1,9})?$/.test(exposure) || Number(exposure) <= 0) {
    return quickInfo("请输入大于 0 的 TAO 敞口，最多 9 位小数。", "bad");
  }
  const generation = quick.generation;
  $("quick-stop").hidden = !retry;
  const progress = attempt ? `第 ${attempt}/24 次重查 · ` : "";
  quickInfo(`SN${netuid} · ${progress}正在查询实时额度和抵押…`);
  // 串行报价，避免慢响应替换服务端最新的单次确认凭据。
  quick.timer = setTimeout(() => {
    quick.pending = quick.pending.then(async () => {
      if (generation !== quick.generation || state.busy) return;
      const quote = await api("/api/quick-short/preview", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ netuid, exposure_tao: exposure, auto_shrink: shrink, shielded }),
        timeoutMs: 15000,
      });
      if (generation !== quick.generation || state.busy) return;
      if (!matchesWallet(quote) || quote.netuid !== netuid) {
        return resetQuick("网络、钱包或子网已变更，请刷新报价。");
      }
      if (quote.status === "insufficient_room") {
        if (!retry || attempt >= 24) {
          $("quick-stop").hidden = true;
          return quickInfo(quote.message + (retry ? "已达重查上限，未下单。" : "未下单。"), "bad");
        }
        quickInfo(`${quote.message}5 秒后第 ${attempt + 1}/24 次重查，仅查额度，不自动下单。`);
        quick.timer = setTimeout(() => {
          if (generation !== quick.generation) return;
          if (!matchesWallet(quote)) return resetQuick("网络或钱包已变更，已停止等待。");
          requestQuickQuote(0, attempt + 1);
        }, 5000);
        return;
      }
      $("quick-stop").hidden = true;
      if (quote.status !== "ready" || !quote.token) return resetQuick("报价不完整，未下单。");
      quick.quote = quote;
      renderQuickQuote(quote, exposure);
      const mode = quote.shielded === false ? "明文" : "加密";
      $("quick-confirm").textContent = `确认${mode}开空 SN${netuid} · ${quote.exposure_tao} TAO`;
      $("quick-confirm").hidden = false;
      quick.timer = setTimeout(() => resetQuick("报价已过期，按回车刷新。"), quote.valid_seconds * 1000);
    }).catch((error) => {
      if (generation === quick.generation) {
        $("quick-stop").hidden = true;
        quickInfo(error.message === "Not Found" ? "请重启桌面「做空借贷」加载抢额功能。" : error.message, "bad");
      }
    });
  }, delay);
}

$("quick-form").addEventListener("input", (event) => {
  if (event.target.id === "open-shield") {
    try { localStorage.setItem("lend.openShielded", openShielded() ? "1" : "0"); } catch { /* 忽略 */ }
  } else if (event.target.id === "quick-exposure") {
    syncQuickExposureButtons();
  }
  highlightSubnet();
  requestQuickQuote(300);
});
$("quick-exposure-row").addEventListener("click", (event) => {
  const button = event.target.closest("[data-exposure]");
  if (!button || state.busy) return;
  $("quick-exposure").value = button.dataset.exposure;
  syncQuickExposureButtons();
  requestQuickQuote($("quick-netuid").value.trim() ? 0 : 1);
});
$("quick-stop").addEventListener("click", () => resetQuick("已停止等待，未下单。"));
$("quick-form").addEventListener("submit", (event) => {
  event.preventDefault();
  requestQuickQuote(0);
});
$("quick-confirm").addEventListener("click", () => {
  const quote = quick.quote;
  if (state.busy || !quote) return;
  if (!matchesWallet(quote)) return resetQuick("网络或钱包已变更，请刷新报价。");
  if (!signing.ready()) {
    // 解锁对话框在主页面；交易面板若在悬浮/桌面窗口里，对话框会被挡在后面看不见。
    if (orderDoc === document) return; // 主页面：ready() 已弹出解锁对话框，等解锁即可。
    try { if (window.opener && !window.opener.closed) window.opener.focus(); } catch { /* 忽略 */ }
    return quickInfo("交易还没解锁：请回到主页面点「解锁交易」，输入密码后再来确认开空。", "bad");
  }
  submit({ token: quote.token }, { quickOrder: quote }).catch((error) => quickInfo(error.message, "bad"));
});

async function submit(body, { quickOrder, closeOrder } = {}) {
  if (state.busy) return;
  if (!quickOrder && !closeOrder && !matchesWallet(body)) {
    throw new Error("网络或钱包已变更，请重新报价。");
  }
  if (!signing.ready()) {
    // 快速开空在调用前已单独提示；这里兜底标准开仓与平仓流程。
    // 解锁对话框在主页面，悬浮/桌面窗口里看不见，明确提示并把主页面带到前台。
    if (orderDoc !== document) {
      try { if (window.opener && !window.opener.closed) window.opener.focus(); } catch { /* 忽略 */ }
      say("交易还没解锁：请回到主页面点「解锁交易」，输入密码解锁后再确认。", "bad");
    }
    return;
  }
  state.busy = true;
  refreshGen++;
  // 确认后即撤下旧按钮，即使节点回执不明也不能再次按同一份报价提交。
  clearPlan();
  resetQuick("输入编号或按回车刷新抢额报价。");
  const notify = closeOrder ? mineMessage : quickOrder ? quickInfo : say;
  const controls = [
    ...document.querySelectorAll("button:enabled:not(#wallet-lock), #wallet-select:enabled"),
    ...orderDoc.querySelectorAll("#order-panel button:enabled, #order-panel :is(input,select):enabled"),
  ];
  controls.forEach((control) => { control.disabled = true; });
  const started = Date.now();
  const prefix = closeOrder ? `SN${closeOrder.netuid} 平仓 · ` : quickOrder ? `SN${quickOrder.netuid} 开空 · ` : "";
  const shielded = closeOrder ? true : quickOrder ? quickOrder.shielded !== false : body.shielded !== false;
  notify(`${prefix}${shielded ? "正在加密提交" : "正在明文提交"}，请勿重复下单。`);
  const timer = setInterval(() => {
    const wait = shielded
      ? "加密单要等出块人解密后才执行，通常半分钟左右。"
      : "明文单一般更快确认，仍以链上执行为准。";
    notify(`${prefix}正在等区块，已过 ${Math.floor((Date.now() - started) / 1000)} 秒。${wait}`);
  }, 500);
  try {
    const path = closeOrder ? "/api/my-shorts/submit" : quickOrder ? "/api/quick-short/submit" : "/api/submit";
    const result = await api(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signing.headers() },
      body: JSON.stringify({ ...body, confirm: true }),
      timeoutMs: 60000,
    });
    notify(`${prefix}已上链 ${result.result.extrinsic_id || ""}`.trim(), "good");
    if (body.side === "long") clearMarket();
    if (closeOrder && mine.data) {
      mine.data.shorts = mine.data.shorts.filter((row) => row.netuid !== closeOrder.netuid);
      renderMine();
    }
  } catch (error) {
    if (error.status === 423) {
      signing.clear();
      signing.render();
      signing.ready();
    }
    throw error;
  } finally {
    clearInterval(timer);
    signing.consumed();
    state.busy = false;
    controls.forEach((control) => { control.disabled = false; });
    refresh({ manual: true });
  }
}

document.querySelectorAll("[data-nav]").forEach((button) => {
  button.addEventListener("click", () => showPage(button.dataset.nav));
});
document.querySelector("table.opens").addEventListener("click", (event) => {
  const header = event.target.closest("th.sortable");
  if (!header) return;
  const key = header.dataset.sort;
  if (state.openSort.key === key) state.openSort.dir = state.openSort.dir === "asc" ? "desc" : "asc";
  else state.openSort = { key, dir: key === "netuid" ? "asc" : "desc" };
  openPager.reset();
  renderOpens();
});
document.querySelector("table.closes").addEventListener("click", (event) => {
  const header = event.target.closest("th.sortable");
  if (!header) return;
  const key = header.dataset.sort;
  if (state.closeSort.key === key) state.closeSort.dir = state.closeSort.dir === "asc" ? "desc" : "asc";
  else state.closeSort = { key, dir: key === "netuid" ? "asc" : "desc" };
  closePager.reset();
  renderCloses();
});
async function switchNetwork(network) {
  if (state.network === network) return;
  signing.lock();
  clearPlan();
  clearMarket();
  clearMine();
  resetQuick("网络切换后请刷新抢额报价。");
  refreshGen++;
  resetRecords("opens");
  resetRecords("closes");
  resetRecords("subnets");
  state.network = network;
  state.opens = [];
  state.closes = [];
  state.markets = [];
  state.marketRules = null;
  for (const fields of Object.values(filters)) fields.reset();
  marketOwners = ownerRequest = null;
  state.history = [];
  renderHistory();
  renderMarkets();
  state.closeScan = null;
  renderCloses();
  state.positions = { shorts: [], borrows: [], longs: [], unrealized_pnl_tao: "0", samples: [], network };
  renderOpens();
  renderPositions();
  const status = await api("/api/network", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ network }),
  });
  state.status = status;
  state.network = status.network;
  renderStatus();
  await refresh({ initialStatus: status });
}
document.getElementById("net-test").addEventListener("click", () => switchNetwork("test").catch((error) => {
  setConn(false, "test");
  say(error.message, "bad");
}));
document.getElementById("net-finney").addEventListener("click", () => switchNetwork("finney").catch((error) => {
  setConn(false, "finney");
  say(error.message, "bad");
}));
document.querySelectorAll("#dock-sides .pick, #sides .pick").forEach((button) => {
  button.addEventListener("click", () => setSide(button.dataset.side));
});
$("trade").addEventListener("input", (event) => {
  clearPlan();
  say("");
  if (event.target.id === "netuid") {
    $("quick-netuid").value = event.target.value;
    if (state.action === "open") clearMarket();
    highlightSubnet();
  }
});
$("trade").addEventListener("submit", (event) => {
  event.preventDefault();
  previewTrade().catch((error) => say(error.message, "bad"));
});
$("amount").addEventListener("input", syncExposureFromAlpha);
$("exposure").addEventListener("input", syncAlphaFromExposure);
$("netuid").addEventListener("change", () => {
  if (state.action === "close") return;
  loadMarket().catch((error) => say(error.message, "bad"));
});
$("quote-btn").addEventListener("click", () => previewTrade().catch((error) => say(error.message, "bad")));
$("market-btn").addEventListener("click", () => loadMarket().catch((error) => say(error.message, "bad")));
document.querySelectorAll("#dock-actions [data-action]").forEach((button) => {
  button.addEventListener("click", () => setAction(button.dataset.action));
});
$("panel-hide").addEventListener("click", hideOrderPanel);
$("panel-pop").addEventListener("click", () => {
  if (!openOrderWindow()) showOrderPanel();
});
$("panel-focus").addEventListener("click", () => focusOrderWindow());
document.getElementById("panel-show").addEventListener("click", () => {
  if (orderWindow && !orderWindow.closed) focusOrderWindow();
  else openOrderWindow() || showOrderPanel();
});
document.querySelector("table.subnets").addEventListener("click", (event) => {
  const header = event.target.closest("th.sortable");
  if (!header) return;
  const key = header.dataset.sort;
  if (state.marketSort.key === key) state.marketSort.dir = state.marketSort.dir === "asc" ? "desc" : "asc";
  else state.marketSort = { key, dir: key === "netuid" ? "asc" : "desc" };
  marketPager.reset();
  renderMarkets();
});
document.body.addEventListener("click", async (event) => {
  const closeTarget = event.target.closest("[data-close-target]");
  if (closeTarget) {
    quoteClose(closeTarget.dataset.closeTarget, Number(closeTarget.dataset.netuid));
    return;
  }
  const subnet = event.target.closest("[data-pick-netuid], #markets tr[data-netuid]");
  if (subnet) return pickSubnet(subnet.dataset.pickNetuid ?? subnet.dataset.netuid);
  const copy = event.target.closest("[data-copy]");
  if (copy) {
    const address = copy.dataset.copy;
    showCopyResult(address, await copyAddress(address));
    return;
  }
  const confirm = event.target.closest("#confirm-btn");
  if (confirm) {
    const plan = JSON.parse($("quote").dataset.plan || "{}");
    submit(plan).catch((error) => say(error.message, "bad"));
    return;
  }
  const close = event.target.closest("[data-close]");
  if (!close || state.busy) return;
  if (state.page === "mine" && (!mine.data || !matchesWallet(mine.data))) {
    return mineMessage("钱包已变更，请刷新仓位。", "bad");
  }
  quoteClose(close.dataset.close, Number(close.dataset.netuid));
});

function applyWallet(result) {
  refreshGen++;
  signing.clear();
  clearMine();
  resetQuick("钱包切换后请刷新抢额报价。");
  clearPlan();
  clearMarket();
  state.status = { network: state.network, ...state.status, ...result };
  state.positions = null;
  renderPositions();
  renderStatus();
}

$("wallet-select").addEventListener("change", async (event) => {
  const name = event.target.value;
  if (!name || name === state.status?.wallet) return;
  signing.lock();
  clearMine();
  resetQuick("钱包切换后请刷新抢额报价。");
  try {
    say(`正在切换到 ${name}…`);
    const result = await api("/api/wallets/select", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    applyWallet(result);
    await refresh();
    say(`已切换开仓地址到 ${result.wallet}。`, "good");
  } catch (error) {
    renderWalletSelect(state.status?.wallets);
    say(error.message, "bad");
  }
});

function syncImportMode() {
  const file = $("import-json-file").files && $("import-json-file").files[0];
  const hasJson = Boolean(file) || Boolean($("import-json-path").value.trim());
  $("import-mnemonic-block").hidden = hasJson;
  if (hasJson) $("import-material").value = "";
}

function openImportModal() {
  $("import-error").textContent = "";
  $("import-material").value = "";
  $("import-json-password").value = "";
  $("import-coldkey-password").value = "";
  $("import-name").value = "";
  $("import-json-path").value = "";
  $("import-json-file").value = "";
  $("import-json-picked").textContent = "";
  syncImportMode();
  $("wallet-modal").hidden = false;
  $("import-address").focus();
}

function closeImportModal() {
  $("wallet-modal").hidden = true;
  $("import-material").value = "";
  $("import-json-password").value = "";
  $("import-coldkey-password").value = "";
  $("import-json-path").value = "";
  $("import-json-file").value = "";
  $("import-json-picked").textContent = "";
  syncImportMode();
}

function readPickedJsonFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读不了这个 JSON 文件。"));
    reader.readAsText(file);
  });
}

$("wallet-import").addEventListener("click", () => openImportModal());
$("import-cancel").addEventListener("click", () => closeImportModal());
$("wallet-modal").addEventListener("click", (event) => {
  if (event.target === $("wallet-modal")) closeImportModal();
});
$("import-json-file").addEventListener("change", () => {
  const file = $("import-json-file").files && $("import-json-file").files[0];
  if (!file) {
    $("import-json-picked").textContent = "";
    syncImportMode();
    return;
  }
  // Chromium 本地文件可能带 path；没有就显示文件名。
  const shown = file.path || file.name;
  $("import-json-picked").textContent = `已选：${shown}（不需要再填私钥）`;
  if (file.path) $("import-json-path").value = file.path;
  $("import-material").value = "";
  syncImportMode();
});
$("import-json-path").addEventListener("input", syncImportMode);

$("import-submit").addEventListener("click", async () => {
  const expected = $("import-address").value.trim();
  const name = $("import-name").value.trim();
  const jsonPassword = $("import-json-password").value;
  const coldkeyPassword = $("import-coldkey-password").value;
  const jsonPath = $("import-json-path").value.trim().replace(/^"|"$/g, "");
  const file = $("import-json-file").files && $("import-json-file").files[0];
  let material = $("import-material").value.trim();
  $("import-error").textContent = "";

  try {
    let payload = {
      expected_address: expected || null,
      name: name || null,
      json_password: jsonPassword || null,
      coldkey_password: coldkeyPassword || null,
    };

    if (jsonPath) {
      payload.json_path = jsonPath;
    } else if (file) {
      const text = (await readPickedJsonFile(file)).trim();
      if (!text.startsWith("{")) {
        $("import-error").textContent = "选中的文件不是 JSON。请选 Talisman 导出的 .json。";
        return;
      }
      payload.material = text;
    } else if (material) {
      if (/^5[A-Za-z0-9]{46,}$/.test(material) && !material.includes(" ") && !material.startsWith("{")) {
        $("import-error").textContent = "助记词框里是地址。JSON 请用文件/路径；地址放到核对地址。";
        return;
      }
      payload.material = material;
    } else {
      $("import-error").textContent = "请选择 JSON 文件、填写本机路径，或粘贴助记词。";
      return;
    }

    if ((payload.json_path || (payload.material && payload.material.startsWith("{"))) && !jsonPassword) {
      $("import-error").textContent = "请填 Talisman 导出这份 JSON 时的密码（不是私钥）。";
      return;
    }

    say("正在写入本机钱包…");
    $("import-submit").disabled = true;
    signing.lock();
    const result = await api("/api/wallets/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      timeoutMs: 50000,
    });
    closeImportModal();
    applyWallet(result);
    say(`已导入并切换到 ${result.wallet}（${shortAddress(result.address)}）。`, "good");
    // 导入成功后不要死等链上刷新；RPC 慢时以前会看起来像「一直没导入成功」。
    refresh().catch(() => {});
  } catch (error) {
    $("import-error").textContent = error.message;
    say(error.message, "bad");
  } finally {
    $("import-submit").disabled = false;
  }
});

$("wallet-add").addEventListener("click", async () => {
  const discovered = (state.status?.wallets?.discovered || [])
    .map((row) => `${row.name}（${shortAddress(row.address)}）`)
    .join("、");
  const hint = discovered
    ? `本机还有未加入：${discovered}\n填文件夹名（如 VIP），或贴该钱包完整地址。`
    : "填本机 ~/.bittensor/wallets 下的文件夹名（如 test1 / VIP）。要新建请点「导入钱包」。";
  const name = window.prompt(hint, "");
  if (!name || !name.trim()) return;
  signing.lock();
  try {
    say("正在添加本机钱包…");
    const result = await api("/api/wallets/add", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name.trim() }),
    });
    applyWallet(result);
    await refresh();
    say(`已加入并切换到 ${result.wallet}。`, "good");
  } catch (error) {
    say(error.message, "bad");
  }
});

$("wallet-remove").addEventListener("click", async () => {
  const name = $("wallet-select").value;
  if (!name) return;
  if (!window.confirm(`把 ${name} 从列表里移出？本机钱包文件不会删除。`)) return;
  try {
    const wallets = await api("/api/wallets/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (state.status) state.status.wallets = wallets;
    renderWalletSelect(wallets);
    say(`已从列表移出 ${name}。`, "good");
  } catch (error) {
    say(error.message, "bad");
  }
});

async function boot() {
  state.network = "finney";
  try {
    const status = await api("/api/network", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ network: "finney" }),
    });
    state.status = status;
    state.network = status.network;
    renderStatus();
    await refresh({ initialStatus: status });
    if (state.page === "trade") loadMarket().catch(() => {});
  } catch (error) {
    setConn(false, "finney");
    rpcNote(backgroundError(error));
  }
}

initFilters();
syncOpenShield();
syncQuickExposureButtons();
try {
  if (localStorage.getItem("lend.panelHidden") === "1") {
    $("order-panel").classList.add("is-hidden");
    state.panelHidden = true;
  }
} catch { /* 默认展开 */ }
syncPanelChrome();
renderOrderMode();
boot();
window.addEventListener("pagehide", () => {
  if (orderWindow && !orderWindow.closed) {
    saveOrderWindowBounds(orderWindow);
    try { orderWindow.close(); } catch { /* 忽略 */ }
  }
});
function pollVisiblePage() {
  if (document.hidden || state.busy || Date.now() < nextPoll) return;
  refresh();
}
document.addEventListener("visibilitychange", pollVisiblePage);
setInterval(pollVisiblePage, 1000);
