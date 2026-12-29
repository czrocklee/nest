// Adding and changing categories, and the merchants they offer.

import assert from "node:assert/strict";
import { test } from "node:test";

import { addCategory, get, saveCategory, send } from "./gateway.mjs";
import { start } from "./harness.mjs";

const offered = (page) =>
  page.run(() => [...document.querySelectorAll("#categories button")].map((e) => e.lastChild.textContent));
const recent = (page) =>
  page.run(() => [...document.querySelectorAll("#recent button")].map((e) => e.textContent).join());
const row = (app, id) => app.sql("SELECT name || icon || version AS text FROM category WHERE id = ?", id)[0]?.text;
const closed = (page) => page.until(() => !document.getElementById("catalog").open);

test("a category can be added and used at once", async (t) => {
  const { app, page } = await start(t);
  await page.openCatalog();
  await page.setCategory(" 宠物 ", "🐈");
  await page.tapCatalog("添加");
  await page.catalogSays("已添加：🐈 宠物");
  await page.tapCatalog("关闭");
  await page.record("500", "宠物");
  await page.recorded("500");
  assert.equal(app.entries()[0].category_id, 20);
});

test("a category can be renamed, and old entries show it", async (t) => {
  const { app, page } = await start(t);
  await page.make("456", "超市日用");
  await page.openCatalog();
  await page.tapCatalog("超市日用");
  assert.ok(await page.isDisabled("catalog-submit"));
  await page.setCategory("超市", "🛍️");
  await page.tapCatalog("保存");
  await page.catalogSays("已保存：🛍️ 超市");
  assert.equal(row(app, 1), "超市🛍️2");
  await page.tapCatalog("改为新建");
  await page.shows("catalog-submit", "添加");
  await page.tapCatalog("关闭");
  await page.listed("🛍️ 超市");
  assert.equal((await offered(page))[0], "超市");
});

test("a category picked from the long list can be changed without scrolling to it", async (t) => {
  const { page } = await start(t);
  await page.resize(360, 640);
  await page.openCatalog();
  await page.tapCatalog("超市日用");
  await page.shows("catalog-target", "修改 🛒 超市日用");
  const areInSight = () =>
    page.run(() =>
      ["catalog-name", "catalog-icon", "catalog-submit"].every((id) => {
        const field = document.getElementById(id);
        const { x, y, width, height } = field.getBoundingClientRect();
        return document.elementFromPoint(x + width / 2, y + height / 2) === field;
      }),
    );
  assert.ok(await areInSight());
});

test("only a whole category with a free name can be saved", async (t) => {
  const { app, page } = await start(t);
  await page.openCatalog();

  for (const [name, icon] of [
    ["", "🐈"],
    ["宠物", ""],
    ["宠物", "🐈🐈"],
    ["宠".repeat(33), "🐈"],
  ]) {
    await page.setCategory(name, icon);
    assert.ok(await page.isDisabled("catalog-submit"), `${name} ${icon}`);
    assert.equal(await page.text("catalog-status"), icon.length > 2 ? "图标只能是一个符号" : "");
  }

  await page.setCategory("外食", "🍜");
  await page.tapCatalog("添加");
  await page.catalogSays("已经有叫“外食”的分类了");
  assert.equal(app.sql("SELECT count(*) AS n FROM category")[0].n, 19);

  // Until the other member gives the name away.
  app.sql("UPDATE category SET name = '餐馆', version = 2 WHERE id = 3");
  await page.tapCatalog("添加");
  await page.catalogSays("已添加：🍜 外食");
});

async function conflictingNames(app, page) {
  await page.openCatalog();
  await page.tapCatalog("超市日用");
  await page.setCategory("我的", "🛒");
  app.sql("UPDATE category SET name = '别的', version = 2 WHERE id = 1");
}

test("a change by the other member is shown before it can be replaced", async (t) => {
  const { app, page } = await start(t);
  await conflictingNames(app, page);
  await page.tapCatalog("保存");
  await page.catalogSays("这个分类刚被改过，现在是“🛒 别的”。再点保存会换成你写的");
  assert.equal(row(app, 1), "别的🛒2");
  await page.tapCatalog("保存");
  await page.catalogSays("已保存：🛒 我的");
  assert.equal(row(app, 1), "我的🛒3");
});

test("a double tap on save does not replace a change by the other member", async (t) => {
  const { app, page, gateway } = await start(t);
  await conflictingNames(app, page);
  await page.repeatSubmitOnText("catalog", "catalog-status");
  await gateway.idle();
  assert.equal(gateway.sent(saveCategory).length, 1);
  assert.equal(row(app, 1), "别的🛒2");
});

test("a name taken meanwhile is not an addition", async (t) => {
  const { app, page } = await start(t);
  await page.openCatalog();
  await page.setCategory("宠物", "🐈");
  app.sql("INSERT INTO category (name, icon, sort_order) VALUES ('宠物', '🐕', 20)");
  await page.tapCatalog("添加");
  await page.catalogSays("已经有叫“宠物”的分类了");
  assert.equal(row(app, 20), "宠物🐕1");
});

for (const fault of ["lose", "loseAnswer"]) {
  test(`an addition and a change can be sent again after ${fault}`, async (t) => {
    const { app, page, gateway } = await start(t);
    await page.openCatalog();
    await page.setCategory("宠物", "🐈");
    gateway[fault](addCategory);
    await page.tapCatalog("添加");
    await page.catalogSays("没有收到结果");
    gateway.heal();
    await page.tapCatalog("添加");
    await page.catalogSays("已添加：🐈 宠物");

    await page.tapCatalog("宠物");
    gateway[fault](saveCategory);
    await page.setCategory("猫", "🐈");
    await page.tapCatalog("保存");
    await page.catalogSays("没有收到结果");
    gateway.heal();
    await page.tapCatalog("保存");
    await page.catalogSays("已保存：🐈 猫");
    assert.equal(row(app, 20), "猫🐈2");
    assert.equal(app.sql("SELECT count(*) AS n FROM audit_log WHERE command LIKE 'category.%'")[0].n, 2);
  });
}

test("an addition whose answer was lost is found again under another name", async (t) => {
  const { app, page, gateway } = await start(t);
  const count = () => app.sql("SELECT count(*) AS n FROM category")[0].n;
  await page.openCatalog();
  await page.setCategory("Pets", "🐈");
  gateway.loseAnswer(addCategory);
  await page.tapCatalog("添加");
  await page.catalogSays("没有收到结果");
  gateway.heal();
  app.sql("UPDATE category SET name = 'Cats', version = 2 WHERE id = 20");
  await page.tapCatalog("添加");
  await page.catalogSays("上次填的已经添加了，现在是“🐈 Cats”。再点保存会换成你写的");
  assert.equal(count(), 20);
  await page.tapCatalog("保存");
  await page.catalogSays("已保存：🐈 Pets");
  assert.equal(row(app, 20), "Pets🐈3");
});

test("an addition on its way is not made twice after closing the dialog", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.openCatalog();
  await page.setCategory("Pets", "🐈");
  const late = gateway.hold(addCategory, { isLost: true });
  await page.tapCatalog("添加");
  await page.catalogSays("没有收到结果");

  // A name that is taken does not settle the earlier one.
  app.sql("UPDATE category SET name = 'Pets', version = 2 WHERE id = 1");
  await page.tapCatalog("添加");
  await page.catalogSays("已经有叫“Pets”的分类了");
  app.sql("UPDATE category SET name = '超市日用', version = 3 WHERE id = 1");
  await page.tapCatalog("关闭");
  await page.confirmDiscard();
  await page.openCatalog();
  await page.catalogSays("上次这个没有收到结果，可能已经添加");
  await page.tapCatalog("添加");
  await page.catalogSays("已添加：🐈 Pets");
  app.sql("UPDATE category SET name = 'Cats', version = 2 WHERE id = 20");
  await late.release();
  assert.equal(app.sql("SELECT count(*) AS n FROM category")[0].n, 20);
  assert.equal(await page.value("catalog-name"), "");
});

test("a category added while the page is reading is read again", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("456", "超市日用");
  await gateway.idle();
  const expenses = gateway.hold(get("/api/expenses"));
  await page.comeBack();
  await expenses.arrived;
  await gateway.idle(); // the categories are read
  app.sql("INSERT INTO category (name, icon, sort_order) VALUES ('宠物', '🐈', 20)");
  app.sql("UPDATE expense SET category_id = 20, version = 2");
  await expenses.release();
  await page.listed("🐈 宠物");
  await page.openEntry("¥456");
  await page.fill({ note: "n" });
  await page.tapEditor("保存");
  await page.toastSays("已改");
  assert.deepEqual(
    app.entries().map(({ category_id, note }) => [category_id, note]),
    [[20, "n"]],
  );
});

test("a category chosen before a restore does not become another one", async (t) => {
  const { app, page, gateway } = await start(t);
  app.sql("INSERT INTO category (name, icon, sort_order) VALUES ('宠物', '🐈', 20)");
  await page.comeBack();
  await page.type("5");
  await page.pick("外食");
  app.replaceLedger();
  await page.comeBack();
  await gateway.idle();
  await page.submit();
  await page.recorded("5");
  assert.equal(app.entries()[0].category_id, 3);

  await page.type("7");
  await page.pick("宠物");
  await page.offers("宠物 ¥7");
  app.sql("UPDATE category SET name = 'Rent', icon = '🏠', version = 2 WHERE id = 20");
  await page.comeBack();
  await page.offers("Rent ¥7"); // renamed in the same ledger
  app.sql("UPDATE category SET name = '别的', version = 1 WHERE id = 20");
  app.replaceLedger();
  await page.comeBack();
  await page.shows("submit", "选分类");
});

test("what became of a change whose dialog is gone is told outside", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.openCatalog();
  await page.tapCatalog("超市日用");
  await page.setCategory("超市", "🛒");
  let held = gateway.hold(saveCategory);
  await page.tapCatalog("保存");
  await held.arrived;
  await page.forceClose("catalog");
  await closed(page);
  await held.release();
  await page.toastSays("分类已保存：🛒 超市");
  await page.until(() => document.querySelector("#categories button").textContent.includes("超市"));

  await page.openCatalog();
  assert.equal(await page.toasts(), "");
  await page.tapCatalog("外食");
  await page.setCategory("餐馆", "🍜");
  held = gateway.hold(saveCategory);
  await page.tapCatalog("保存");
  await held.arrived;
  await page.forceClose("catalog");
  app.sql("UPDATE category SET icon = '🍣', version = 2 WHERE id = 3");
  await held.release();
  await page.toastSays("分类没有改成：🍜 餐馆。这个分类刚被改过，现在是“🍣 外食”");
});

test("the same change by both members needs no second one", async (t) => {
  const { app, page } = await start(t);
  await page.openCatalog();
  await page.tapCatalog("超市日用");
  await page.setCategory("超\t市", "🛒");
  app.sql("UPDATE category SET name = '超 市', version = 3 WHERE id = 1");
  await page.tapCatalog("保存");
  await page.catalogSays("这个分类刚被改过，现在是“🛒 超 市”，和你写的一样");
});

test("the category editor never offers a replacement ledger's rows under the old epoch", async (t) => {
  const { app, page } = await start(t);
  app.replaceLedger();
  app.sql("UPDATE category SET name = '咖啡馆' WHERE id = 1");
  await page.tap("#categories button:last-child");
  await page.tap("#categories button", "管理分类");
  await page.catalogSays("账本恢复或重建过，请核对分类");
  assert.equal(await page.text("catalog-list"), "");
  assert.ok(await page.isDisabled("catalog-submit"));
  await page.tapCatalog("关闭");
  await page.shows("categories", "咖啡馆");
  await page.openCatalog();
  await page.tapCatalog("咖啡馆");
  assert.equal(await page.value("catalog-name"), "咖啡馆");
});

test("a restored ledger takes no category, and that is told", async (t) => {
  const { app, page } = await start(t);
  await page.openCatalog();
  await page.setCategory("宠物", "🐈");
  await app.replaceLedger();
  await page.tapCatalog("添加");
  await page.catalogSays("账本恢复或重建过，没有保存");
  assert.equal(app.sql("SELECT count(*) AS n FROM category")[0].n, 19);
});

const addEntry = (app, merchant, category) => app.record(7, { merchant, category, by: "a" });

// Loads the entries again, up to where the page shows the one of this merchant.
async function refreshTo(page, merchant) {
  await page.comeBack();
  await page.listed(merchant);
}

test("a category offers its merchants, and none chooses a category", async (t) => {
  const { app, page } = await start(t);
  const top = () => page.run(() => document.getElementById("keypad").getBoundingClientRect().top);
  const before = await top();
  addEntry(app, "FamilyMart", "便利店");
  addEntry(app, "711", "便利店");
  addEntry(app, "Summit", "超市日用");
  Array.from({ length: 30 }, (_, i) => addEntry(app, `shop ${i}`, "外食"));
  await refreshTo(page, "shop 29");
  assert.equal(await recent(page), "");

  await page.pick("便利店");
  assert.equal(await recent(page), "711,FamilyMart");
  assert.equal(await top(), before);
  await page.pickRecent("FamilyMart");
  assert.equal(await page.merchant(), "FamilyMart");
  assert.equal(await recent(page), "711,FamilyMart"); // nothing moves under a finger
  await page.pickRecent("FamilyMart"); // takes it back
  assert.equal(await page.merchant(), "");
  await page.pickRecent("711");
  await page.pick("外食"); // where 711 is not known
  assert.equal(await page.merchant(), "");
  assert.equal((await recent(page)).split(",").length, 30);
  assert.equal(await page.button(), "输入金额");

  // Typed, it stays whatever the category is.
  await page.setMerchant("新店");
  await page.pick("超市日用");
  assert.equal(await page.merchant(), "新店");
  assert.equal(await recent(page), "");
  await page.type("5");
  await page.submit();
  await page.recorded("5");
  assert.match(await page.notice(), /超市日用 新店/);
});

test("the merchants can be swiped to the oldest, and start from the latest again", async (t) => {
  const { app, page } = await start(t);
  const scrolled = () => page.run(() => Math.round(document.getElementById("recent").scrollLeft));
  for (let i = 0; i < 30; ++i) {
    addEntry(app, `shop ${i}`, "外食");
    addEntry(app, `store ${i}`, "超市日用");
    addEntry(app, `store ${i}`, "便利店");
  }
  await refreshTo(page, "store 29");
  await page.pick("外食");
  await page.swipe("#recent", 5000);
  await page.until(() => {
    const row = document.getElementById("recent");
    return row.scrollLeft > 0 && row.scrollLeft + row.clientWidth >= row.scrollWidth - 1;
  });
  assert.ok(await page.run(() => document.documentElement.scrollWidth <= innerWidth));

  const end = await scrolled();
  await page.pickRecent("shop 0");
  assert.equal(await page.merchant(), "shop 0");
  assert.equal(await scrolled(), end);
  await page.pick("超市日用");
  assert.equal(await scrolled(), 0);

  const stores = await recent(page);
  await page.swipe("#recent", 5000);
  await page.pickRecent("store 0");
  assert.ok((await scrolled()) > 0);
  await page.pick("便利店");
  assert.equal(await recent(page), stores);
  assert.equal(await page.merchant(), "store 0");
  assert.equal(await scrolled(), 0);
});

test("a merchant can belong to several categories", async (t) => {
  const { page } = await start(t);
  await page.setMerchant("Rail");
  await page.make("1", "交通");
  await page.setMerchant("Rail");
  await page.make("2", "旅行");
  await page.pick("交通");
  assert.equal(await recent(page), "Rail");
  await page.pickRecent("Rail");
  await page.pick("旅行"); // known there too, so it stays
  await page.type("3");
  await page.offers("旅行 Rail ¥3");
  await page.submit();
  await page.recorded("3");
  assert.match(await page.notice(), /旅行 Rail/);
});

test("typing a merchant offers those that start like it, the category's own first", async (t) => {
  const { app, page } = await start(t);
  addEntry(app, "SumÉ", "超市日用");
  addEntry(app, "Summit", "超市日用");
  addEntry(app, "Sumé", "外食");
  addEntry(app, "Sumi", "外食");
  addEntry(app, "Other", "超市日用");
  addEntry(app, "SUMMIT", "衣物");
  await refreshTo(page, "SUMMIT");
  await page.setMerchant("sum");
  // Only ASCII case folds. The first match supplies the spelling.
  assert.equal(await recent(page), "SUMMIT,Sumi,Sumé,SumÉ");
  await page.pickRecent("Sumi");
  await page.pick("超市日用"); // looked for by name, so it stays
  assert.equal(await page.merchant(), "Sumi");
  assert.equal(await recent(page), "Summit,SumÉ,Sumi,Sumé");
  assert.equal(await page.button(), "输入金额");
  await page.pickRecent("Sumi"); // takes it back, and what was typed
  assert.equal(await page.merchant(), "");
  assert.equal(await recent(page), "Other,Summit,SumÉ");
});

test("a merchant that came with an entry stays when another category is chosen", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.setMerchant("711");
  await page.make("300", "超市日用");
  await page.refund("¥300");
  await page.pick("便利店");
  await page.submit();
  await page.recorded("−300");
  assert.match(await page.notice(), /便利店 711/);

  // As does that of an entry given back to correct it.
  await page.setMerchant("新店");
  await page.record("5", "超市日用");
  await page.recorded("5");
  await page.pick("超市日用");
  await page.pickRecent("新店");
  await page.type("6");
  gateway.refuse(send, 400, "invalid_input");
  await page.submit();
  await page.says("没有记上");
  await page.choose("改一下");
  await page.pick("外食");
  await page.type("1");
  await page.submit();
  await page.says("没有记上");
  gateway.heal();
  await page.load(); // so that only the entry itself is left
  await page.choose("改一下");
  await page.pick("便利店");
  await page.submit();
  await page.recorded("61");
  assert.equal(app.entries()[0].merchant, "新店");
});

function rankGiftsFirst(app) {
  app.sql(
    "INSERT INTO audit_log (at, actor, command, entity_id, after_json) " +
      "VALUES (? || 'T00:00:00Z', 'a@example.test', 'expense.create', '1', '{\"amount\":7,\"categoryId\":15}')",
    `${app.lastMonth}-20`,
  );
}

test("a restored ledger replaces the merchants but keeps the draft's category order", async (t) => {
  const { app, page } = await start(t);
  const before = await offered(page);
  addEntry(app, "Old", "超市日用");
  await refreshTo(page, "Old");
  await page.pick("超市日用");
  await page.type("20");
  assert.equal(await recent(page), "Old");

  app.replaceLedger();
  rankGiftsFirst(app);
  app.sql("UPDATE expense SET merchant = 'New'");
  await refreshTo(page, "New");
  assert.deepEqual(await offered(page), before);
  assert.equal(await page.button(), "记 🛒 超市日用 ¥20");
  assert.equal(await recent(page), "New");
});

test("news of other entries moves no merchant until a category is chosen", async (t) => {
  const { app, page } = await start(t);
  const scrolled = () => page.run(() => Math.round(document.getElementById("recent").scrollLeft));
  Array.from({ length: 30 }, (_, i) => addEntry(app, `shop ${i}`, "外食"));
  await refreshTo(page, "shop 29");
  await page.pick("外食");
  await page.swipe("#recent", 5000);
  await page.pickRecent("shop 0");
  const [before, row] = [await scrolled(), await recent(page)];
  assert.ok(before > 0);
  addEntry(app, "new", "外食");
  app.sql("UPDATE expense SET deleted_at = 't' WHERE merchant = 'shop 0'");
  await refreshTo(page, "new");
  assert.equal(await recent(page), row);
  assert.equal(await scrolled(), before);
  await page.pick("外食"); // again, which changes nothing
  assert.equal(await page.merchant(), "shop 0");
  await page.pick("超市日用");
  await page.pick("外食");
  assert.match(await recent(page), /^new,shop 29,.*,shop 1$/);
});

test("a double tap on a merchant counts once", async (t) => {
  const { app, page } = await start(t);
  await page.setMerchant("711");
  await page.make("300", "外食");
  addEntry(app, "KFC", "外食");
  await refreshTo(page, "KFC");
  await page.pick("外食");
  await page.tap("#recent button", "KFC", 150);
  assert.equal(await page.merchant(), "KFC");

  // Taking back the one of a refund brings the others into its place.
  await page.refund("¥300");
  await page.unlocked();
  assert.equal(await recent(page), "711");
  await page.tap("#recent button", "711", 150);
  assert.equal(await page.merchant(), "");
  assert.equal(await recent(page), "KFC,711");
});

test("a merchant, typed or picked, never chooses the category", async (t) => {
  const { page } = await start(t);
  await page.setMerchant("Summit");
  await page.make("1", "超市日用");
  await page.type("2");
  await page.setMerchant("Summit");
  assert.equal(await page.button(), "选分类");
  await page.setMerchant("sum");
  await page.pickRecent("Summit");
  assert.equal(await page.button(), "选分类");
  await page.pick("外食");
  await page.setMerchant("sum");
  await page.pickRecent("Summit"); // known under another one
  await page.offers("外食 Summit ¥2");
});

test("a merchant just recorded is offered before any refresh", async (t) => {
  const { page, gateway } = await start(t);
  const refresh = gateway.hold(get("/api/merchants"));
  await page.setMerchant("711");
  await page.record("1", "便利店");
  await page.recorded("1");
  await refresh.arrived;
  await page.pick("便利店");
  assert.equal(await recent(page), "711");
  await page.setMerchant("711");
  await page.record("2", "外食");
  await page.recorded("2");
  await page.pick("便利店"); // where it is still known
  assert.equal(await recent(page), "711");
  await refresh.release();
});

test("the panel has twelve places, the most used first and the rest behind the last", async (t) => {
  const { app, page } = await start(t);
  const top = () => page.run(() => document.getElementById("keypad").getBoundingClientRect().top);
  const before = await top();
  assert.equal((await offered(page)).join(), "超市日用,便利店,外食,交通,学校,课外班,孩子,医疗,水电网话,订阅,衣物,更多");
  rankGiftsFirst(app);
  await page.comeBack();
  await page.until(() => document.querySelector("#categories button").textContent.includes("人情"));
  assert.equal((await offered(page)).join(), "人情,超市日用,便利店,外食,交通,学校,课外班,孩子,医疗,水电网话,订阅,更多");

  await page.tap("#categories button", "更多");
  assert.equal((await offered(page)).join(), "衣物,家电家具,玩乐,旅行,保险,税费,零用现金,其他,管理分类,返回");
  assert.equal(await top(), before);
  await page.tap("#categories button", "返回", 150); // back only once
  assert.equal((await offered(page)).length, 12);
  assert.equal(await page.amount(), "¥0");

  // One of the rest shows in the last place, which still leads to them.
  await page.type("5");
  await page.tap("#categories button", "更多");
  await page.tap("#categories button", "税费", 200); // 超市日用 or so stands there then
  await page.offers("税费 ¥5");
  assert.equal((await offered(page)).at(-1), "税费");
  assert.equal(
    await page.run(() => document.querySelector("#categories [aria-pressed=true]").textContent),
    "🏡税费",
  );
  await page.tap("#categories button", "税费");
  await page.tap("#categories button", "其他");
  await page.offers("其他 ¥5");
  await page.submit();
  await page.recorded("5");
  assert.equal((await offered(page)).at(-1), "更多");
  assert.equal(await top(), before);
});

test("back-dated entries move no button of the panel", async (t) => {
  const { app, page, gateway } = await start(t);
  const before = await offered(page);
  await page.setDate(`${app.lastMonth}-20`);
  await page.record("5", "玩乐");
  await page.recorded("5");
  await gateway.idle();
  assert.deepEqual(await offered(page), before);
});

test("neither long names nor many categories move the keypad", async (t) => {
  const { app, page } = await start(t);
  await page.resize(360, 640);
  const layout = () =>
    page.run(() =>
      [
        document.getElementById("keypad").getBoundingClientRect().top + scrollY,
        document.getElementById("submit").getBoundingClientRect().bottom + scrollY,
        document.documentElement.scrollWidth,
      ].map(Math.round),
    );
  const before = await layout();
  app.sql("UPDATE category SET name = '宠物医疗保险和美容' WHERE id = 1");
  app.sql("UPDATE category SET name = 'Kindergarten&School' WHERE id = 2");
  Array.from({ length: 3 }, (_, i) =>
    app.sql("INSERT INTO category (name, icon, sort_order) VALUES (?, '🐈', ?)", `Entertainment und mehr ${i}`, 20 + i),
  );
  await page.comeBack();
  await page.until(() => document.querySelector("#categories button").textContent.includes("宠物"));
  assert.deepEqual(await layout(), before);
  await page.tap("#categories button", "更多");
  assert.equal((await offered(page)).length, 13); // more than the places, so they scroll
  assert.deepEqual(await layout(), before);
  await page.tap("#categories button", "Entertainment und mehr 2");
  assert.deepEqual(await layout(), before);
});
