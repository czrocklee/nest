import assert from "node:assert/strict";
import { test } from "node:test";

import { get } from "./gateway.mjs";
import { start } from "./harness.mjs";

// Assigning .value bypasses the browser's maxlength check.
async function enter(page, id, text) {
  const inserted = await page.run((id, text) => {
    const field = document.getElementById(id);
    field.focus();
    field.select();
    return document.execCommand("insertText", false, text);
  }, id, text);
  assert.ok(inserted);
  assert.equal(await page.value(id), text);
}

test("a shared note fits 500 flowers, not 250", async (t) => {
  const { app, page } = await start(t);
  await page.look();
  await page.tap("#write-memory");
  const text = "🌸".repeat(500);
  await enter(page, "memory-text", "e\u0301".repeat(250) + "🌸");
  assert.ok(await page.isDisabled("memory-save"));
  await enter(page, "memory-text", text);
  await page.tap("#memory-save");
  await page.shows("write-memory", text);
  assert.equal(app.sql("SELECT text FROM month_memory")[0].text, text);
});

test("an event name explains its limit in English and fits 64 flowers", async (t) => {
  const { page } = await start(t, { isOpen: false });
  await page.speaks("en");
  await page.open();
  await page.tap("#show-menu");
  await page.tap("#menu-events");
  await page.tap("#new-event");
  const title = "🌸".repeat(64);
  await enter(page, "event-name", title + "!");
  assert.ok(await page.isDisabled("memory-save"));
  await page.shows("memory-save", "Event name: up to 64 characters");
  await enter(page, "event-name", title);
  await page.tap("#memory-save");
  await page.shows("all-events", title);
});

test("the merchant limit applies before queuing and the editor keeps whole characters", async (t) => {
  const { app, page } = await start(t);
  await page.type("12");
  await page.pick("外食");
  const merchant = "𠮷".repeat(64);
  await enter(page, "merchant", "店".repeat(64) + "🌸");
  assert.ok(await page.isDisabled("submit"));
  assert.match(await page.button(), /商家.*64/);
  await enter(page, "merchant", ` ${merchant} `);
  await page.submit();
  await page.listed("¥12");
  assert.equal(app.entries()[0].merchant, merchant);

  await page.openEntry("¥12");
  const note = "🌸".repeat(200);
  await enter(page, "editor-merchant", "店" + "🌸".repeat(63));
  await enter(page, "editor-note", note);
  await page.tapEditor("保存");
  await page.closed();
  assert.equal(app.entries()[0].note, note);
});

test("an adjustment checks the reason after folding spaces, before saving an attempt", async (t) => {
  const { app, page } = await start(t);
  await page.openAdjustment();
  await page.setAdjustment({ amount: "5" });
  const reason = "🌸".repeat(62);
  await enter(page, "adjustment-reason", reason + "  奖金");
  await page.adjustmentSays("最多 64");
  assert.ok(await page.isDisabled("adjustment-submit"));
  await enter(page, "adjustment-reason", reason + "  奖");
  await page.tapAdjustment("添加");
  await page.toastSays("调整已加上");
  assert.equal(app.sql("SELECT reason FROM adjustment")[0].reason, reason + " 奖");
});

test("a search fits 256 UTF-8 bytes, including a whole merchant name", async (t) => {
  const { app, gateway, page } = await start(t);
  const merchant = "🌸".repeat(64);
  app.record(12, { merchant });
  await page.openSearch();
  await enter(page, "search-text", merchant + "a");
  await page.shows("search-status", "过长");
  assert.equal(gateway.sent(get("/api/search")).length, 0);
  await enter(page, "search-text", merchant);
  await page.shows("search-status", "找到 1 笔");
});

test("outer spaces do not cut a 32-character category name short", async (t) => {
  const { app, page } = await start(t);
  const name = "🌸".repeat(32);
  await page.openCatalog();
  await page.setCategory("", "🐦");
  await enter(page, "catalog-name", `  ${name}  `);
  await page.tapCatalog("添加");
  await page.catalogSays(`已添加：🐦 ${name}`);
  assert.equal(app.sql("SELECT name FROM category WHERE icon = '🐦'")[0].name, name);
});

test("one category symbol can take more than 16 UTF-16 units", async (t) => {
  const { page } = await start(t);
  await page.openCatalog();
  const icon = "👨🏽‍👨🏽‍👧🏽‍👦🏽";
  await page.setCategory("家人", "");
  await enter(page, "catalog-icon", icon);
  await page.tapCatalog("添加");
  await page.catalogSays(`已添加：${icon} 家人`);
});
