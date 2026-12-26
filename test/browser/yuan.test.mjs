// Entries in yuan.

import assert from "node:assert/strict";
import { test } from "node:test";

import { abandon, get, send } from "./gateway.mjs";
import { start } from "./harness.mjs";
import { daysBefore } from "../../web/entry.js";

const isRate = get("/api/exchange-rate");
const conversion = ({ amount, currency, original_amount, rate_micro }) => [amount, currency, original_amount, rate_micro];

test("a tap on ¥ changes to yuan, and the entry is recorded in yen", async (t) => {
  const { app, page, gateway } = await start(t);
  assert.equal(gateway.sent(isRate).length, 0);
  await page.tap("#currency", "¥");
  await page.type("86");
  await page.tap("#keypad button", ".");
  await page.type("5");
  assert.equal(await page.amount(), "元86.5");
  await page.setMerchant("海底捞");
  await page.pick("外食");
  await page.offers("记 🍜 外食 海底捞 86.5元 ≈ ¥2,084");
  await page.submit();
  await page.says("已记：今天 外食 海底捞 86.5元（¥2,084）");
  await page.listed("¥2,084");
  assert.deepEqual(await page.list(), ["🍜 海底捞 外食 86.5元|我|¥2,084"]);
  assert.deepEqual(app.entries().map(conversion), [[2084, "CNY", 8650, 24_091_000]]);
  assert.equal(await page.text("spent"), `${Number(app.thisMonth.slice(5))}月花了 ¥2,084`);
});

test("the next entry starts in yuan too, until one in yen or the next day", async (t) => {
  const { page } = await start(t);
  await page.tap("#currency");
  await page.record("1");
  await page.says("已记");
  assert.equal(await page.amount(), "元0");
  await page.load();
  await page.unlocked();
  assert.equal(await page.amount(), "元0", "also after a reload");
  await page.tap("#currency");
  await page.make("5");
  assert.equal(await page.amount(), "¥0");
  await page.load();
  await page.unlocked();
  assert.equal(await page.amount(), "¥0");

  await page.tap("#currency");
  await page.record("2");
  await page.says("已记");
  await page.loadTomorrow();
  await page.unlocked();
  assert.equal(await page.amount(), "¥0");
});

test("changing the currency keeps what was typed, and a double tap counts once", async (t) => {
  const { page } = await start(t);
  await page.type("300");
  await page.tap("#currency", null, 120);
  assert.equal(await page.amount(), "元300");
  await page.tap("#keypad button", ".");
  await page.type("5");
  await page.tap("#currency", "元");
  assert.equal(await page.amount(), "¥300");
  await page.tap("#keypad button", "00");
  assert.equal(await page.amount(), "¥30,000");
});

test("while no rate can be had the entry waits, and is converted once there is one", async (t) => {
  const { app, page } = await start(t);
  app.setRate(null);
  await page.tap("#currency");
  await page.type("10");
  await page.pick("外食");
  assert.equal(await page.button(), "记 🍜 外食 10元");
  await page.submit();
  await page.waits(1);
  assert.match(await page.text("waiting"), /外食.*10元/);
  await page.record("5");
  await page.waits(2);
  assert.equal(app.entries().length, 0);
  app.setRate("20");
  await page.reconnect();
  await page.waits(0);
  assert.deepEqual(app.entries().map(conversion).toSorted(), [
    [100, "CNY", 500, 20_000_000],
    [200, "CNY", 1000, 20_000_000],
  ]);
});

test("another day has a rate of its own", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.tap("#currency");
  await page.type("100");
  await page.pick("外食");
  await page.offers("≈ ¥2,409");
  app.setRate("20");
  const past = `${app.startMonth}-05`;
  await page.setDate(past);
  await page.offers("≈ ¥2,000");
  assert.deepEqual(
    gateway.sent(isRate).map(({ url }) => url.split("date=")[1]),
    [app.today, past],
  );
  await page.submit();
  await page.says("¥2,000");
  assert.deepEqual(app.entries().map(conversion), [[2000, "CNY", 10_000, 20_000_000]]);
});

test("editing a note across a currency conflict never turns typed yen into yuan", async (t) => {
  const { app, page } = await start(t);
  await page.make("120");
  await page.openEntry("¥120");
  await page.fill({ note: "note" });
  app.changeElsewhere(120, "amount=2409, currency='CNY', original_amount=10000, rate_date=spent_on, rate_micro=24091000");
  await page.tapEditor("保存");
  await page.statusSays("刚被改过");
  await page.tapEditor("用我填的覆盖 · ¥120");
  await page.closed();
  assert.deepEqual(app.entries().map(conversion), [[120, "JPY", null, null]]);
});

test("a refund entered over a conflicting expense retains its sign", async (t) => {
  const { app, page } = await start(t);
  app.record(-125);
  await page.comeBack();
  await page.openEntry("−¥125");
  await page.fill({ amount: "90" });
  app.changeElsewhere(-125, "amount=125");
  await page.tapEditor("保存");
  await page.statusSays("刚被改过");
  await page.tapEditor("用我填的覆盖 · −¥90");
  await page.closed();
  assert.equal(app.count(-90), 1);
});

test("the physical keyboard cannot silently skip punctuation on the main keypad", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.tap("#currency");
  await page.pick("其他");
  await page.pressKeys("1,50");
  assert.equal(await page.amount(), "元1,");
  assert.equal(await page.button(), "请按 ⌫ 删掉分隔符");
  assert.ok(await page.run(() => document.getElementById("submit").disabled));
  assert.equal(gateway.sent(send).length, 0);
  await page.pressBackspace();
  await page.pressKeys(".50");
  await page.submit();
  await page.listed("¥36");
  assert.deepEqual(app.entries().map(conversion), [[36, "CNY", 150, 24_091_000]]);

  await page.tap("#currency");
  await page.pick("其他");
  await page.pressKeys("1.50");
  assert.equal(await page.amount(), "¥1.");
  assert.ok(await page.run(() => document.getElementById("submit").disabled));
});

test("a decimal comma typed or inserted is never dropped from the amount", async (t) => {
  const { app, page } = await start(t);
  await page.tap("#currency");
  await page.record("3");
  await page.listed("3元");
  await page.openEntry("3元");
  await page.tap("#editor-amount");
  await page.run(() => document.getElementById("editor-amount").select());
  await page.pressKeys("1,50");
  const invalid = () => page.run(() => [document.getElementById("editor-amount").value, document.getElementById("editor-save").disabled]);
  assert.deepEqual(await invalid(), ["1,50", true]);
  for (const type of ["insertFromPaste", "insertFromDrop", "insertReplacementText", "insertCompositionText"]) {
    await page.run((inputType) => {
      const field = document.getElementById("editor-amount");
      field.value = "１，５０";
      field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
    }, type);
    assert.deepEqual(await invalid(), ["１，５０", true], type);
  }
  await page.run(() => document.getElementById("editor-amount").select());
  await page.pressKeys("1.50");
  await page.tapEditor("保存");
  await page.closed();
  assert.deepEqual(app.entries().map(conversion), [[36, "CNY", 150, 24_091_000]]);
});

test("the dialog changes the sum in yuan, and other changes keep the rate", async (t) => {
  const { app, page } = await start(t);
  await page.tap("#currency");
  await page.record("100", "外食");
  await page.listed("¥2,409");
  app.sql("UPDATE expense SET rate_micro = 20000000, amount = 2000");
  await page.comeBack();
  await page.openEntry("¥2,000");
  assert.match(await page.text("editor-summary"), /¥2,000（100元）/);
  assert.equal(await page.text("editor-unit"), "人民币");
  assert.equal(await page.value("editor-amount"), "100");
  await page.fill({ note: "n" });
  await page.tapEditor("保存");
  await page.closed();
  await page.listed("外食 100元 n");
  assert.deepEqual(app.entries().map(conversion), [[2000, "CNY", 10_000, 20_000_000]]);

  await page.openEntry("¥2,000");
  await page.fill({ amount: "50.5" });
  await page.tapEditor("保存");
  await page.closed();
  await page.toastSays("已改：");
  await page.toastSays("¥1,217（50.5元）");
  assert.deepEqual(app.entries().map(conversion), [[1217, "CNY", 5050, 24_091_000]]);

  // A refund is in the currency of the entry.
  await page.tap("#currency"); // whatever the form was in
  await page.refund("¥1,217");
  await page.offers("记 🍜 外食 −50.5元 ≈ −¥1,217");
  assert.equal(await page.amount(), "−元50.5");
});

test("a waiting entry in yuan comes back in yuan", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.lose(send);
  await page.tap("#currency");
  await page.record("7", "外食");
  await page.waits(1);
  await page.tap("#currency"); // and in yen from now on
  const held = gateway.hold(abandon);
  await page.openWaiting("7元");
  await page.choose("改一下");
  await held.release();
  await page.offers("7元");
  gateway.heal();
  await page.submit();
  await page.says("已记：今天 外食 7元（¥169）");
  assert.equal(app.count(169), 1);
});

test("the longest amounts fit on a narrow phone and move no button", async (t) => {
  const { page } = await start(t);
  await page.resize(320, 568);
  const places = () =>
    page.run(() =>
      [...document.querySelectorAll("#keypad button, #submit, #show-days")].map((e) => {
        const { x, y, width, height } = e.getBoundingClientRect();
        return [x, y, width, height].map(Math.round).join();
      }),
    );
  const before = await places();
  await page.tap("#currency");
  await page.type("499999"); // more yen than the ledger takes
  await page.until(() => document.getElementById("submit").textContent === "金额太大，选分类");
  await page.erase(6);
  await page.type("414999");
  await page.tap("#keypad button", ".");
  await page.type("99");
  await page.pick("超市日用");
  await page.offers("414,999.99元 ≈ ¥9,997,765");
  assert.equal(await page.amount(), "元414,999.99");
  assert.deepEqual(await places(), before);
  assert.deepEqual(
    await page.run(() =>
      ["amount", "submit"].filter((id) => {
        const element = document.getElementById(id);
        return element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight;
      }),
    ),
    [],
  );
});

test("a page left open overnight goes back to yen, but not in the middle of an amount", async (t) => {
  for (const act of [(page) => page.comeBack(), (page) => page.type("8")]) {
    const { page } = await start(t);
    await page.tap("#currency");
    await page.passDay();
    await act(page);
    await page.until(() => document.getElementById("currency").textContent === "¥");
  }

  const { page } = await start(t);
  await page.tap("#currency");
  await page.type("8");
  await page.passDay();
  await page.comeBack();
  await page.type("6");
  assert.equal(await page.amount(), "元86");
});

test("only the member changes the currency of the next entries, not a refund", async (t) => {
  const { page } = await start(t);
  await page.tap("#currency");
  await page.record("10", "外食");
  await page.listed("¥241");
  await page.tap("#currency");
  await page.refund("¥241");
  assert.equal(await page.amount(), "−元10");
  await page.submit();
  await page.says("已记");
  assert.equal(await page.amount(), "¥0");
});

async function startWithProvisionalQuote(t) {
  const { app, page, gateway } = await start(t);
  app.record(2000);
  app.sql("UPDATE expense SET currency='CNY', original_amount=10000, rate_micro=20000000, rate_date=date(spent_on,'-1 day')");
  app.setRate(null);
  await page.tap("#currency");
  await page.type("100");
  await page.pick("其他");
  await page.offers("≈ ¥2,000");
  return { app, page, gateway };
}

test("a provisional quote stays visible during a refresh and after a failed one", async (t) => {
  const { app, page, gateway } = await startWithProvisionalQuote(t);
  const held = gateway.hold(isRate);
  await page.run(() => {
    const now = Date.now;
    Date.now = () => now() + 61_000;
  });
  await page.type("0");
  await held.arrived;
  assert.match(await page.button(), /≈ ¥20,000/);
  await held.release();
  await gateway.idle();
  gateway.lose(isRate);
  await gateway.asks(isRate, () => page.comeBack());
  await gateway.idle();
  await page.erase(1);
  assert.match(await page.button(), /≈ ¥2,000/);
  gateway.heal();
  app.setRate("24.091");
  await page.reconnect();
  await page.offers("≈ ¥2,409");
});

test("a return to the page replaces a provisional quote once today's is available", async (t) => {
  const { app, page, gateway } = await startWithProvisionalQuote(t);
  app.setRate("24.091");
  await page.comeBack();
  await page.offers("≈ ¥2,409");
  assert.equal(gateway.sent(isRate).length, 2);
  await page.submit();
  await page.listed("¥2,409");
  assert.equal(app.count(2409), 1);
});

test("while the rate service is away the latest rate of an entry will do", async (t) => {
  const { app, page } = await start(t);
  const yesterday = daysBefore(app.today, 1);
  await page.tap("#currency");
  await page.setDate(yesterday);
  await page.record("100", "外食");
  await page.says("（¥2,409）");
  app.setRate(null);
  await page.setDate(app.today);
  await page.record("10", "外食");
  await page.says("已记：今天 外食 10元（¥241）");
  assert.equal(app.entries()[0].rate_date, yesterday);
});
