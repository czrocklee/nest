// What comes every month, what both have recorded, and what is recorded again and
// again.

import assert from "node:assert/strict";
import { test } from "node:test";

import { shiftMonth } from "../../web/entry.js";
import { get, getMonth, removeBill, saveBill, send, sendOf } from "./gateway.mjs";
import { monthName, start } from "./harness.mjs";

const kSwimming = { category: "课外班", merchant: "游泳" };

async function startWithBill(t, { amount = 11_000, baseCurrency } = {}) {
  const { app, page, gateway } = await start(t, { baseCurrency });
  app.sql("INSERT INTO bill (category_id, merchant, amount) SELECT id, '游泳', ? FROM category WHERE name = '课外班'", amount);
  await page.comeBack();
  await page.hasBills(amount === null ? "🎨 游泳 课外班|填金额" : `🎨 游泳 课外班|记 ¥${amount.toLocaleString("en-US")}`);
  return { app, page, gateway };
}

async function startWithTwoBills(t) {
  const { app, page, gateway } = await startWithBill(t);
  app.sql("INSERT INTO bill (category_id, merchant, amount) VALUES (10, 'Netflix', 1490)");
  await page.comeBack();
  await page.hasBills("🎨 游泳 课外班|记 ¥11,000", "📺 Netflix 订阅|记 ¥1,490");
  return { app, page, gateway };
}

const stored = (app) => app.sql("SELECT merchant, amount, skipped_month FROM bill").map((row) => Object.values(row));

test("an entry can come every month, and is offered from the next month on", async (t) => {
  const { app, page } = await start(t);
  app.record(11_000, { ...kSwimming, day: `${app.lastMonth}-03` });
  app.record(9000, kSwimming);
  await page.comeBack();
  await page.openBill("¥9,000");
  assert.equal(await page.text("bill-name"), "课外班 游泳");
  await page.tapReminder("每月提醒");
  await page.closed("bill");
  await page.toastSays("每月提醒 ¥9,000：课外班 游泳");
  assert.deepEqual(stored(app), [["游泳", 9000, null]]);
  await page.hasBills(); // it is recorded this month

  // As at the start of the next month.
  app.sql("DELETE FROM expense WHERE amount = 9000");
  await page.comeBack();
  await page.hasBills("🎨 游泳 课外班|记 ¥9,000");
  await page.look();
  await page.tap("#previous-month");
  await page.listed("¥11,000");
  assert.equal(await page.isVisible("show-bills"), false, "not above another month");
  await page.openBill("¥11,000");
  assert.equal(await page.value("bill-amount"), "9,000");
  await page.tapReminder("不再提醒");
  await page.closed("bill");
  assert.deepEqual(stored(app), []);
});

test("a tap records a bill as of today, once, and an undo brings it back", async (t) => {
  const { app, page, gateway } = await startWithTwoBills(t); // the second moves up under the finger
  await page.shows("show-bills", "2 项待记");
  await page.type("12"); // of another entry
  const held = gateway.hold(send);
  await page.tapBill("记 ¥11,000", 120); // twice
  await held.arrived;
  await page.shows("show-bills", "1 项待记");
  assert.deepEqual(await page.bills(), ["📺 Netflix 订阅|记 ¥1,490"]);
  await held.release();
  await page.says("已记：今天 课外班 游泳 ¥11,000");
  await page.listed("¥11,000");
  assert.deepEqual(await page.bills(), ["📺 Netflix 订阅|记 ¥1,490"]);
  assert.equal(await page.amount(), "¥12");
  assert.deepEqual(
    app.entries().map(({ amount, merchant, spent_on }) => [amount, merchant, spent_on]),
    [[11_000, "游泳", app.today]],
  );
  await page.choose("撤销");
  await page.hasBills("🎨 游泳 课外班|记 ¥11,000", "📺 Netflix 订阅|记 ¥1,490");
});

test("an unnamed possible payment asks before a fixed bill is queued, without settling it", async (t) => {
  const { app, page } = await startWithBill(t);
  app.record(11_000, { category: "课外班", merchant: null });
  await page.comeBack();
  await page.listed("¥11,000");
  await page.tapBill("记 ¥11,000");
  await page.shows("decision", "没有商家");
  await page.tap("#decision form button");
  await page.unlocked();
  assert.deepEqual(await page.waiting(), []);
  assert.equal(app.count(11_000), 1);
  await page.hasBills("🎨 游泳 课外班|记 ¥11,000");

  await page.tapBill("记 ¥11,000");
  await page.tap("#proceed", "记 ¥11,000");
  await page.says("已记：今天 课外班 游泳 ¥11,000");
  assert.deepEqual(app.entries().map(({ merchant }) => merchant), ["游泳", null]);
  await page.hasBills();
});

test("a pending unnamed payment also prompts before adding a fixed bill to the queue", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  gateway.lose(send);
  await page.record("11000", "课外班");
  await page.waits(1);
  await page.tapBill("记 ¥11,000");
  await page.shows("decision", "还没同步");
  await page.pressEscape();
  assert.equal((await page.waiting()).length, 1);
  gateway.heal();
  await page.reconnect();
  await page.waits(0);
  assert.equal(app.count(11_000), 1);
  assert.equal(app.entries()[0].merchant, null);
});

test("a pending payment of 11,000 fen does not prompt for a bill of 11,000 yen", async (t) => {
  const { page, gateway } = await startWithBill(t);
  gateway.lose(send);
  await page.tap("#currency");
  await page.record("110", "课外班");
  await page.waits(1);
  const { amount, currency } = JSON.parse((await page.waiting())[0].body);
  assert.deepEqual([amount, currency], [11_000, "CNY"]);
  await page.tapBill("记 ¥11,000");
  await page.waits(2);
  await page.hasBills();
});

test("other merchants, amounts, categories, months and deleted entries do not prompt for a bill", async (t) => {
  const { app, page } = await startWithBill(t);
  const unnamed = { category: "课外班", merchant: null };
  app.record(11_000, unnamed);
  app.sql("UPDATE expense SET deleted_at = created_at");
  app.record(11_000, { ...unnamed, merchant: "钢琴" });
  app.record(9000, unnamed);
  app.record(11_000, { merchant: null });
  app.record(11_000, { ...unnamed, day: `${app.lastMonth}-03` });
  await page.comeBack();
  await page.listed("钢琴");
  await page.tapBill("记 ¥11,000");
  await page.says("已记：今天 课外班 游泳 ¥11,000");
});

test("a bill waits like any entry, and is not offered again meanwhile", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  gateway.lose(send);
  await page.tapBill("记 ¥11,000");
  await page.waits(1);
  assert.deepEqual(await page.bills(), []);
  await page.load();
  await page.waits(1);
  await page.unlocked();
  await page.until(() => document.querySelectorAll("#categories button").length === 12);
  assert.deepEqual(await page.bills(), []);
  gateway.heal();
  await page.reconnect();
  await page.waits(0);
  assert.equal(app.count(11_000), 1);
  assert.deepEqual(await page.bills(), []);
});

async function billInTwoTabs(t) {
  const { app, page, gateway } = await startWithBill(t);
  const second = await page.secondTab();
  await second.open();
  await second.hasBills("🎨 游泳 课外班|记 ¥11,000");
  return { app, page, second, gateway };
}

async function returnWithReadPending(second, gateway) {
  // Both the sender and the ledger refresh read the shared queue on return.
  // Keep the old bill visible until its own transaction checks the queue.
  await gateway.idle();
  const ledger = gateway.hold(get("/api/ledger"));
  await second.run(async () => {
    const { outbox } = await import("/sending.js");
    const read = outbox.read.bind(outbox);
    outbox.read = async () => {
      outbox.read = read;
      await new Promise((done) => { window.resume = done; });
      return read();
    };
  });
  await second.activate();
  await second.until(() => window.resume !== undefined);
  await ledger.arrived;
  await second.hasBills("🎨 游泳 课外班|记 ¥11,000");
  return async () => {
    await ledger.release();
    await second.run(() => window.resume());
  };
}

test("a stale tab cannot queue a second payment while its read is pending", async (t) => {
  const { app, page, second, gateway } = await billInTwoTabs(t);
  await page.activate();
  gateway.lose(send);
  await page.tapBill("记 ¥11,000");
  await page.waits(1);
  const resume = await returnWithReadPending(second, gateway);
  await second.tapBill("记 ¥11,000");
  await second.says("已有一笔在等着补发");
  assert.equal((await second.waiting()).length, 1);
  gateway.heal();
  await resume();
  await second.listed("¥11,000");
  assert.equal(app.count(11000), 1);
});

test("a stale tab asks about an unnamed payment while its read is pending", async (t) => {
  const { app, page, second, gateway } = await billInTwoTabs(t);
  await second.make("5");
  const receipt = await second.notice();
  await page.activate();
  gateway.lose(send);
  await page.record("11000", "课外班");
  await page.waits(1);
  const resume = await returnWithReadPending(second, gateway);
  const pending = await second.waiting();
  await second.tapBill("记 ¥11,000");
  await second.unlocked();
  assert.deepEqual(await second.waiting(), pending);
  await second.shows("decision", "今天有一笔课外班 ¥11,000 还没同步，没有商家。还要记游泳吗？");
  await second.pressEscape();
  await second.hasBills("🎨 游泳 课外班|记 ¥11,000");
  assert.equal(await second.notice(), receipt);
  assert.equal(await second.choices(), "撤销");
  assert.deepEqual(await second.waiting(), pending);

  await second.tapBill("记 ¥11,000");
  await second.tap("#proceed", "记 ¥11,000");
  await second.hasBills();
  assert.equal((await second.waiting()).length, 2);
  gateway.heal();
  await resume();
  await second.listed("游泳");
  const payments = app.entries().filter(({ amount }) => amount === 11_000);
  assert.deepEqual(payments.map(({ merchant }) => merchant), ["游泳", null]);
});

test("a bill paid on another device cannot be paid again from a stale list", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  app.record(8900, kSwimming);
  gateway.lose(get("/api/bills"));
  await page.comeBack();
  await page.toastSays("没有更新成功");
  await page.tapBill("记 ¥11,000");
  await page.says("本月已记过");
  assert.deepEqual(app.entries().map(({ amount }) => amount), [8900]);
  assert.equal((await page.waiting())[0].review.code, "bill_not_due");
});

test("the bills and the payments must agree before either is drawn", async (t) => {
  const { app, page } = await startWithBill(t);
  await page.refreshAcrossChange({ before: "bills", after: ["summary", "expenses", "trend"] }, () => {
    app.record(8900, kSwimming);
  });
  await page.listed("¥8,900");
  assert.deepEqual(await page.bills(), []);
});

for (const restored of [false, true]) {
  test(`a payment ${restored ? "of an old ledger" : "given up for good"} does not hide a due bill`, async (t) => {
    const { app, page, gateway } = await startWithBill(t);
    gateway.lose(send);
    await page.tapBill("记 ¥11,000");
    await page.waits(1);
    if (restored) {
      app.replaceLedger();
      gateway.heal();
      await page.comeBack();
      await page.says("恢复或重建过");
    } else {
      await page.openWaiting("¥11,000");
      await page.choose("改一下");
      await page.offers("¥11,000");
      await page.tap("#mark");
    }
    await page.hasBills("🎨 游泳 课外班|记 ¥11,000");
    assert.equal(app.entries().length, 0);
  });
}

test("a bill without an amount fills the form, and what was typed comes back", async (t) => {
  const { app, page } = await startWithBill(t, { amount: null });
  await page.tap("#currency");
  await page.type("35");
  await page.tapBill("填金额");
  assert.equal(await page.amount(), "¥0");
  await page.type("8300");
  await page.offers("记 🎨 课外班 游泳 ¥8,300");
  await page.submit();
  await page.recorded("8,300");
  assert.equal(await page.amount(), "35元");
  await page.hasBills();
  assert.equal(app.count(8300), 1);
});

test("an ordinary foreign payment can settle a reminder without becoming a fixed bill", async (t) => {
  const { app, page, gateway } = await startWithBill(t, { amount: null, baseCurrency: "USD" });
  app.setRate("1.1");
  await page.tapBill("填金额");
  await page.chooseCurrency("EUR");
  await page.type("12.80");
  await page.offers("游泳 €12.80 ≈ $14.08");
  await page.submit();
  await page.listed("$14.08");
  assert.equal(JSON.parse(gateway.sent(send)[0].body).billId, undefined);
  await page.hasBills();
  await page.openEntry("$14.08");
  assert.equal(await page.isVisible("editor-bill"), false);
  assert.deepEqual(stored(app), [["游泳", null, null]]);
});

test("a variable bill with a reused ID starts a new draft in the replacement ledger", async (t) => {
  const { app, page } = await startWithBill(t, { amount: null });
  await page.tapBill("填金额");
  assert.equal(await page.mark(), "每月提醒 ✕");
  app.replaceLedger("USD");
  app.sql("UPDATE bill SET merchant = 'Other'");
  await page.comeBack();
  await page.hasBills("🎨 Other 课外班|填金额");
  await page.tapBill("填金额");
  await page.type("1200");
  assert.equal(await page.button(), "记 🎨 课外班 Other $1,200.00");
  await page.submit();
  await page.says("已记");
  const [{ merchant, currency, amount, original_amount }] = app.entries();
  assert.deepEqual([merchant, currency, amount, original_amount], ["Other", "USD", 120_000, null]);
});

test("an open reminder keeps its yen when the original ledger returns before the next refresh", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  const [{ epoch }] = app.sql("SELECT epoch FROM ledger");
  await page.tapBill("游泳");
  await page.setBill("1234");
  app.replaceLedger("USD");
  await page.comeBack();
  await page.shows("remaining", "$3,000.00");
  app.sql("UPDATE ledger SET epoch = ?, base_currency = 'JPY'", epoch);
  await page.tapReminder("保存");
  await page.billSays("账本恢复或重建过，请先核对上次提交的内容");
  const [request] = gateway.sent(saveBill);
  assert.equal(request.headers["x-nest-epoch"], epoch);
  assert.equal(JSON.parse(request.body).amount, 1234);
  assert.deepEqual(stored(app), [["游泳", 1234, null]]);
});

test("an open reminder keeps the domestic USD limit after a ledger change", async (t) => {
  const { app, page } = await startWithBill(t, { amount: null, baseCurrency: "USD" });
  await page.tapBill("游泳");
  app.replaceLedger("JPY");
  await page.comeBack();
  await page.shows("remaining", "¥300,000");
  await page.setBill("100000");
  await page.until(() => !document.getElementById("bill-submit").disabled);
  await page.setBill("100001");
  assert.equal(await page.isDisabled("bill-submit"), true);
});

test("a USD bill is paid in cents even after recording a euro expense", async (t) => {
  const { app, page } = await startWithBill(t, { amount: null, baseCurrency: "USD" });
  await page.tapBill("游泳");
  await page.setBill("38.05");
  await page.tapReminder("保存");
  await page.closed("bill");
  await page.hasBills("🎨 游泳 课外班|记 $38.05");
  assert.deepEqual(stored(app), [["游泳", 3805, null]]);

  app.setRate("1.25");
  await page.tap("#currency");
  await page.record("2");
  await page.shows("remaining", "$2,997.50");
  assert.equal(await page.amount(), "€0");
  await page.tapBill("记 $38.05");
  await page.shows("remaining", "$2,959.45");
  const [{ merchant, currency, amount, original_amount }] = app.entries();
  assert.deepEqual([merchant, currency, amount, original_amount], ["游泳", "USD", 3805, null]);
  assert.equal(await page.amount(), "€0");
});

test("a bill can be left out for a month, given an amount, and put back", async (t) => {
  const { app, page } = await startWithBill(t, { amount: null });
  await page.tapBill("游泳");
  await page.tapReminder("这个月不用");
  await page.closed("bill");
  await page.hasBills();
  assert.deepEqual(stored(app), [["游泳", null, app.thisMonth]]);

  // What was left out in an earlier month counts again.
  app.sql("UPDATE bill SET skipped_month = ?", app.lastMonth);
  await page.comeBack();
  await page.hasBills("🎨 游泳 课外班|填金额");
  await page.tapBill("游泳");
  await page.setBill("0");
  await page.until(() => document.getElementById("bill-submit").matches(":disabled"));
  await page.setBill("10,000");
  await page.tapReminder("保存");
  await page.closed("bill");
  await page.hasBills("🎨 游泳 课外班|记 ¥10,000");
  assert.deepEqual(stored(app), [["游泳", 10_000, null]]);
});

test("an open reminder cannot skip last month after the month changes", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  await page.tapBill("游泳");
  await page.setBill("12000");
  await page.setToday(`${shiftMonth(app.thisMonth, 1)}-01`);
  await page.tapReminder("这个月不用");
  await gateway.idle();
  assert.equal(gateway.sent(saveBill).length, 0);
  assert.deepEqual(stored(app), [["游泳", 11_000, null]]);
  await page.billSays("月份已变");
  assert.equal(await page.value("bill-amount"), "12000");
});

const skipped = (month) => `已跳过${monthName(month)}的提醒：课外班 游泳`;

// The list and clock on the phone are still in the previous month.
async function openLastMonth({ app, page, gateway }) {
  await gateway.idle();
  await page.setToday(`${app.lastMonth}-28`);
  await page.run(async (month) => {
    const { page } = await import("/page.js");
    const { openBill } = await import("/bills.js");
    page.bills.month = month;
    openBill(page.bills.bills[0]);
  }, app.lastMonth);
}

test("a reminder left open across a refresh no longer says this month is skipped", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  app.sql("UPDATE bill SET skipped_month = ?", app.lastMonth);
  await page.comeBack();
  await openLastMonth({ app, page, gateway });
  assert.match(await page.text("bill-name"), /这个月不用/);
  await page.until(() => !document.getElementById("bill-submit").disabled);
  await page.setToday(app.today);
  await page.comeBack();
  await gateway.idle();
  assert.doesNotMatch(await page.text("bill-name"), /这个月不用/);
  assert.equal(await page.isDisabled("bill-submit"), true);
});

for (const atServer of [true, false]) {
  test(`a skip crossing month end ${atServer ? "at the server" : "on the way back"} names only its own month`, async (t) => {
    const { app, page, gateway } = await startWithBill(t);
    const month = atServer ? app.lastMonth : app.thisMonth;
    if (atServer) {
      await openLastMonth({ app, page, gateway });
    } else {
      await page.tapBill("游泳");
    }
    const skip = gateway.hold(saveBill, { at: "answer" });
    await page.tapReminder("这个月不用");
    await skip.arrived;
    if (!atServer) await page.setToday(`${shiftMonth(month, 1)}-01`);
    const { body } = await skip.release();
    assert.equal(JSON.parse(body).month, app.thisMonth);
    assert.deepEqual(stored(app), [["游泳", 11_000, month]]);
    await page.closed("bill");
    await page.toastSays(skipped(month));
    assert.doesNotMatch(await page.toasts(), /这个月|撤销/);
  });
}

async function saveAndLeave(page, gateway) {
  const old = gateway.hold(saveBill, { at: "answer" });
  await page.tapBill("游泳");
  await page.setBill("800");
  await page.tapReminder("保存");
  await old.arrived;
  await page.forceClose("bill");
  return old;
}

test("a refused retry cannot discard a reminder whose answer is still on the way", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  const old = await saveAndLeave(page, gateway);
  gateway.refuse(saveBill, 401, "unauthenticated");
  await page.tapBill("游泳");
  await page.tapReminder("保存");
  await page.billSays("登录已过期");
  assert.match(await page.text("bill-status"), /不知道上次有没有保存/);
  await page.tapReminder("关闭");
  await page.closed("bill");
  await old.release();
  await page.toastSays("每月提醒 ¥800：课外班 游泳");
  assert.deepEqual(stored(app), [["游泳", 800, null]]);
});

test("a retry refused after an earlier confirmation keeps the amount that was saved", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  const old = await saveAndLeave(page, gateway);
  await page.tapBill("游泳");
  await page.setBill("900");
  gateway.refuse(saveBill, 401, "unauthenticated");
  await page.run(() => {
    const send = window.fetch;
    window.fetch = async (path, options) => {
      if (path !== "/api/bills" || options.method !== "PUT") return send(path, options);
      window.fetch = send;
      const reply = await send(path, options);
      await new Promise((done) => { window.deliverRefusal = done; });
      return reply;
    };
  });
  await page.tapReminder("保存");
  await page.until(() => window.deliverRefusal !== undefined);
  await old.release();
  await page.hasBills("🎨 游泳 课外班|记 ¥800");
  await page.run(() => window.deliverRefusal());
  await page.billSays("登录已过期");
  assert.deepEqual(gateway.sent(saveBill).map(({ body }) => JSON.parse(body).amount), [800, 900]);
  assert.deepEqual(stored(app), [["游泳", 800, null]]);
  const status = await page.text("bill-status");
  assert.match(status, /上次已保存.*¥800/);
  assert.doesNotMatch(status, /不知道|¥900/);
  await page.tapReminder("关闭");
  await page.confirmDiscard();
  await page.toastSays("每月提醒 ¥800：课外班 游泳");
});

test("a late save cannot put an old reminder over another with the same ID after a restore", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  const old = await saveAndLeave(page, gateway);
  app.replaceLedger();
  app.sql("UPDATE bill SET merchant = 'Other', amount = 75");
  await page.comeBack();
  await page.hasBills("🎨 Other 课外班|记 ¥75");
  await old.release();
  await gateway.idle();
  assert.deepEqual(await page.bills(), ["🎨 Other 课外班|记 ¥75"]);
  await page.tapBill("Other");
  assert.equal(await page.text("bill-name"), "课外班 Other");
  assert.deepEqual(stored(app), [["Other", 75, null]]);
});

test("a late save in the same ledger cannot roll the payment button back", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  const old = await saveAndLeave(page, gateway);
  await page.tapBill("游泳");
  await page.setBill("900");
  await page.tapReminder("保存");
  await page.hasBills("🎨 游泳 课外班|记 ¥900");
  await old.release();
  await gateway.idle();
  assert.deepEqual(await page.bills(), ["🎨 游泳 课外班|记 ¥900"]);
  await page.tapBill("记 ¥900");
  await page.listed("¥900");
  assert.equal(app.count(900), 1);
});

test("saving another bill does not silence a lost change to the first", async (t) => {
  const { app, page } = await startWithTwoBills(t);
  await page.tapBill("游泳");
  await page.setBill("800");
  await page.run(() => {
    const send = window.fetch;
    window.fetch = (path, options) => {
      if (path !== "/api/bills" || options.method !== "PUT") return send(path, options);
      window.fetch = send;
      return new Promise((_, reject) => { window.loseBill = () => reject(new TypeError("offline")); });
    };
  });
  await page.tapReminder("保存");
  await page.until(() => window.loseBill !== undefined);
  await page.forceClose("bill");
  await page.tapBill("Netflix");
  await page.setBill("900");
  await page.tapReminder("保存");
  await page.hasBills("🎨 游泳 课外班|记 ¥11,000", "📺 Netflix 订阅|记 ¥900");
  await page.run(() => window.loseBill());
  await page.toastSays("没有收到结果，请打开核对：课外班 游泳");
  assert.deepEqual(stored(app), [["游泳", 11000, null], ["Netflix", 900, null]]);
});

test("after a lost answer the same tap settles it", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  gateway.loseAnswer(saveBill);
  await page.tapBill("游泳");
  await page.setBill("12000");
  await page.tapReminder("保存");
  await page.billSays("没有收到结果。请关闭此窗口，等列表更新后核对提醒，再决定是否重试。");
  gateway.heal();
  await page.tapReminder("保存");
  await page.closed("bill");
  assert.deepEqual(stored(app), [["游泳", 12_000, null]]);

  // Told outside when the dialog is gone.
  gateway.loseAnswer(removeBill);
  await page.tapBill("游泳");
  await page.tapReminder("不再提醒");
  await page.forceClose("bill");
  await page.toastSays("没有收到结果，请打开核对：课外班 游泳");
  await page.hasBills();
  assert.deepEqual(stored(app), []);
});

test("only an expense in yen with a merchant can come monthly", async (t) => {
  const { app, page } = await start(t);
  app.record(100, { merchant: null });
  app.record(-200);
  app.record(300);
  await page.comeBack();
  const isOffered = async (text) => {
    await page.openEntry(text);
    const isShown = await page.isVisible("editor-bill");
    await page.tapEditor("关闭");
    await page.closed();
    return isShown;
  };
  assert.deepEqual([await isOffered("¥100"), await isOffered("−¥200"), await isOffered("¥300")], [false, false, true]);
});

test("the same amount from both within half an hour is asked about", async (t) => {
  const { app, page } = await start(t);
  app.record(480, { minutes: 5 });
  app.record(500, { minutes: 31 });
  app.record(600, { minutes: 5, by: "a" });
  app.record(700, { minutes: 5 });

  for (const amount of ["500", "600", "701"]) {
    await page.record(amount);
    await page.recorded(amount);
    await page.listed(`¥${amount}`);
  }

  assert.equal(await page.text("checks"), "");
  app.sql("UPDATE expense SET note = '<b>晚饭</b>' WHERE amount = 480");
  await page.record("480");
  await page.tap("#checks button", "1 组待核对 · ¥480");
  await page.shows("compare", "B 比你早 5 分钟也记了 ¥480。两笔都已计入余额。");
  const [other, own] = await page.run(() => [...document.querySelectorAll("#compare li")].map((row) => row.textContent));
  assert.match(other, /静的店.*今天.*外食.*B.*<b>晚饭<\/b>.*¥480/);
  assert.match(own, /今天.*其他.*我.*¥480/);
  await page.tap("#compare button", "删掉我记的 ¥480");
  await page.toastSays("已删除");
  assert.deepEqual(
    app.entries().filter(({ amount }) => amount === 480).map(({ created_by }) => created_by),
    ["b@example.test"],
  );
});

test("a category of the rest used twice in a day gets the last of the first places", async (t) => {
  const { app, page } = await start(t);
  const { places } = page;
  const usual = await places();
  assert.ok(!usual.includes("🧳旅行"));
  app.record(5000, { category: "旅行", minutes: 23 * 60 });
  await page.comeBack();
  await page.listed("¥5,000");
  assert.deepEqual(await places(), usual);

  // Not while an entry is being typed.
  await page.type("1");
  app.record(6000, { category: "旅行" });
  await page.comeBack();
  await page.listed("¥6,000");
  assert.deepEqual(await places(), usual);
  await page.erase(1);
  await page.comeBack();
  await page.until(() => document.querySelectorAll("#categories button")[10].textContent === "🧳旅行");
  assert.deepEqual(await places(), usual.with(10, "🧳旅行"));

  // The one that made room is among the rest, and nothing is there twice.
  await page.tap("#categories button:last-child");
  const rest = await places();
  assert.ok(rest.includes(usual[10]) && !rest.includes("🧳旅行"));
});

test("a bill that moves takes no tap at first", async (t) => {
  const { app, page, gateway } = await startWithTwoBills(t);
  app.sql("DELETE FROM bill WHERE merchant = '游泳'"); // the other member, so that the second one moves up
  assert.ok(await page.isHeldOnChange("bills", () => page.comeBack()));
  gateway.lose(send);
  assert.ok(await page.isHeldOnChange("waiting", () => page.record("5"), "bills")); // above them once it waits
});

test("a double tap on a bill without an amount does nothing in the form or to the bill above", async (t) => {
  const { app, page } = await startWithBill(t);
  app.sql("INSERT INTO bill (category_id, merchant) VALUES (9, '电费')");
  await page.comeBack();
  await page.hasBills("🎨 游泳 课外班|记 ¥11,000", "💡 电费 水电网话|填金额");

  // Opening the form scrolls to the top, by the height of a row or more.
  for (const [height, distance] of [
    [760, 52],
    [640, 160],
  ]) {
    await page.resize(390, height);
    await page.run((distance) => window.scrollTo(0, distance), distance);
    await page.tapBill("填金额", 120);
    assert.equal(await page.amount(), "¥0");
    assert.equal(await page.mark(), "每月提醒 ✕");
  }

  assert.equal(await page.text("unsent"), "");
  assert.equal(app.entries().length, 0);
});

test("a bill that was started can be cancelled, and what it made room for comes back", async (t) => {
  const { app, page } = await startWithBill(t, { amount: null });
  await page.type("35");
  await page.pick("外食");
  await page.tapBill("填金额");
  await page.type("8");
  await page.tapBill("填金额"); // the same again, not a second one
  assert.equal(await page.amount(), "¥8");
  await page.tap("#mark");
  await page.tap("#proceed", "清空重记");
  await page.offers("记 🍜 外食 ¥35");
  assert.equal(await page.mark(), "没记完 ✕");
  await page.tap("#mark");
  await page.tap("#decision form button");
  assert.equal(await page.amount(), "¥35");
  await page.tap("#mark");
  await page.tap("#proceed", "清空重记");
  assert.equal(await page.amount(), "¥0");
  assert.equal(await page.mark(), null);
  assert.equal(app.entries().length, 0);
});

test("a bill is no longer offered once the form has it, even before it is sent", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  // That the first one shows as waiting would draw them again.
  await page.retime(2000, 60_000);
  const held = gateway.hold(send);
  await page.record("5");
  await held.arrived;
  await page.setMerchant("游泳");
  await page.record("9000", "课外班");
  await page.hasBills();
  assert.ok(await page.wasRetimed());
  await held.release();
  await page.listed("¥9,000");
  assert.deepEqual(await page.bills(), []);
  assert.equal(app.count(9000), 1);
});

test("a tap records a bill in yen whatever the form holds", async (t) => {
  const { app, page } = await startWithBill(t);
  await page.make("300", "衣物");
  await page.refund("¥300");
  await page.tap("#currency");
  await page.tapBill("记 ¥11,000");
  await page.says("已记：今天 课外班 游泳 ¥11,000");
  const [{ amount, currency }] = app.entries();
  assert.deepEqual([amount, currency], [11_000, "JPY"]);
  assert.equal(await page.amount(), "−300元");
});

test("a skip receipt still names the right month overnight and cannot undo in the next month", async (t) => {
  const { app, page, gateway } = await startWithBill(t);
  await page.tapBill("游泳");
  await page.tapReminder("这个月不用");
  await page.toastSays("撤销");
  await page.setToday(`${shiftMonth(app.thisMonth, 1)}-01`);
  await page.toastSays(skipped(app.thisMonth));
  await page.tap("#toasts button", "撤销");
  await page.toastSays("月份已变");
  assert.equal(gateway.sent(saveBill).length, 1);
  assert.deepEqual(stored(app), [["游泳", 11_000, app.thisMonth]]);
});

test("leaving a bill out for a month keeps its amount and can be undone", async (t) => {
  const { app, page } = await startWithBill(t);
  app.record(9000, { ...kSwimming, day: `${app.lastMonth}-03` });
  await page.tapBill("游泳");
  await page.setBill("12,000");
  await page.tapReminder("这个月不用");
  await page.toastSays(skipped(app.thisMonth));
  assert.deepEqual(stored(app), [["游泳", 12_000, app.thisMonth]]);
  await page.tap("#toasts button", "撤销");
  await page.hasBills("🎨 游泳 课外班|记 ¥12,000");
  assert.deepEqual(stored(app), [["游泳", 12_000, null]]);

  // Later the way back is the dialog.
  await page.tapBill("游泳");
  await page.tapReminder("这个月不用");
  await page.closed("bill");
  await page.look();
  await page.tap("#previous-month");
  await page.openBill("¥9,000");
  assert.equal(await page.text("bill-name"), "课外班 游泳（这个月不用）");
  await page.tapReminder("这个月要记");
  await page.closed("bill");
  assert.deepEqual(stored(app), [["游泳", 12_000, null]]);
});

for (const [status, code, reason] of [[401, "unauthenticated", "登录已过期"], [400, "invalid_input", "服务器不接受"]]) {
  test(`a ${status} on retry cannot settle a reminder with a lost answer`, async (t) => {
    const { app, page, gateway } = await startWithBill(t);
    gateway.loseAnswer(saveBill, { once: true });
    await page.tapBill("游泳");
    await page.setBill("12000");
    await page.tapReminder("保存");
    await page.billSays("没有收到结果");
    gateway.refuse(saveBill, status, code);
    await page.setBill("13000");
    await page.tapReminder("保存");
    await page.billSays(reason);
    assert.deepEqual(stored(app), [["游泳", 12_000, null]]);
    assert.match(await page.text("bill-status"), /不知道上次有没有保存/);
    await page.tapReminder("关闭");
    await page.confirmDiscard();
    await page.toastSays("没有收到结果，请打开核对：课外班 游泳");
  });
}

test("closing after a lost answer rereads the bill and opening another reminder keeps its warning", async (t) => {
  const { app, page, gateway } = await startWithTwoBills(t);
  gateway.loseAnswer(saveBill);
  await page.tapBill("游泳");
  await page.setBill("12000");
  await page.tapReminder("保存");
  await page.billSays("没有收到结果");
  await page.tapReminder("关闭");
  await page.confirmDiscard();
  await page.toastSays("没有收到结果，请打开核对：课外班 游泳");
  await page.hasBills("🎨 游泳 课外班|记 ¥12,000", "📺 Netflix 订阅|记 ¥1,490");
  assert.deepEqual(stored(app), [["游泳", 12_000, null], ["Netflix", 1490, null]]);
  await page.tapBill("Netflix");
  await page.tapReminder("关闭");
  await page.closed("bill");
  assert.match(await page.toasts(), /请打开核对：课外班 游泳/);
});

test("a check takes no tap at first and survives closing and another entry until the pair is stale", async (t) => {
  const { app, page, gateway } = await start(t);
  const kQuestion = "1 组待核对 · ¥480";
  app.record(480, { minutes: 5 });
  await page.retime(6000, 1000);
  const lists = gateway.hold(get("/api/merchants"));
  await page.record("480");
  await page.recorded("480");
  await lists.arrived;
  await page.until(() => !document.getElementById("checks").inert);
  assert.ok(await page.isHeldOnChange("checks", () => lists.release()));
  await page.tap("#checks button", kQuestion);
  await page.tap("#compare-close");
  await page.type("5");
  assert.equal(await page.amount(), "¥5");
  await page.shows("checks", kQuestion);
  await page.pick("其他");
  await page.submit();
  await page.recorded("5");
  await page.until(() => !document.getElementById("notice-text").textContent);
  assert.ok(await page.wasRetimed());
  await page.tap("#checks button", kQuestion);

  app.sql("DELETE FROM expense WHERE amount = 480 AND created_by = 'b@example.test'");
  await page.comeBack();
  await page.closed("compare");
  assert.equal(await page.text("checks"), "");
  assert.equal(app.count(480), 1);
});

test("multiple checks are decided separately and do not take away the next receipt", async (t) => {
  const { app, page } = await start(t);
  app.record(480);
  app.record(790);
  await page.record("480");
  await page.shows("checks", "1 组待核对");
  await page.record("790");
  await page.tap("#checks button", "2 组待核对 · 第一组 ¥480");
  await page.tap("#compare button", "下一组");
  await page.shows("compare", "删掉我记的 ¥790");
  await page.tap("#compare button", "是两笔，都保留");
  await page.shows("checks", "1 组待核对 · ¥480");
  await page.record("5");
  await page.recorded("5");
  await page.tap("#checks button");
  await page.tap("#compare button", "删掉我记的 ¥480");
  await page.toastSays("已删除");
  await page.until(() => document.getElementById("checks").textContent === "");
  assert.equal(app.count(790), 2);
  assert.equal(app.count(480), 1);
  await page.choose("撤销");
  await page.toastSays("其他 ¥5");
  assert.equal(app.count(5), 0);
});

test("a back-dated pair is checked without visiting its month in either view", async (t) => {
  const { app, page } = await start(t);
  const day = `${app.startMonth}-03`;
  app.record(640, { day });
  await page.setDate(day);
  await page.record("640");
  await page.shows("checks", "1 组待核对 · ¥640");
  await page.tap("#checks button");
  await page.tap("#compare-keep");
  await page.look();
  assert.equal(await page.run(() => document.getElementById("this-month").hidden), true);
  assert.equal(app.count(640), 2);
});

test("the same amount in two spending months no longer needs a check", async (t) => {
  const { app, page } = await start(t);
  app.record(480);
  await page.record("480");
  await page.shows("checks", "1 组待核对");
  await page.look();
  app.sql("UPDATE expense SET spent_on = ?, version = version + 1 WHERE created_by = 'b@example.test'", `${app.lastMonth}-03`);
  await page.tap("#previous-month");
  await page.until(() => !document.getElementById("this-month").hidden);
  assert.equal(await page.text("checks"), "");
  assert.equal(app.count(480), 2);
});

test("only the one who came second is asked", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.lose(get("/api/expenses"));
  await page.record("480");
  await page.recorded("480");
  app.record(480);
  app.sql("UPDATE expense SET created_at = '2026-12-01T01:00:00Z'");
  gateway.heal();
  await page.comeBack();
  await page.listHas(2);
  await gateway.idle();
  assert.equal(await page.text("checks"), "");
});

for (const minutes of [0, 30]) {
  test(`the second member is asked exactly ${minutes} minutes later`, async (t) => {
    const { app, page, gateway } = await start(t);
    app.record(480);
    const held = gateway.hold(send, { at: "answer" });
    await page.record("480");
    await held.arrived;
    app.sql("UPDATE expense SET created_at = CASE created_by WHEN 'b@example.test' THEN ? ELSE ? END",
      "2026-12-01T01:00:00Z", `2026-12-01T01:${minutes === 0 ? "00" : "30"}:00Z`);
    await held.release();
    await page.shows("checks", "1 组待核对 · ¥480");
  });
}

test("the question comes also when the lists were read just before the entry was stored", async (t) => {
  const { app, page, gateway } = await start(t);
  app.record(480, { minutes: 5 });
  gateway.lose(send);
  await page.record("480");
  await page.waits(1);
  await page.record("5");
  await page.waits(2);
  gateway.heal();
  const first = gateway.hold(sendOf(480));
  const second = gateway.hold(sendOf(5));
  const lists = gateway.hold(getMonth("/api/expenses"), { at: "answer" });
  await page.reconnect();
  await Promise.all([first.arrived, lists.arrived]);
  await first.release();
  await second.arrived;
  await lists.release();
  await gateway.idle();
  await second.release();
  await page.shows("checks", "1 组待核对 · ¥480");
});

test("the places do not change while the less used ones are open, and take no tap when they do", async (t) => {
  const { app, page } = await start(t);
  await page.tap("#categories button:last-child");
  const rest = await page.places();
  app.record(5000, { category: "旅行" });
  app.record(6000, { category: "旅行" });
  await page.comeBack();
  await page.listed("¥6,000");
  assert.deepEqual(await page.places(), rest);
  await page.tap("#categories button:last-child");
  assert.ok(await page.isHeldOnChange("categories", () => page.comeBack()));
  assert.equal((await page.places())[10], "🧳旅行");
});
