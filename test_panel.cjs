// 离线挂载真实页面，所有请求由本测试模拟，不访问钱包、服务或节点。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { JSDOM } = require("jsdom");

const source = (file) => readFileSync(join(__dirname, "static", file), "utf8");
const tick = () => new Promise((resolve) => setImmediate(resolve));
const status = {
  network: "finney", wallet: "demo", address: "mock-account",
  wallets: { active: "demo", items: [{ name: "demo" }] },
  wallet_encrypted: true, signing_available: true,
};
const row = { netuid: 28, name: "Demo", coldkey: "mockaccount", side: "short", opened_at: 3 };
const long = { ...row, side: "long", collateral_alpha: "20" };
const mixed = [row, long, { ...long, netuid: 29 }, { ...long, coldkey: "another" }];

async function setup(t, encrypted = true) {
  const { window } = new JSDOM(source("index.html"), {
    runScripts: "outside-only", url: "http://127.0.0.1:8771/",
  });
  t.after(() => window.close());
  const popups = [];
  const opens = [];
  Object.defineProperty(window, "screen", {
    value: { availWidth: 1920, availHeight: 1080, width: 1920, height: 1080 },
    configurable: true,
  });
  window.open = (_url, _name, features = "") => {
    opens.push(String(features || ""));
    const child = new JSDOM("<!DOCTYPE html><html><head></head><body></body></html>", {
      url: "http://127.0.0.1:8771/trade-panel",
    });
    const win = child.window;
    let closed = false;
    let left = 0;
    let top = 0;
    let width = 400;
    let height = 760;
    const read = (key, fallback) => {
      const match = String(features).match(new RegExp(`${key}=(-?\\d+)`));
      return match ? Number(match[1]) : fallback;
    };
    left = read("left", left);
    top = read("top", top);
    width = read("width", width);
    height = read("height", height);
    Object.defineProperty(win, "closed", { get: () => closed, configurable: true });
    Object.defineProperty(win, "screenX", { get: () => left, configurable: true });
    Object.defineProperty(win, "screenY", { get: () => top, configurable: true });
    Object.defineProperty(win, "screenLeft", { get: () => left, configurable: true });
    Object.defineProperty(win, "screenTop", { get: () => top, configurable: true });
    Object.defineProperty(win, "outerWidth", { get: () => width, configurable: true });
    Object.defineProperty(win, "outerHeight", { get: () => height, configurable: true });
    win.close = () => { closed = true; };
    win.focus = () => {};
    win.moveTo = (x, y) => { left = x; top = y; };
    win.resizeTo = (w, h) => { width = w; height = h; };
    popups.push(win);
    t.after(() => { try { win.close(); child.window.close(); } catch { /* 忽略 */ } });
    return win;
  };
  const $ = (selector) => {
    for (const win of [window, ...popups]) {
      if (win.closed) continue;
      const node = win.document.querySelector(selector);
      if (node) return node;
    }
    return null;
  };
  const calls = [];
  const errors = [];
  window.addEventListener("error", (event) => errors.push(event.message));
  t.after(() => assert.deepEqual(errors, []));
  window.matchMedia = () => ({ matches: false });
  window.HTMLCanvasElement.prototype.getContext = () => ({ clearRect() {}, fillRect() {}, fillText() {} });
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.fetch = async (path, options) => {
    const body = JSON.parse(options.body || "{}");
    calls.push({ path, body });
    const replies = {
      "/api/network": { ...status, wallet_encrypted: encrypted }, "/api/status": status,
      "/api/positions": { ...status, shorts: [row], borrows: [], longs: [long], samples: [] },
      "/api/history": { network: status.network, rows: mixed.map(r => ({ ...r, ts: "today", detail: {}, action: "open" })) },
      "/api/open-shorts": { ...status, rows: mixed },
      "/api/closes": { ...status, rows: mixed },
      "/api/my-shorts": { ...status, shorts: [row], longs: [long], closed: [row, long] },
      "/api/market": { ...status, ...row, netuid: Number(new URL(path, window.location.href).searchParams.get("netuid")),
        spot_price: "0.1", long_base_rate_bps: 800, staked_alpha: "70", available_alpha: "60",
        long_room_tao: "25", stakes: [{ hotkey: "hotkey-a", available: "50" }, { hotkey: "hotkey-b", available: "20" }] },
      "/api/long-capacity": { ...status, netuid: 28, hotkey: "hotkey-b", maximum_tao: "12.35" },
      "/api/markets": { ...status, rows: Array.from({ length: 52 }, (_, i) => ({
        ...row, netuid: i + 1, name: `Pool ${i + 1}`, short_room_tao: String(i + 1), long_room_tao: i === 27 ? "10" : "0",
      })) },
      "/api/quick-short/preview": { ...status, ...body, status: "ready", token: "quote", valid_seconds: 15 },
      "/api/preview": { ...status, ...body, ok: true, shielded: true,
        preview: body.side === "long" ? { collateral_alpha: "20", borrowed_tao: body.amount, bought_alpha: "10" } : {} },
    };
    const reply = replies[path.split("?")[0]];
    return { ok: !!reply, text: async () => JSON.stringify(reply || { detail: "Unexpected request" }) };
  };
  window.eval(source("app.js"));
  for (let i = 0; i < 40 && !$("#wallet-select").value; i++) await tick();
  assert.equal($("#wallet-select").value, "demo");
  const click = async (selector) => { $(selector).click(); await tick(); };
  const input = (selector, value, type = "input") => {
    $(selector).value = value;
    $(selector).dispatchEvent(new window.Event(type, { bubbles: true }));
  };
  return { $, click, input, calls, window, opens, popups };
}

test("后台限流显示在连接区，不覆盖交易回执；恢复后自动清除", async (t) => {
  const { $, window } = await setup(t);
  const fetch = window.fetch;
  $("#message").textContent = "已上链";
  window.fetch = (path, options) => path !== "/api/positions" ? fetch(path, options) : {
    ok: false, status: 500, text: async () => JSON.stringify({ detail: "RPC work limit exceeded: wait_timeout" }),
  };
  await window.refresh();
  assert.match($("#rpc-note").textContent, /节点繁忙/);
  assert.equal($("#message").textContent, "已上链");
  assert(!$("#conn").classList.contains("bad"));
  window.fetch = fetch;
  await window.refresh();
  assert($("#rpc-note").hidden);
});

test("只轮询可见页，隐藏标签页停查，重叠刷新不重复请求", async (t) => {
  const { window, calls, click } = await setup(t);
  calls.length = 0;
  await click("[data-nav=opens]");
  await Promise.all([window.refresh(), window.refresh()]);
  assert.deepEqual(calls.map((call) => call.path), ["/api/open-shorts", "/api/open-shorts"]);
  window.Date.now = () => 1e14;
  Object.defineProperty(window.document, "hidden", { value: true });
  window.pollVisiblePage();
  await tick();
  assert.equal(calls.length, 2);
  await click("[data-nav=history]");
  assert.equal(calls.at(-1).path, "/api/history");
});

test("提交时限流只提示核实，不重发交易", async (t) => {
  const { $, window, click, input } = await setup(t, false);
  const fetch = window.fetch;
  let count = 0;
  window.fetch = (path, options) => {
    if (path !== "/api/submit") return fetch(path, options);
    count++;
    return { ok: false, status: 429, text: async () => '{"detail":"RPC work limit exceeded"}' };
  };
  await click("[data-nav=opens]");
  await click("#opens .subnet-pick");
  await click("#dock-sides [data-side=long]");
  input("#amount", "10");
  await click("#quote-btn");
  assert($("#confirm-btn"), $("#message").textContent || "做多报价应出现确认按钮");
  await click("#confirm-btn");
  await window.refresh();
  assert.equal(count, 1);
  assert.match($("#message").textContent, /不要重复提交/);
  assert.equal($("#confirm-btn"), null);
});

test("桌面交易窗记住上次位置，收回时写回本地", async (t) => {
  const { $, click, window, opens, popups } = await setup(t);
  window.localStorage.setItem("lend.orderWindowBounds", JSON.stringify({
    left: 128, top: 96, width: 420, height: 700,
  }));
  await click("#panel-pop");
  assert.match(opens.at(-1), /left=128/);
  assert.match(opens.at(-1), /top=96/);
  assert.match(opens.at(-1), /width=420/);
  assert.match(opens.at(-1), /height=700/);
  const popup = popups.at(-1);
  popup.moveTo(220, 180);
  popup.resizeTo(440, 720);
  await click("#panel-hide");
  const saved = JSON.parse(window.localStorage.getItem("lend.orderWindowBounds"));
  assert.equal(saved.left, 220);
  assert.equal(saved.top, 180);
  assert.equal(saved.width, 440);
  assert.equal(saved.height, 720);
});

test("交易面板可移到独立窗口；点子网不跳页、不提交；可收回", async (t) => {
  const { $, click, calls, window } = await setup(t);
  const panel = $("#order-panel");
  assert(panel.classList.contains("order-float"));
  await click("#panel-pop");
  assert.notEqual(panel.ownerDocument, window.document);
  assert.equal(panel.ownerDocument.body.className, "order-popout");
  assert.equal($("#panel-pop").hidden, true);
  assert.equal($("#panel-focus").hidden, false);
  for (const page of ["mine", "opens", "closes", "subnets", "history"]) {
    await click(`[data-nav=${page}]`);
    assert.equal($("#order-panel"), panel);
    assert.equal($("#quick-exposure").value, "10");
    assert.equal($("#standard-card").hidden, true);
    if (page === "history") continue;
    const button = `[data-page=${page}] [data-pick-netuid]`;
    const id = $(button).dataset.pickNetuid;
    await click(button);
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    assert.equal($("#quick-netuid").value, id);
    assert.equal($(`[data-page=${page}]`).hidden, false);
    assert.equal($("#quick-confirm").hidden, false);
  }
  await click("#quick-confirm");
  assert.equal($("#unlock-dialog").open, true);
  assert(!calls.some(({ path }) => path.endsWith("/submit")));
  $("#unlock-dialog").open = false;
  await click("#panel-hide");
  assert.equal(panel.ownerDocument, window.document);
  assert.equal($("#panel-pop").hidden, false);
});

test("子网分页、筛选、排序及手动刷新保留页码", async (t) => {
  const { $, click, calls, input } = await setup(t);
  await click("[data-nav=subnets]");
  assert.equal($("#markets").children.length, 10);
  assert.equal($("#markets tr").dataset.netuid, "52");
  await click(".subnets [data-sort=netuid]");
  input("#subnets-pager select", "50", "change");
  await click("#subnets-pager [data-step=next]");
  assert.equal($("#markets .c-index").textContent, "51");
  await click("#subnets-refresh");
  assert.equal(calls.at(-1).path, "/api/markets?refresh=true");
  assert.equal($("#markets .c-index").textContent, "51");
  input("#filter", "SN2");
  assert.equal($("#markets").children.length, 1);
  assert.equal($("#markets tr").dataset.netuid, "2");
  input("#filter", "pool 3");
  assert.equal($("#markets").children.length, 11);
  input("#filter", "");
  input("#subnets-pager select", "100", "change");
  assert.equal($("#markets").children.length, 52);
});

test("做多与借贷独立金额，换方向、修改输入和切页均撤销旧报价", async (t) => {
  const { $, click, input, calls } = await setup(t);
  await click("[data-nav=opens]");
  await click("#opens .subnet-pick");
  await click("#dock-sides [data-side=long]");
  assert.equal($("#quick-card").hidden, true);
  assert.equal($("#netuid").value, "28");
  assert.equal($("#amount").value, "");
  input("#amount", "17");
  await click("#quote-btn");
  assert.equal(calls.at(-1).body.side, "long");
  assert.equal(calls.at(-1).body.action, "open");
  assert($("#confirm-btn"));
  await click("#dock-sides [data-side=borrow]");
  assert.equal($("#amount").value, "");
  assert.equal($("#confirm-btn"), null);
  input("#amount", "21");
  await click("#quote-btn");
  assert.deepEqual(calls.at(-1).body, { side: "borrow", action: "open", netuid: 28, amount: "21", shielded: true });
  input("#amount", "22");
  assert.equal($("#confirm-btn"), null);
  await click("#dock-sides [data-side=long]");
  assert.equal($("#amount").value, "17");
  await click("#quote-btn");
  assert($("#confirm-btn"));
  await click("[data-nav=closes]");
  assert($("#confirm-btn"), "悬浮面板切页保留报价");
  input("#amount", "18");
  assert.equal($("#confirm-btn"), null);
  assert(!calls.some(({ path }) => path.endsWith("/submit")));
});

test("开仓/平仓切换；列表平仓带入面板且不跳页", async (t) => {
  const { $, click, calls } = await setup(t);
  await click("[data-nav=mine]");
  await click("#dock-actions [data-action=close]");
  assert.equal($("#dock-title").textContent, "快速平仓");
  assert.equal($("#quick-card").hidden, true);
  assert.equal($("#standard-card").hidden, false);
  assert.equal($("#quote-btn").textContent, "平仓报价");
  assert($("#order-panel").classList.contains("is-closing"));
  assert.equal($("#close-targets").hidden, false);
  assert.equal($("#close-target-list [data-netuid='28']").textContent, "SN28");
  assert.equal($("#netuid").value, "28");
  await click("#close-target-list [data-netuid='28']");
  assert.equal(calls.at(-1).path, "/api/preview");
  assert.deepEqual(calls.at(-1).body, { side: "short", action: "close", netuid: 28, shielded: true });
  assert($("#confirm-btn"));
  await click("#mine-open [data-close]");
  assert.equal($(`[data-page=mine]`).hidden, false);
  assert.equal(calls.at(-1).path, "/api/preview");
  assert.deepEqual(calls.at(-1).body, { side: "long", action: "close", netuid: 28, shielded: true });
  assert($("#confirm-btn"));
  await click("#dock-actions [data-action=open]");
  assert.equal($("#confirm-btn"), null);
  assert.equal($("#dock-title").textContent, "快速开仓");
  assert.equal($("#close-targets").hidden, true);
  assert(!$("#order-panel").classList.contains("is-closing"));
  assert(!calls.some(({ path }) => path.endsWith("/submit")));
});

test("开空可关加密，平仓报价仍强制加密", async (t) => {
  const { $, click, input, calls, window } = await setup(t);
  const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));
  assert.equal($("#open-shield").checked, true);
  input("#quick-netuid", "28");
  await wait(350);
  assert.equal(calls.filter((c) => c.path === "/api/quick-short/preview").at(-1).body.shielded, true);
  $("#open-shield").checked = false;
  $("#open-shield").dispatchEvent(new window.Event("input", { bubbles: true }));
  await wait(350);
  assert.equal(calls.filter((c) => c.path === "/api/quick-short/preview").at(-1).body.shielded, false);
  assert.equal(window.localStorage.getItem("lend.openShielded"), "0");
  await click("#dock-actions [data-action=close]");
  await click("#close-target-list [data-netuid='28']");
  assert.deepEqual(calls.at(-1).body, { side: "short", action: "close", netuid: 28, shielded: true });
});

test("开空敞口快捷按钮与手动输入联动，不自动下单", async (t) => {
  const { $, click, input, calls, window } = await setup(t);
  const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));
  assert.equal($("#quick-exposure").value, "10");
  assert.equal($("#quick-exposure-row [data-exposure='10']").classList.contains("is-on"), true);
  // 未填子网点快捷金额，不报红错也不发报价请求
  await click("#quick-exposure-row [data-exposure='20']");
  assert.equal($("#quick-exposure").value, "20");
  assert.equal($("#quick-exposure-row [data-exposure='20']").classList.contains("is-on"), true);
  assert.equal($("#quick-exposure-row [data-exposure='10']").classList.contains("is-on"), false);
  assert.equal($("#quick-info").classList.contains("bad"), false);
  assert.equal(calls.filter((c) => c.path === "/api/quick-short/preview").length, 0);
  // 填入子网后点 30T 立即刷新报价
  input("#quick-netuid", "28");
  await click("#quick-exposure-row [data-exposure='30']");
  await wait(20);
  assert.equal(calls.filter((c) => c.path === "/api/quick-short/preview").at(-1).body.exposure_tao, "30");
  assert.equal($("#quick-exposure-row [data-exposure='30']").getAttribute("aria-pressed"), "true");
  // 手动输入自定义金额 15，取消所有快捷选中
  input("#quick-exposure", "15");
  for (const v of ["10", "20", "30", "50"]) {
    assert.equal($(`#quick-exposure-row [data-exposure='${v}']`).classList.contains("is-on"), false);
  }
  await wait(350);
  assert.equal(calls.filter((c) => c.path === "/api/quick-short/preview").at(-1).body.exposure_tao, "15");
  // 手动输入 50，重新点亮 50T
  input("#quick-exposure", "50");
  assert.equal($("#quick-exposure-row [data-exposure='50']").classList.contains("is-on"), true);
  assert(!calls.some(({ path }) => path.endsWith("/submit")));
});

test("六页方向、子网、地址联合筛选；保留开仓方向，筛选不会交易", async (t) => {
  const { $, click, input, calls } = await setup(t);
  for (const [page, selector] of Object.entries({ trade: "#positions", mine: "#mine-open", opens: "#opens",
    closes: "#closes", subnets: "#markets", history: "#history" })) {
    await click(`[data-nav=${page}]`);
    const bar = `[data-filters=${page}]`;
    input(`${bar} input`, "SN28");
    input(`${bar} input[id$="-addr"]`, "ount");
    await tick();
    if (page !== "subnets") assert.equal($(selector).children.length, 2, page);
    input(`${bar} select`, "long", "change");
    assert.equal($(selector).children.length, 1);
    assert.match($(selector).textContent, page === "subnets" ? /Pool 28/ : /做多/);
    if (page === "mine") {
      assert.equal($("#mine-closed").children.length, 1);
      assert.equal($("#mine-open [data-mine-close]"), null);
    }
    input(`${bar} input[id$="-addr"]`, "zzzz");
    assert($(`${selector} .empty`), page);
    await click(`${bar} button`);
    assert.equal($(`${bar} select`).value, "");
    assert($("#dock-sides [data-side=short]").classList.contains("is-on"));
  }
  assert(!calls.some(({ path }) => /preview|submit/.test(path)));
});

test("做多数量和 α 抵押按千用 K、按万用 W，悬停保留完整数量", async (t) => {
  const { $, click, window } = await setup(t);
  const fetch = window.fetch;
  const rows = [
    { ...long, netuid: 3, alpha: "275964.898586", collateral_alpha: "420230.004726", proceeds_tao: "4962" },
    { ...long, netuid: 51, alpha: "6027.095021", collateral_alpha: "9999.996", proceeds_tao: "581" },
    { ...long, netuid: 1, alpha: "999.5", collateral_alpha: "32.812748", proceeds_tao: "10" },
    { ...row, netuid: 95, alpha: "30000", collateral_tao: "764.6", proceeds_tao: "247" },
  ];
  window.fetch = (path, options) => String(path).split("?")[0] === "/api/open-shorts"
    ? { ok: true, text: async () => JSON.stringify({ ...status, rows }) }
    : fetch(path, options);
  await click("[data-nav=opens]");
  await window.refresh();
  for (let i = 0; i < 10; i++) await tick();
  const cells = [...$("#opens").querySelectorAll("tr")].map(tr => [...tr.children].map(td => td.textContent.trim()));
  const bySubnet = (id) => cells.find(cols => cols[2].startsWith(`${id} `) || cols[2] === String(id));
  assert.equal(bySubnet(3)[5], "27.60W α");
  assert.equal(bySubnet(3)[8], "42.02W α");
  assert.equal(bySubnet(3) && [...$("#opens").querySelectorAll("tr")].find(tr => tr.children[2].textContent.trim().startsWith("3"))
    .children[5].querySelector("span").title, "275,964.898586 α");
  assert.equal(bySubnet(51)[5], "6.03K α");
  assert.equal(bySubnet(51)[8], "1.00W α");
  assert.equal(bySubnet(1)[5], "999.5 α");
  assert.equal(bySubnet(1)[8], "32.812748 α");
  assert.equal(bySubnet(95)[5], "30,000 α");
});

test("做多切换热键即撤销报价；最大额度不改输入；提交保留热键和抵押上限", async (t) => {
  const { $, click, input, calls } = await setup(t, false);
  await click("[data-nav=opens]");
  await click("#opens .subnet-pick");
  await click("#dock-sides [data-side=long]");
  input("#amount", "10");
  await click("#quote-btn");
  assert.equal(calls.at(-1).body.hotkey, "hotkey-a");
  assert.match($("#quote").textContent, /1.50×/);
  assert.match($("#quote").textContent, /日息估算/);
  input("#long-hotkey", "hotkey-b", "change");
  assert(!$("#confirm-btn"));
  await click("#long-max");
  assert.match($("#long-capacity").textContent, /12.35/);
  assert.equal($("#amount").value, "10");
  await click("#quote-btn");
  await click("#confirm-btn");
  const sent = calls.find(c => c.path === "/api/submit").body;
  assert.equal(sent.hotkey, "hotkey-b");
  assert.equal(sent.max_collateral_alpha, "20");
});

test("零质押不自动测算，抵押不足只显示一次，不出现确认按钮", async (t) => {
  const { $, click, input, window } = await setup(t);
  const fetch = window.fetch;
  window.fetch = (path, options) => {
    if (String(path).includes("collateral=true")) return { ok: true, text: async () => JSON.stringify({
      ...status, netuid: 28, hotkey: "default", staked_alpha: "0", available_alpha: "0",
      stakes: [], long_room_tao: "10", spot_price: "0.1", long_base_rate_bps: 800 }) };
    if (path === "/api/preview") return { ok: true, text: async () => JSON.stringify({
      ...status, ...JSON.parse(options.body), ok: false, reasons: ["抵押不足", "抵押不足"] }) };
    return fetch(path, options);
  };
  await click("[data-nav=opens]");
  await click("#opens .subnet-pick");
  await click("#dock-sides [data-side=long]");
  for (let i = 0; i < 5; i++) await tick();
  assert.match($("#market").textContent + $("#long-capacity").textContent, /最大做多 0|暂无质押|可用上限/);
  assert($("#long-max").disabled);
  input("#amount", "5");
  await click("#quote-btn");
  assert.equal($("#order-panel").textContent.match(/抵押不足/g).length, 1);
  assert(!$("#confirm-btn"));
});
