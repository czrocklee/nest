// Finding entries of any month.

import assert from "node:assert/strict";
import { test } from "node:test";

import { shiftMonth } from "../../web/entry.js";
import { get } from "./gateway.mjs";
import { start } from "./harness.mjs";

const query = get("/api/search");

test("a search finds entries of every month by merchant, note or category", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.resize(360, 640);
  const lastYear = shiftMonth(app.thisMonth, -12);
  app.moveStartTo(lastYear);
  app.record(100, { merchant: "Summit" });
  app.record(200, { merchant: null, category: "旅行", day: `${lastYear}-05` });
  app.sql("UPDATE expense SET note = '登山 summit' WHERE amount = 200");
  app.record(300, { merchant: "Rail", category: "旅行" });
  app.record(400, { merchant: "Summit" });
  app.sql("UPDATE expense SET deleted_at = 'x' WHERE amount = 400");
  await page.comeBack();
  await page.listHas(2);

  await page.openSearch();
  assert.equal(await page.run(() => document.activeElement.id), "search-text");
  await page.shows("search-status", "账目备注、每月记忆和生活事件");
  assert.equal(await page.isLooking(), false);
  assert.equal(await page.isVisible("entries"), false);
  await page.searchFor(" sUmmit ");
  await page.shows("search-status", "找到 2 笔，共 ¥300");
  const [today, first, day, second] = await page.found();
  assert.match(today, /^今天 /);
  assert.equal(first, "🍜 Summit 外食|B|¥100");
  assert.match(day, RegExp(`^${lastYear.slice(0, 4)}年${Number(lastYear.slice(5))}月5日 周.$`));
  assert.equal(second, "🧳 旅行 登山 summit|B|¥200");

  await page.searchFor("旅行　summit"); // full-width space
  await page.shows("search-status", "找到 1 笔，共 ¥200");
  await page.searchFor("100%&q=");
  await page.shows("search-status", "没有找到");
  assert.deepEqual(await page.found(), []);

  // Nothing is asked for nothing.
  const count = gateway.sent(query).length;
  await page.searchFor("  ");
  await page.shows("search-status", "账目备注、每月记忆和生活事件");
  assert.deepEqual(await page.found(), []);
  assert.equal(gateway.sent(query).length, count);

  await page.tap("#close-search");
  assert.equal(await page.isLooking(), true);
  await page.listHas(2);
  await page.openSearch();
  assert.equal(await page.value("search-text"), "");
});

test("Escape and browser Back close just the active panel and leave the draft alone", async (t) => {
  const { page } = await start(t);
  await page.type("360");
  await page.goJournal();
  await page.tap("#show-search");
  await page.pressKeys("711");
  await page.pressEscape();
  await page.until(() => isShown(document.getElementById("journal")));
  await page.openHistory();
  await page.run(() => history.back());
  await page.until(() => isShown(document.getElementById("journal")));
  await page.tap("#show-entry");
  assert.equal(await page.amount(), "¥360");
});

test("only the answer to what is typed last is shown", async (t) => {
  const { app, page, gateway } = await start(t);
  app.record(100, { merchant: "Summit" });
  app.record(300, { merchant: "Sunbeam" });
  await page.openSearch();
  const slow = gateway.hold(query);
  await page.searchFor("s");
  await slow.arrived;
  await page.searchFor("sunbeam");
  await page.shows("search-status", "找到 1 笔，共 ¥300");
  await slow.release();
  await gateway.idle();
  assert.equal(await page.text("search-status"), "找到 1 笔，共 ¥300");
});

test("an entry found can be changed, and the search follows", async (t) => {
  const { app, page } = await start(t);
  app.record(100, { merchant: "Summit", day: `${app.startMonth}-05` });
  app.record(300, { merchant: "Summit" });
  await page.comeBack();
  await page.openSearch();
  await page.searchFor("summit");
  await page.shows("search-status", "找到 2 笔，共 ¥400");
  await page.tap("#found .item .money", "¥100");
  await page.until(() => document.getElementById("editor").open);
  await page.fill({ amount: "150" });
  await page.tap("#editor-save");
  await page.closed();
  await page.shows("search-status", "找到 2 笔，共 ¥450");
  assert.equal(app.count(150), 1);

  // News of a change ends with the next one, which a search can be the first to see.
  await page.toastSays("已改");
  app.changeElsewhere(150, "note = 'n'");
  await page.searchFor("summit n");
  await page.shows("search-status", "找到 1 笔，共 ¥150");
  await page.noToast();
  await page.searchFor("summit");
  await page.shows("search-status", "找到 2 笔，共 ¥450");
  await page.tap("#found .item .money", "¥150");
  await page.until(() => document.getElementById("editor").open);
  await page.tap("#editor-remove");
  await page.closed();
  await page.shows("search-status", "找到 1 笔，共 ¥300");
  await page.tap("#toasts button", "撤销");
  await page.shows("search-status", "找到 2 笔，共 ¥450");

  // A refund is an entry to record, so the form comes.
  await page.tap("#found .item .money", "¥300");
  await page.until(() => document.getElementById("editor").open);
  await page.tapEditor("记一笔退款");
  await page.closed();
  assert.equal(await page.button(), "记 🍜 外食 Summit −¥300");
  assert.equal(await page.isVisible("search"), false);
  await page.listed("¥300");
});

test("keeping both entries clears both check labels even when the search results stay the same", async (t) => {
  const { app, page, gateway } = await start(t);
  app.record(480);
  await page.record("480", "外食");
  await page.shows("checks", "1 组待核对");
  await page.openSearch();
  await page.searchFor("外食");
  await page.shows("search-status", "找到 2 笔，共 ¥960");
  const labels = () => page.run(() => [...document.querySelectorAll("#found .who")].map((e) => e.textContent));
  assert.deepEqual(await labels(), ["待核对", "待核对"]);
  await page.tap("#found .item");
  await gateway.asks(query, () => page.tap("#compare-keep"));
  await page.shows("found", "我");
  assert.deepEqual(await labels(), ["我", "B"]);
});

test("a search that got no answer says so, and Enter asks again", async (t) => {
  const { app, page, gateway } = await start(t);
  app.record(100, { merchant: "Summit" });
  await page.openSearch();
  gateway.lose(query);
  await page.searchFor("summit");
  await page.shows("search-status", "没能搜索，请检查网络后再试");
  assert.deepEqual(await page.found(), []);
  gateway.heal();
  await page.pressEnter();
  await page.shows("search-status", "找到 1 笔，共 ¥100");
  assert.notEqual(await page.run(() => document.activeElement.id), "search-text");

  gateway.refuse(query, 401, "unauthenticated");
  await page.tap("#search-text");
  await page.pressEnter();
  await page.says("登录已过期");
});

test("only the latest of many entries found are listed, and all counted", async (t) => {
  const { app, page } = await start(t);
  Array.from({ length: 103 }, () => app.record(10, { merchant: "Summit" }));
  await page.openSearch();
  await page.searchFor("summit");
  await page.shows("search-status", "找到 103 笔，共 ¥1,030。下面是最近的 100 笔");
  assert.equal(await page.run(() => document.querySelectorAll("#found .item").length), 100);
});

test("a search that discovers a new ledger waits for its currency before showing any amounts", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.openSearch();
  app.replaceLedger("USD");
  app.record(1234, { merchant: "Shop" });
  const ledger = gateway.hold(get("/api/ledger"));
  await page.searchFor("Shop");
  await ledger.arrived;
  assert.deepEqual(await page.found(), []);
  await ledger.release();
  await page.shows("search-status", "找到 1 笔，共 $12.34");
  assert.equal((await page.found())[1], "🍜 Shop 外食|B|$12.34");
  await page.tap("#found .item");
  await page.shows("editor-summary", "$12.34");
});

test("a replacement ledger clears the previous results before its search returns", async (t) => {
  const { app, page, gateway } = await start(t);
  app.record(100, { merchant: "OldShop" });
  await page.openSearch();
  await page.searchFor("OldShop");
  await page.shows("search-status", "找到 1 笔，共 ¥100");
  const old = gateway.hold(query, { at: "answer" });
  await page.searchFor("Shop");
  await old.arrived;
  const lists = gateway.hold(get("/api/merchants"));
  const held = gateway.hold(query);
  app.replaceLedger();
  app.sql("DELETE FROM expense");
  await page.comeBack();
  await lists.arrived;
  assert.equal(await page.text("found"), "");
  await old.release();
  await gateway.idle();
  assert.equal(await page.text("found"), "");
  await lists.release();
  await held.arrived;
  assert.equal(await page.text("found"), "");
  assert.doesNotMatch(await page.text("search-status"), /找到 1 笔/);
  await held.release();
  await page.shows("search-status", "没有找到");
});

test("the search ends with the ledger", async (t) => {
  const { app, page } = await start(t);
  app.record(100, { merchant: "Summit" });
  await page.openSearch();
  await page.searchFor("summit");
  await page.shows("search-status", "找到 1 笔，共 ¥100");
  app.sql("UPDATE ledger SET start_month = '9999-01'");
  await page.comeBack();
  await page.until(() => !isShown(document.getElementById("search")));
  assert.equal(await page.isVisible("show-search"), false);
});
