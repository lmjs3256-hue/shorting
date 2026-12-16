const state = {
  busy: false,
  status: null,
  positions: null,
  side: "short",
  spot: 0,
  linking: false,
  opens: [],
  closes: [],
  closeScan: null,
  network: "finney",
  openSort: { key: "proceeds_tao", dir: "desc" },
  closeSort: { key: "block", dir: "desc" },
};

const $ = (id) => document.getElementById(id);

function escapeHtml(text) {
  return String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function tao(value) {
  if (value === null || value === undefined || value === "") return "—";
  const number = Number(value);
  if (!Number.isFinite(number)) return escapeHtml(value);
  return number.toLocaleString("zh-CN", { maximumFractionDigits: 6 });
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

function sizeText(number) {
  if (!Number.isFinite(number)) return "";
  const rounded = Math.round(number * 1e6) / 1e6;
  return String(rounded);
}

function subnetLabel(netuid, name) {
  const title = (name || "").trim();
  return title ? `${netuid} · ${escapeHtml(title)}` : String(netuid);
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
  if (days > 0) return `${days} 天 ${hours} 小时`;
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
      const error = new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
      error.status = response.status;
      throw error;
    }
    return body;
  } catch (error) {
    if (error && error.name === "AbortError") {
      throw new Error(`请求超时（${Math.round(wait / 1000)} 秒）。服务可能卡住，请用桌面快捷方式重开后再试。`);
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
      note.textContent = `${lease.once ? "仅下一笔" : "已解锁"} · ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒后锁定`;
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
  if (name !== "trade") resetQuick("已停止抢额报价，按回车重新查询。");
  const leavingMine = mineVisible() && name !== "mine";
  if (leavingMine) clearMine();
  document.querySelectorAll("[data-page]").forEach((section) => {
    section.hidden = section.dataset.page !== name;
    if (section.hidden && recordLoads.has(section.dataset.page)) resetRecords(section.dataset.page);
  });
  document.querySelectorAll("[data-nav]").forEach((button) => {
    button.classList.toggle("is-on", button.dataset.nav === name);
  });
  if (name === "mine") refreshGen++;
  if (recordPaths[name]) loadRecords(name);
  if (leavingMine) {
    refresh().catch((error) => say(error.message, "bad"));
  }
}

let refreshGen = 0;
const recordPaths = { mine: "/api/my-shorts", opens: "/api/open-shorts", closes: "/api/closes" };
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
  recordLoads.set(page, request);
  const info = $(`${page}-update`);
  if (manual) setRefreshBusy(page, true);
  if (manual || !info.textContent) {
    info.dataset.state = "loading";
    info.textContent = "正在获取最新记录…";
  }
  try {
    const data = await api(recordPaths[page], {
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
    } else if (page === "opens") {
      state.opens = data.rows;
      renderOpens();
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
    const text = error.message === "Not Found" ? "请重启桌面「做空借贷」加载新功能。" : error.message;
    info.dataset.state = "error";
    info.textContent = `刷新失败：${text}`;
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
  const netuidQuery = ($("close-filter-netuid").value || "").trim();
  const addressTail = ($("close-filter-addr").value || "").trim().toLowerCase();
  const filtering = netuidQuery !== "" || addressTail !== "";
  const rows = state.closes
    .filter((row) => !row.network || row.network === state.network)
    .filter((row) => {
      if (netuidQuery && String(row.netuid) !== netuidQuery) return false;
      if (addressTail && !String(row.coldkey).toLowerCase().endsWith(addressTail)) return false;
      return true;
    })
    .sort((a, b) => (Number(a[key]) - Number(b[key])) * mul);
  const labels = { block: "时间", netuid: "子网", entry_price: "开空价格", close_price: "平仓价格", pnl_tao: "盈亏" };
  document.querySelectorAll("table.closes th.sortable").forEach((header) => {
    const sort = header.dataset.sort;
    const mark = sort === key ? (dir === "asc" ? " ↑" : " ↓") : "";
    header.textContent = labels[sort] + mark;
  });
  const sideName = { short: "做空", borrow: "借贷", long: "做多" };
  const visible = closePager.slice(rows, state.closes.length);
  $("closes").innerHTML = visible.map(({ row, number }) => `
    <tr class="${row.mine ? "mine" : ""}">
      <td class="c-index">${number}</td>
      <td>${whenText(row)}</td>
      <td class="method-${row.method}">${closeMethods[row.method] || row.method}</td>
      <td>${sideName[row.side] || row.side}</td>
      <td>${subnetLabel(row.netuid, row.name)}</td>
      <td>${addressButton(row)}</td>
      <td>${row.alpha ? `${tao(row.alpha)} α` : "—"}</td>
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
  const filter = $("mine-filter").value.trim();
  const match = (row) => !filter || String(row.netuid) === filter;
  $("mine-wallet").textContent = `${data.network === "finney" ? "主网" : "测试网"} · ${data.wallet}`;
  $("mine-address").hidden = false;
  $("mine-address").textContent = `${shortAddress(data.address)} 复制`;
  $("mine-address").dataset.copy = data.address;
  $("mine-status").textContent = `区块 ${data.block} · 共 ${data.shorts.length} 笔未平`;
  $("mine-scan").textContent = `最近 100 笔已索引记录${data.catching_up ? " · 历史补录中" : ""}`;
  const live = mineOpenPager.slice(data.shorts.filter(match), data.shorts.length);
  const closed = mineClosedPager.slice(data.closed.filter(match), data.closed.length);
  $("mine-open").innerHTML = live.map(({ row, number }) => `
    <tr>
      <td class="c-index">${number}</td>
      <td>SN${row.netuid}</td><td>#${row.opened_at}</td><td>${tao(row.amount_alpha)}</td>
      <td>${tao5(row.entry_price)}</td><td>${tao5(row.spot_price)}</td>
      <td>${tao2(row.debt_value_tao)}</td><td>${tao2(row.collateral_tao)}</td>
      <td>${row.quote_error ? "报价失败" : tao2(row.quote?.refund_tao)}</td>
      <td class="${cls(row.pnl_tao)}">${tao2(row.pnl_tao)}</td>
      <td>${row.overdue ? "已到期" : duration(row.seconds_left)}</td>
      <td><button type="button" data-mine-close="${row.netuid}">加密平仓</button></td>
    </tr>`).join("") || `<tr><td colspan="12" class="empty">${filter ? "没有符合条件的未平空单。" : "当前钱包没有未平空单。"}</td></tr>`;
  $("mine-closed").innerHTML = closed.map(({ row, number }) => `
    <tr>
      <td class="c-index">${number}</td>
      <td>SN${row.netuid}</td><td>${whenText(row)}</td><td>${closeMethods[row.method] || "其他"}</td>
      <td>${tao(row.alpha)}</td><td>${price5(row, "entry_price")}</td><td>${price5(row, "close_price")}</td>
      <td>${refundText(row)}</td><td class="${cls(row.pnl_tao)}">${tao2(row.pnl_tao)}</td>
    </tr>`).join("") || `<tr><td colspan="9" class="empty">已索引范围内没有匹配的平仓记录。</td></tr>`;
}

$("mine-filter").addEventListener("input", () => {
  mineOpenPager.reset();
  mineClosedPager.reset();
  renderMine();
});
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
  const netuidQuery = ($("filter-netuid").value || "").trim();
  const addressTail = ($("filter-addr").value || "").trim().toLowerCase();
  const filtering = netuidQuery !== "" || addressTail !== "";
  const rows = state.opens
    .filter((row) => !row.network || row.network === state.network)
    .filter((row) => {
      if (!filtering) return true;
      if (row.side !== "short") return false;
      if (netuidQuery && String(row.netuid) !== netuidQuery) return false;
      if (addressTail && !String(row.coldkey).toLowerCase().endsWith(addressTail)) return false;
      return true;
    })
    .sort((a, b) => (Number(a[key]) - Number(b[key])) * mul);
  const labels = {
    netuid: "子网",
    opened_at: "开仓时间",
    proceeds_tao: "开空额度",
    room_tao: "剩余额度",
    pnl_tao: "盈亏",
  };
  document.querySelectorAll("table.opens th.sortable").forEach((header) => {
    const sort = header.dataset.sort;
    const mark = sort === key ? (dir === "asc" ? " ↑" : " ↓") : "";
    header.textContent = labels[sort] + mark;
  });
  const sideName = { short: "做空", borrow: "借贷", long: "做多" };
  const visible = openPager.slice(rows, state.opens.length);
  $("opens").innerHTML = visible.map(({ row, number }) => `
    <tr class="${row.mine ? "mine" : ""}">
      <td class="c-index">${number}</td>
      <td>${sideName[row.side] || "做空"}</td>
      <td>${subnetLabel(row.netuid, row.name)}</td>
      <td>${tao5(row.spot_price)}</td>
      <td>${addressButton(row)}</td>
      <td>${tao(row.alpha)}${row.side === "short" ? " α" : " α"}</td>
      <td>${tao2(row.proceeds_tao)}</td>
      <td>${tao5(row.entry_price)}</td>
      <td>${tao(row.collateral_tao)}</td>
      <td>${tao(row.room_tao)}</td>
      <td class="${cls(row.pnl_tao)}">${tao2(row.pnl_tao)}</td>
      <td>${duration(row.seconds_ago)}前</td>
    </tr>`).join("") || `<tr><td colspan="12" class="empty">${filtering ? "没有符合筛选的空单。" : "这个网络现在没有未平仓位。"}</td></tr>`;
}

function setSide(side) {
  state.side = side;
  document.querySelectorAll("#sides .pick").forEach((button) => {
    button.classList.toggle("is-on", button.dataset.side === side);
  });
  const short = side === "short";
  $("amount-name").textContent = short ? "卖出 alpha" : "借入 TAO";
  $("exposure-label").classList.toggle("is-hidden", !short);
  $("amount-hint").textContent = short
    ? "敞口按这个子网的当前价格估算。提交时按左边的 alpha 数量卖出。"
    : "这里填要借出的 TAO。最小仓位是 10 TAO。";
  if (short) syncExposureFromAlpha();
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
  if (quick.quote && !matchesWallet(quick.quote)) resetQuick("网络或钱包已变更，请刷新报价。");
  if (mine.data && !matchesWallet(mine.data)) clearMine();
  const pill = (on, name) => `<span class="pill ${on ? "on" : "off"}">${name} ${on ? "可开" : "已关"}</span>`;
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
    ? `主网可开空、平空，花的是真实 TAO。当前钱包 ${walletName}。`
    : `测试网可以开仓和平仓。当前钱包 ${walletName}。`;
  const pnl = state.positions ? state.positions.unrealized_pnl_tao : null;
  $("stats").innerHTML = `
    <span class="metric">钱包 <b>${escapeHtml(walletName)}</b></span>
    <span class="metric">地址 <button type="button" class="copy" data-copy="${status.address}">${shortAddress(status.address)} 复制</button></span>
    <span class="metric">可用 <b>${tao2(status.free_tao)}</b></span>
    <span class="metric">浮动盈亏 <b class="${cls(pnl)}">${tao2(pnl)}</b></span>
    <span class="metric">区块 <b>${status.block}</b></span>
    <span class="metric">最小仓 <b>${tao2(status.min_notional_tao)}</b></span>
  `;
}

function positionRow(row) {
  const side = row.side === "short" ? "做空" : row.side === "borrow" ? "借贷" : "做多";
  const qty = row.side === "short" ? `${tao(row.amount_alpha)} α` : `${tao(row.amount_tao)} τ`;
  const exposure = row.side === "short" ? tao2(row.debt_value_tao) : tao2(row.collateral_value_tao);
  const collateral = row.side === "short" ? tao(row.collateral_tao) : tao(row.collateral_alpha);
  const refund = row.side === "short"
    ? tao(row.quote && row.quote.refund_tao)
    : tao(row.quote && row.quote.repay_tao);
  const pnl = row.side === "short" ? tao2(row.pnl_tao) : tao2(row.pnl_alpha);
  const error = row.quote_error ? ` title="${row.quote_error.replaceAll('"', "'")}"` : "";
  return `<tr${error}>
    <td>${side}</td>
    <td>${row.netuid}</td>
    <td>${qty}</td>
    <td>${exposure}</td>
    <td>${collateral}</td>
    <td>${refund}</td>
    <td class="${cls(pnl)}">${pnl}</td>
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
    <div class="box"><span>浮动盈亏合计</span><b class="${cls(pnl)}">${tao2(pnl)} TAO</b></div>
    <div class="box"><span>开仓子网</span><b>${rows.length}</b></div>
    <div class="box"><span>锁定抵押</span><b>${tao(collateral)}</b></div>
    <div class="box"><span>现在全平大约退回</span><b>${tao(refund)}</b></div>
    ${entry == null ? "" : `<div class="box"><span>相对开仓</span><b class="${cls(entry)}">${tao2(entry)} TAO</b></div>`}
    <div class="strip">${chips || `<span>还没有开仓</span>`}</div>`;
}

function renderPositions() {
  const data = state.positions;
  const rows = data ? [...data.shorts, ...data.borrows, ...data.longs] : [];
  renderOverview(rows);
  $("positions").innerHTML = rows.length
    ? rows.map(positionRow).join("")
    : `<tr><td colspan="10" class="empty">现在没有持仓。</td></tr>`;
  drawChart(data ? data.samples : []);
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
  const blocked = (plan.reasons && plan.reasons.length ? plan.reasons : plan.violations || [])
    .map((item) => `<span class="down">${escapeHtml(item)}</span>`).join("");
  const fee = plan.fee_tao != null ? `<span>手续费 <b>${tao(plan.fee_tao)}</b></span>` : "";
  const button = plan.ok ? `<button type="button" id="confirm-btn">确认上链</button>` : "";
  const cells = Object.entries(plan.preview || {}).map(([key, value]) => {
    const label = (plan.labels && plan.labels[key]) || key;
    return `<span>${escapeHtml(label)} <b>${tao(value)}</b></span>`;
  }).join("");
  const actionLabel = plan.action === "close" ? "平仓" : "开仓";
  const shield = plan.shielded === false
    ? `<span class="down">明文提交</span>`
    : `<span>MevShield 加密${plan.action === "close" ? "（平仓强制）" : ""}</span>`;
  const wallet = plan.wallet
    ? `<span>钱包 <b>${escapeHtml(plan.wallet)}</b> ${plan.address ? shortAddress(plan.address) : ""}</span>`
    : "";
  $("quote").innerHTML = `<b>SN${plan.netuid} · ${plan.side_label}${actionLabel}</b>${wallet}${shield}${cells}${fee}${blocked}${button}`;
  $("quote").dataset.plan = JSON.stringify({
    side: plan.side,
    action: plan.action,
    netuid: plan.netuid,
    amount: plan.amount,
    network: plan.network,
    wallet: plan.wallet,
    address: plan.address,
  });
}

function renderMarket(market) {
  state.spot = Number(market.spot_price) || 0;
  syncExposureFromAlpha();
  $("market").innerHTML = `
    <span>子网 <b>${subnetLabel(market.netuid, market.name)}</b></span>
    <span>价格 <b>${tao(market.spot_price)}</b></span>
    <span>池内 <b>${tao(market.pool_tao)}</b></span>
    <span>已质押 <b>${tao(market.staked_alpha)}</b></span>
    <span>还能做空 <b>${tao(market.short_room_tao)}</b></span>`;
}

function renderMarkets(rows) {
  state.markets = rows;
  $("markets").innerHTML = rows.map((row) => `
    <tr data-netuid="${row.netuid}">
      <td>${subnetLabel(row.netuid, row.name)}</td>
      <td>${tao(row.spot_price)}</td>
      <td>${tao(row.pool_tao)}</td>
      <td>${(row.short_base_rate_bps / 100).toFixed(2)}%</td>
      <td>${tao(row.short_room_tao)}</td>
      <td>${(row.long_base_rate_bps / 100).toFixed(2)}%</td>
      <td>${tao(row.long_room_tao)}</td>
    </tr>`).join("") || `<tr><td colspan="7">没有读到有池子的子网。</td></tr>`;
}

function renderHistory(rows) {
  const names = { short: "做空", borrow: "借贷", long: "做多", open: "开仓", close: "平仓", ended: "链上结束" };
  $("history").innerHTML = rows.length ? rows.map((row) => `
    <article class="history-row">
      <strong>${row.ts.replace("T", " ").replace("+00:00", " UTC")} · ${names[row.side] || row.side} ${names[row.action] || row.action} · 子网 ${row.netuid}</strong>
      <p class="hint">${row.success ? "成功" : "失败"}${row.extrinsic_id ? " · " + escapeHtml(row.extrinsic_id) : ""} ${escapeHtml(row.detail.note || row.detail.message || "")}</p>
    </article>`).join("") : `<p class="empty">还没有从这页提交过。</p>`;
}

function say(text, kind) {
  $("message").className = `message ${kind || ""}`;
  $("message").textContent = text;
}

async function loadMarket() {
  const market = await api(`/api/market?netuid=${Number($("netuid").value)}`);
  renderMarket(market);
}

async function refresh() {
  if (state.busy) return;
  if (mineVisible()) return loadRecords("mine");
  const ticket = ++refreshGen;
  const network = state.network;
  const headers = signing.headers();
  const [status, positions, history] = await Promise.all([
    api("/api/status", { headers }),
    api("/api/positions"),
    api("/api/history"),
  ]);
  if (ticket !== refreshGen) return;
  if (status.network !== network) return;
  if (positions.network && positions.network !== network) return;
  if (history.network && history.network !== network) return;
  signing.sync(headers, status);
  state.status = status;
  state.positions = positions;
  renderStatus();
  renderPositions();
  renderHistory(history.rows);
}

async function previewOpen() {
  say(state.network === "finney" ? "正在向主网报价…" : "正在向测试网报价…");
  const plan = await api("/api/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      side: state.side,
      action: "open",
      netuid: Number($("netuid").value),
      amount: $("amount").value.trim(),
    }),
  });
  renderQuote(plan);
  const reason = (plan.reasons && plan.reasons.length) ? plan.reasons.join(" ") : "报价没有通过。";
  say(plan.ok ? "报价好了。确认后才会上链。" : reason, plan.ok ? "good" : "bad");
}

const quick = { generation: 0, timer: null, quote: null, pending: Promise.resolve() };

function quickInfo(text, kind = "") {
  $("quick-info").className = `hint ${kind}`;
  $("quick-info").textContent = text;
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
  if (state.busy) return;
  resetQuick();
  const raw = $("quick-netuid").value.trim();
  const netuid = Number(raw);
  const exposure = $("quick-exposure").value.trim();
  const shrink = $("quick-shrink").checked;
  const retry = $("quick-retry").checked;
  if (!raw && delay) return quickInfo("输入子网编号后自动报价，确认后才会加密上链。");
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
        body: JSON.stringify({ netuid, exposure_tao: exposure, auto_shrink: shrink }), timeoutMs: 15000,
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
      const network = quote.network === "finney" ? "主网 · 真实 TAO" : "测试网";
      const fee = quote.fee_tao == null ? "" : ` · 手续费 ${quote.fee_tao} TAO`;
      const adjusted = quote.shrunk ? `已缩单 ${exposure} → ${quote.exposure_tao} TAO · ` : "";
      quickInfo(`${adjusted}${network} · ${shortAddress(quote.address)} · 剩余 ${quote.room_tao} TAO · 卖出 ${quote.amount} α`
        + ` · 预计所得 ${quote.proceeds_tao} TAO · 另锁抵押 ${quote.collateral_tao} TAO${fee}`
        + ` · MevShield 加密 · 容差 5% · ${quote.valid_seconds} 秒内有效`);
      $("quick-confirm").textContent = `确认开空 SN${netuid} · ${quote.exposure_tao} TAO`;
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

$("quick-form").addEventListener("input", () => requestQuickQuote(300));
$("quick-stop").addEventListener("click", () => resetQuick("已停止等待，未下单。"));
$("quick-form").addEventListener("submit", (event) => {
  event.preventDefault();
  requestQuickQuote(0);
});
$("quick-confirm").addEventListener("click", () => {
  const quote = quick.quote;
  if (state.busy || !quote) return;
  if (!matchesWallet(quote)) return resetQuick("网络或钱包已变更，请刷新报价。");
  submit({ token: quote.token }, { quickOrder: quote }).catch((error) => quickInfo(error.message, "bad"));
});

async function submit(body, { quickOrder, closeOrder } = {}) {
  if (state.busy) return;
  if (!quickOrder && !closeOrder && !matchesWallet(body)) {
    throw new Error("网络或钱包已变更，请重新报价。");
  }
  if (!signing.ready()) return;
  state.busy = true;
  resetQuick("输入编号或按回车刷新抢额报价。");
  const notify = closeOrder ? mineMessage : quickOrder ? quickInfo : say;
  const controls = document.querySelectorAll("button:enabled:not(#wallet-lock), #wallet-select:enabled, #quick-form input:enabled");
  controls.forEach((control) => { control.disabled = true; });
  const started = Date.now();
  const prefix = closeOrder ? `SN${closeOrder.netuid} 平仓 · ` : quickOrder ? `SN${quickOrder.netuid} 开空 · ` : "";
  notify(`${prefix}正在加密提交，请勿重复下单。`);
  const timer = setInterval(() => {
    notify(`${prefix}正在等区块，已过 ${Math.floor((Date.now() - started) / 1000)} 秒。加密单要等出块人解密后才执行，通常半分钟左右。`);
  }, 500);
  try {
    const path = closeOrder ? "/api/my-shorts/submit" : quickOrder ? "/api/quick-short/submit" : "/api/submit";
    const result = await api(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...signing.headers() },
      body: JSON.stringify({ ...body, confirm: true }),
    });
    notify(`${prefix}已上链 ${result.result.extrinsic_id || ""}`.trim(), "good");
    if (closeOrder && mine.data) {
      mine.data.shorts = mine.data.shorts.filter((row) => row.netuid !== closeOrder.netuid);
      renderMine();
    }
    $("quote").innerHTML = "";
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
    refresh().catch((error) => say(`持仓刷新失败：${error.message}`, "bad"));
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
for (const id of ["filter-netuid", "filter-addr"]) {
  $(id).addEventListener("input", () => { openPager.reset(); renderOpens(); });
}
document.querySelector("table.closes").addEventListener("click", (event) => {
  const header = event.target.closest("th.sortable");
  if (!header) return;
  const key = header.dataset.sort;
  if (state.closeSort.key === key) state.closeSort.dir = state.closeSort.dir === "asc" ? "desc" : "asc";
  else state.closeSort = { key, dir: key === "netuid" ? "asc" : "desc" };
  closePager.reset();
  renderCloses();
});
for (const id of ["close-filter-netuid", "close-filter-addr"]) {
  $(id).addEventListener("input", () => { closePager.reset(); renderCloses(); });
}
async function switchNetwork(network) {
  if (state.network === network) return;
  signing.lock();
  $("quote").innerHTML = "";
  clearMine();
  resetQuick("网络切换后请刷新抢额报价。");
  refreshGen++;
  resetRecords("opens");
  resetRecords("closes");
  state.network = network;
  state.opens = [];
  state.closes = [];
  state.closeScan = null;
  $("filter-netuid").value = "";
  $("filter-addr").value = "";
  $("close-filter-netuid").value = "";
  $("close-filter-addr").value = "";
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
  await Promise.all([refresh(), loadRecords("opens"), loadRecords("closes")]);
}
document.getElementById("net-test").addEventListener("click", () => switchNetwork("test").catch((error) => {
  setConn(false, "test");
  say(error.message, "bad");
}));
document.getElementById("net-finney").addEventListener("click", () => switchNetwork("finney").catch((error) => {
  setConn(false, "finney");
  say(error.message, "bad");
}));
document.querySelectorAll(".pick").forEach((button) => {
  button.addEventListener("click", () => setSide(button.dataset.side));
});
$("amount").addEventListener("input", syncExposureFromAlpha);
$("exposure").addEventListener("input", syncAlphaFromExposure);
$("netuid").addEventListener("change", () => loadMarket().catch((error) => say(error.message, "bad")));
$("quote-btn").addEventListener("click", () => previewOpen().catch((error) => say(error.message, "bad")));
$("market-btn").addEventListener("click", () => loadMarket().catch((error) => say(error.message, "bad")));
$("scan-btn").addEventListener("click", () => {
  $("scan-btn").disabled = true;
  api("/api/markets")
    .then((body) => renderMarkets(body.rows))
    .catch((error) => say(error.message, "bad"))
    .finally(() => { $("scan-btn").disabled = false; });
});
$("filter").addEventListener("input", () => {
  const query = $("filter").value.trim().toLowerCase();
  document.querySelectorAll("#markets tr").forEach((row) => {
    row.hidden = query !== "" && !row.innerText.toLowerCase().includes(query);
  });
});
$("markets").addEventListener("click", (event) => {
  const row = event.target.closest("tr[data-netuid]");
  if (!row) return;
  $("netuid").value = row.dataset.netuid;
  showPage("trade");
  loadMarket().catch((error) => say(error.message, "bad"));
});
document.body.addEventListener("click", async (event) => {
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
  if (!close) return;
  const side = close.dataset.close;
  const netuid = Number(close.dataset.netuid);
  api("/api/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ side, action: "close", netuid }),
  }).then((plan) => {
    $("netuid").value = netuid;
    showPage("trade");
    renderQuote(plan);
    say("平仓报价在左边，确认后加密上链。", "good");
  }).catch((error) => say(error.message, "bad"));
});

function applyWallet(result) {
  refreshGen++;
  signing.clear();
  clearMine();
  resetQuick("钱包切换后请刷新抢额报价。");
  $("quote").innerHTML = "";
  state.status = { network: state.network, ...state.status, ...result };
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
    await refresh();
    loadMarket().catch(() => {});
    api("/api/markets").then((body) => renderMarkets(body.rows)).catch(() => {});
  } catch (error) {
    setConn(false, "finney");
    say(error.message, "bad");
  }
}

setSide("short");
boot();
setInterval(() => {
  refresh().catch((error) => {
    setConn(false, state.network);
    say(error.message, "bad");
  });
  loadRecords("opens");
  loadRecords("closes");
}, 8000);
