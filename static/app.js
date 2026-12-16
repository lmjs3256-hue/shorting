const state = {
  busy: false,
  status: null,
  positions: null,
  side: "short",
  spot: 0,
  linking: false,
  opens: [],
  network: "test",
  openSort: { key: "proceeds_tao", dir: "desc" },
};

const $ = (id) => document.getElementById(id);

function tao(value) {
  if (value === null || value === undefined || value === "") return "—";
  const number = Number(value);
  if (!Number.isFinite(number)) return String(value);
  return number.toLocaleString("zh-CN", { maximumFractionDigits: 6 });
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
  return title ? `${netuid} · ${title}` : String(netuid);
}

function shortAddress(address) {
  if (!address || address.length < 8) return address || "";
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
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

async function api(path, options) {
  const response = await fetch(path, options);
  const text = await response.text();
  let body = {};
  if (text) body = JSON.parse(text);
  if (!response.ok) {
    const detail = body.detail || body.message || response.statusText;
    throw new Error(typeof detail === "string" ? detail : JSON.stringify(detail));
  }
  return body;
}

function showPage(name) {
  document.querySelectorAll("[data-page]").forEach((section) => {
    section.hidden = section.dataset.page !== name;
  });
  document.querySelectorAll("[data-nav]").forEach((button) => {
    button.classList.toggle("is-on", button.dataset.nav === name);
  });
  if (name === "opens") loadOpens().catch((error) => say(error.message, "bad"));
}

let refreshGen = 0;
let opensGen = 0;

function renderOpens() {
  const { key, dir } = state.openSort;
  const mul = dir === "asc" ? 1 : -1;
  const rows = state.opens
    .filter((row) => !row.network || row.network === state.network)
    .sort((a, b) => (Number(a[key]) - Number(b[key])) * mul);
  const labels = {
    netuid: "子网",
    opened_at: "开仓时间",
    proceeds_tao: "开空金额",
    room_tao: "剩余额度",
    pnl_tao: "盈亏",
  };
  document.querySelectorAll("table.opens th.sortable").forEach((header) => {
    const sort = header.dataset.sort;
    const mark = sort === key ? (dir === "asc" ? " ↑" : " ↓") : "";
    header.textContent = labels[sort] + mark;
  });
  const sideName = { short: "做空", borrow: "借贷", long: "做多" };
  $("opens").innerHTML = rows.length ? rows.map((row) => `
    <tr class="${row.mine ? "mine" : ""}">
      <td>${sideName[row.side] || "做空"}</td>
      <td>${subnetLabel(row.netuid, row.name)}</td>
      <td><button type="button" class="copy" data-copy="${row.coldkey}">${row.mine ? "我的 " : ""}${shortAddress(row.coldkey)}</button></td>
      <td>${tao(row.alpha)}${row.side === "short" ? " α" : " α"}</td>
      <td>${tao2(row.proceeds_tao)}</td>
      <td>${tao(row.collateral_tao)}</td>
      <td>${tao(row.room_tao)}</td>
      <td class="${cls(row.pnl_tao)}">${tao2(row.pnl_tao)}</td>
      <td>${duration(row.seconds_ago)}前</td>
    </tr>`).join("") : `<tr><td colspan="9" class="empty">这个网络现在没有未平仓位。</td></tr>`;
}

async function loadOpens() {
  const ticket = ++opensGen;
  const network = state.network;
  const body = await api("/api/open-shorts");
  if (ticket !== opensGen || body.network !== network) return;
  state.opens = body.rows || [];
  renderOpens();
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

function renderStatus() {
  const status = state.status;
  if (!status) return;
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
  document.querySelector(".eyebrow").textContent = "test1";
  $("net-note").textContent = status.network === "finney"
    ? "主网可开空、平空，花的是真实 TAO。钱包是 test1。"
    : "测试网可以开仓和平仓。";
  const pnl = state.positions ? state.positions.unrealized_pnl_tao : null;
  $("stats").innerHTML = `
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
    .map((item) => `<span class="down">${item}</span>`).join("");
  const fee = plan.fee_tao != null ? `<span>手续费 <b>${tao(plan.fee_tao)}</b></span>` : "";
  const button = plan.ok ? `<button type="button" id="confirm-btn">确认上链</button>` : "";
  const cells = Object.entries(plan.preview || {}).map(([key, value]) => {
    const label = (plan.labels && plan.labels[key]) || key;
    return `<span>${label} <b>${tao(value)}</b></span>`;
  }).join("");
  $("quote").innerHTML = `<b>${plan.side_label}${plan.action === "close" ? "平仓" : "开仓"}</b>${cells}${fee}${blocked}${button}`;
  $("quote").dataset.plan = JSON.stringify({
    side: plan.side,
    action: plan.action,
    netuid: Number($("netuid").value),
    amount: plan.action === "close" ? null : $("amount").value.trim(),
  });
}

function renderMarket(market) {
  state.spot = Number(market.spot_price) || 0;
  syncExposureFromAlpha();
  $("market").innerHTML = `
    <span>子网 <b>${market.netuid} ${market.name || ""}</b></span>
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
      <p class="hint">${row.success ? "成功" : "失败"}${row.extrinsic_id ? " · " + row.extrinsic_id : ""} ${row.detail.note || row.detail.message || ""}</p>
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
  const ticket = ++refreshGen;
  const network = state.network;
  const [status, positions, history] = await Promise.all([
    api("/api/status"),
    api("/api/positions"),
    api("/api/history"),
  ]);
  if (ticket !== refreshGen) return;
  if (status.network !== network) return;
  if (positions.network && positions.network !== network) return;
  if (history.network && history.network !== network) return;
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

async function submit(body) {
  state.busy = true;
  document.querySelectorAll("button").forEach((button) => { button.disabled = true; });
  const started = Date.now();
  const timer = setInterval(() => {
    say(`正在等区块，已过 ${Math.floor((Date.now() - started) / 1000)} 秒。加密单要等出块人解密后才执行，通常半分钟左右。`);
  }, 500);
  try {
    const result = await api("/api/submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, confirm: true }),
    });
    say(`已上链 ${result.result.extrinsic_id || ""}`.trim(), "good");
    $("quote").innerHTML = "";
  } finally {
    clearInterval(timer);
    state.busy = false;
    document.querySelectorAll("button").forEach((button) => { button.disabled = false; });
    await refresh();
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
  renderOpens();
});
$("opens-refresh").addEventListener("click", () => loadOpens().catch((error) => say(error.message, "bad")));
async function switchNetwork(network) {
  if (state.network === network) return;
  refreshGen++;
  opensGen++;
  state.network = network;
  state.opens = [];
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
  await refresh();
  if (!document.querySelector("[data-page=opens]").hidden) await loadOpens();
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
    await navigator.clipboard.writeText(copy.dataset.copy);
    say("地址已复制。", "good");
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
    say("平仓报价在左边。确认后才会上链。", "good");
  }).catch((error) => say(error.message, "bad"));
});

setSide("short");
refresh().catch((error) => {
  setConn(false, state.network);
  say(error.message, "bad");
});
loadMarket().catch(() => {});
api("/api/markets").then((body) => renderMarkets(body.rows)).catch(() => {});
setInterval(() => {
  refresh().catch((error) => {
    setConn(false, state.network);
    say(error.message, "bad");
  });
  const opens = document.querySelector("[data-page=opens]");
  if (opens && !opens.hidden) loadOpens().catch(() => {});
}, 8000);
