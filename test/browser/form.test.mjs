// Recording an entry when nothing goes wrong.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { abandon, get, getMonth, save, send } from "./gateway.mjs";
import { monthName, start, startWithUnsent } from "./harness.mjs";
import { daysBefore } from "../../web/entry.js";

const pickedCategory = (page) =>
  page.run(() => document.querySelector("#categories [aria-pressed=true]")?.textContent ?? null);

const topOfKeypad = (page) => page.run(() => document.getElementById("keypad").getBoundingClientRect().top);

const fits = (page) =>
  page.run(
    () =>
      document.getElementById("submit").getBoundingClientRect().bottom <= innerHeight &&
      document.documentElement.scrollWidth <= innerWidth,
  );

test("the button says what is missing, then what it will record", async (t) => {
  const { page, gateway } = await start(t);
  assert.equal(await page.button(), "输入金额，选分类");
  await page.pick("超市日用");
  assert.equal(await page.button(), "输入金额");
  await page.type("12");
  await page.pick("外食");
  assert.equal(await page.button(), "记 🍜 外食 ¥12");
  await page.type("80");
  await page.pick("超市日用");
  assert.equal(await page.button(), "记 🛒 超市日用 ¥1,280");
  await gateway.idle();
  assert.equal(gateway.sent(send).length, 0, "only the button records");
});

test("the whole form fits a phone screen", async (t) => {
  const { page } = await start(t);
  assert.ok(await fits(page));
  await page.resize(360, 640);
  assert.ok(await fits(page));
});

test("the record button fits the entire category and amount without moving on a phone", async (t) => {
  const { app, page } = await start(t);
  const names = ["宠物".repeat(16), "W".repeat(32)];
  app.sql("UPDATE category SET name = ? WHERE id = 1", names[0]);
  app.sql("UPDATE category SET name = ? WHERE id = 2", names[1]);
  await page.resize(320, 640);
  await page.open();
  const bottom = () => page.run(() => document.getElementById("submit").getBoundingClientRect().bottom);
  const before = await bottom();
  const top = await topOfKeypad(page);
  const merchant = "店".repeat(64);
  await page.setMerchant(merchant);
  await page.record("10000000");
  await page.recorded("10,000,000");
  await page.refund("¥10,000,000");

  for (const name of names) {
    await page.pick(name);
    await page.offers(`${name} ${merchant} −¥10,000,000`);
    assert.ok(
      await page.run(() => {
        const button = document.getElementById("submit");
        return button.scrollWidth <= button.clientWidth && button.scrollHeight <= button.clientHeight;
      }),
      `${name} and the amount are not clipped`,
    );
    assert.equal(await page.run(() => document.querySelector("#submit span:last-child").getClientRects().length), 1);
    assert.equal(await topOfKeypad(page), top);
    assert.equal(await bottom(), before);
    assert.ok(await fits(page));
  }
});

test("pasted controls separate words in a merchant without collapsing ordinary spaces", async (t) => {
  const { app, page } = await start(t);
  await page.setMerchant("Red\tApple  西\u007f口\u0085店");
  const merchant = "Red Apple  西 口 店";
  assert.equal(await page.merchant(), merchant);
  await page.record("71");
  await page.listed("¥71");
  assert.equal(app.entries()[0].merchant, merchant);
});

test("an entry is recorded and its merchant remembered, without moving a button", async (t) => {
  const { page } = await start(t);
  const top = await topOfKeypad(page);
  await page.setMerchant("711");
  await page.record("480", "超市日用");
  await page.recorded("480");
  assert.match(await page.notice(), /今天 超市日用 711 ¥480/);
  await page.listHas(1);
  assert.equal(await topOfKeypad(page), top);

  await page.type("1200");
  await page.pick("超市日用");
  assert.match(await pickedCategory(page), /超市日用/);
  assert.equal(await page.button(), "记 🛒 超市日用 ¥1,200");
  await page.pickRecent("711");
  await page.submit();
  await page.recorded("1,200");
  assert.match(await page.notice(), /超市日用 711/);
  assert.equal(await topOfKeypad(page), top);
});

test("a refund starts from its entry and is one of its own, dated today", async (t) => {
  const { app, page } = await start(t);
  await page.setDate(`${app.lastMonth}-20`);
  await page.setMerchant("Kiosk");
  await page.record("300", "衣物");
  await page.shows("remaining", "¥299,700");
  assert.equal(await page.mark(), null);
  await page.look();
  await page.tap("#previous-month");
  await page.refund("¥300");
  assert.equal(await page.mark(), "退款 ✕");
  await page.offers("衣物 Kiosk −¥300");
  await page.erase(2);
  await page.type("5");
  await page.submit();
  await page.recorded("−35");
  const [refund, expense] = app.entries();
  assert.deepEqual([refund.amount, refund.merchant, refund.spent_on], [-35, "Kiosk", app.today]);
  assert.equal(refund.category_id, expense.category_id);
  assert.deepEqual([expense.amount, expense.version], [300, 1]);
  assert.equal(await page.mark(), null);
  assert.equal(await page.amount(), "¥0");
});

test("a refund of a new entry cannot reuse a draft from the same ID in another ledger", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.record(1800, { merchant: "Old" });
  await page.open();
  await page.refund("Old");
  await page.offers("Old −¥1,800");

  app.replaceLedger("USD");
  app.sql("UPDATE expense SET request_id = ?, merchant = 'New', currency = 'USD', amount = 1250", crypto.randomUUID());
  await page.comeBack();
  await page.refund("New");
  assert.equal(await page.button(), "记 🍜 外食 New −$12.50");
  await page.submit();
  await page.says("已记");
  const [refund] = app.entries();
  assert.deepEqual([refund.merchant, refund.currency, refund.amount], ["New", "USD", -1250]);
});

test("reopening a refund uses the latest amount but keeps a partial refund in progress", async (t) => {
  const { app, page } = await start(t, { isOpen: false, baseCurrency: "USD" });
  app.record(1800);
  app.record(-1800); // the newer refund is not the $18.00 purchase
  await page.open();
  await page.refund("$18.00");
  app.changeElsewhere(1800, "amount = 1250");
  await page.comeBack();
  await page.refund("$12.50");
  assert.equal(await page.amount(), "−$12.5");
  await page.erase(2);
  await page.refund("$12.50");
  assert.equal(await page.amount(), "−$12");
});

test("an entry just recorded can be taken back, and a double tap does not bring it back", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.record("860", "便利店");
  await page.recorded("860");
  await page.tap("#notice-actions button", "撤销", 150);
  await page.toastSays("已删除");
  await gateway.idle();
  assert.equal(app.entries().length, 0);
  assert.equal(app.audits("expense.restore"), 0);
  assert.equal(await page.isLooking(), false, "nor does it reach the header below");
  await page.look();
  await page.shows("month-spent", "花了 ¥0");
  await page.tap("#toasts button", "撤销");
  await page.listed("¥860");
  assert.equal(app.entries().length, 1);
});

test("news goes by itself once it could be seen, and a problem stays", async (t) => {
  const { page, gateway } = await start(t, { isOpen: false });
  // Speed up only the news, never storage or network deadlines.
  await page.retimeOnLoad(6000, 600);
  await page.open();
  await page.make("50");
  await page.openEntry("¥50");
  await sleep(1500);
  assert.match(await page.notice(), /^已记/);
  await page.tapEditor("关闭");
  await page.until(() => document.getElementById("notice-text").textContent === "");

  gateway.lose(get("/api/summary"));
  await page.comeBack();
  await page.toastSays("没有更新成功");
  await sleep(1500);
  await page.toastSays("没有更新成功");
  await page.dismissToast();
  assert.equal(await page.toasts(), "");
});

test("a double tap that dismisses a message leaves the one below", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("50");
  await page.openEntry("¥50");
  await page.fill({ note: "n" });
  const held = gateway.hold(save);
  await page.tapEditor("保存");
  await held.arrived;
  await page.forceClose("editor");
  app.changeElsewhere(50, "note = 'other'");
  await held.release();
  await page.toastSays("刚被改过");
  gateway.signOut();
  await page.comeBack();
  await page.says("登录已过期");
  // Whatever is under the finger after the first tap.
  await page.tap("#notice-actions button", "知道了", 150);
  await sleep(500);
  assert.equal(await page.notice(), "");
  assert.match(await page.toasts(), /刚被改过/);
  await page.tap("#toasts button", "重新读取"); // takes taps again
});

test("what became of an entry is in sight where the page had to be scrolled to record it", async (t) => {
  const { page } = await start(t);
  await page.resize(375, 480);
  await page.record("5");
  await page.recorded("5");
  assert.ok(
    await page.run(() => {
      const { top, bottom } = document.getElementById("notice").getBoundingClientRect();
      return scrollY > 0 && top >= 0 && bottom <= innerHeight;
    }),
  );
});

test("a refund taken back leaves nothing, and gives back what was typed before", async (t) => {
  const { app, page } = await start(t);
  await page.make("300", "衣物");
  await page.type("79");
  await page.refund("¥300");
  await page.refund("¥300"); // replaces the first
  assert.equal(await page.amount(), "−¥300");
  await page.tap("#mark");
  assert.equal(await page.amount(), "¥79");
  assert.equal(await page.mark(), "没记完 ✕", "it does not look like the one just recorded");
  await page.pick("其他");
  await page.submit();
  await page.recorded("79");
  assert.equal(await page.amount(), "¥0");
  assert.equal(app.entries().length, 2);
});

test("reopening a shelved refund resumes it once and replaces an untouched suggestion", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.record(420);
  app.record(580);
  await page.open();
  await page.refund("¥420");
  await page.erase(1);
  await page.pick("交通");
  await page.refund("¥580");
  assert.equal(await page.amount(), "−¥580");
  await page.refund("¥420");
  assert.equal(await page.button(), "记 🚃 交通 静的店 −¥42");
  await page.submit();
  await page.listed("−¥42");
  assert.equal(await page.mark(), null);
  assert.equal(await page.amount(), "¥0");
});

test("returning to a variable bill keeps both its amount and the refund it made room for", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.sql("INSERT INTO bill (category_id, merchant) VALUES (9, '电费')");
  app.record(420);
  await page.open();
  await page.tapBill("填金额");
  await page.type("85");
  await page.refund("¥420");
  await page.tapBill("填金额");
  assert.equal(await page.amount(), "¥85");
  await page.submit();
  await page.listed("¥85");
  await page.offers("−¥420");
  await page.tap("#mark");
  assert.equal(await page.mark(), null);
});

test("a partial refund survives opening another refund and cancelling a discard", async (t) => {
  const { app, page } = await start(t);
  await page.make("300", "衣物");
  await page.make("550", "交通");
  await page.refund("¥300");
  await page.erase(3);
  await page.type("80");
  await page.refund("¥550");
  assert.equal(await page.amount(), "−¥550");
  await page.tap("#mark");
  await page.offers("衣物 −¥80");
  await page.tap("#mark");
  await page.shows("decision", "清除");
  await page.pressEscape();
  await page.submit();
  await page.recorded("−80");
  assert.deepEqual(app.entries().map(({ amount }) => amount), [-80, 550, 300]);
});

test("no refund starts from a refund or from unsaved changes, but one does beside a waiting entry", async (t) => {
  const { app, page, gateway } = await start(t);
  const canRefund = () => page.run(() => !document.getElementById("editor-return").matches(":disabled, [hidden]"));
  await page.make("300", "衣物");
  await page.openEntry("¥300");
  await page.canSave();
  assert.ok(await canRefund());
  await page.fill({ note: "n" });
  assert.equal(await canRefund(), false);
  await page.tapEditor("关闭");
  await page.confirmDiscard();
  await page.refund("¥300");
  await page.submit();
  await page.openEntry("−¥300");
  await page.canSave();
  assert.equal(await canRefund(), false);
  await page.tapEditor("关闭");
  gateway.lose(send);
  await page.record("5");
  await page.waits(1);
  await page.refund("¥300");
  await page.offers("−¥300");
  assert.equal(app.entries().length, 2);
});

test("an entry can be dated back, and the list shows one month at a time", async (t) => {
  const { app, page } = await start(t);
  await page.make("50");
  await page.setDate(`${app.lastMonth}-20`);
  await page.record("99", "医疗");
  await page.recorded("99");
  assert.equal(app.entries()[0].spent_on, `${app.lastMonth}-20`);

  await page.look();
  await page.tap("#previous-month");
  await page.listed("¥99");
  assert.equal((await page.list()).length, 1);
  await page.tap("#next-month");
  await page.listed("¥50");
  assert.equal((await page.list()).length, 1);
});

test("a correction keeps a now-invalid date and the original request until the date is fixed", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "72");
  const [original] = await page.waiting();
  const yesterday = daysBefore(app.today, 1);
  await page.setToday(yesterday);
  await page.openWaiting("¥72");
  await page.choose("改一下");
  await page.shows("mark", "没记上");
  await page.unlocked();
  assert.equal(await page.value("date"), app.today);
  assert.ok(await page.isDisabled("submit"));
  assert.equal((await page.waiting())[0].requestId, original.requestId);
  gateway.heal();
  await page.setDate(yesterday);
  await page.submit();
  await page.shows("notice-actions", "撤销");
  assert.deepEqual(app.entries().map(({ amount, spent_on }) => [amount, spent_on]), [[72, yesterday]]);
  assert.deepEqual(await page.waiting(), []);
});

test("a day is chosen in two taps, and a double tap picks no merchant below", async (t) => {
  const { app, page } = await start(t);
  const areShown = () => page.run(() => !document.getElementById("days").hidden);
  const yesterday = daysBefore(app.today, 1);

  for (const merchant of ["Merchant A", "Merchant B", "Merchant C"]) {
    await page.setMerchant(merchant);
    await page.make("7", "外食");
  }

  await page.pick("外食");
  await page.tap("#show-days", null, 150); // opens them only
  assert.ok(await areShown());
  assert.ok(await page.run(() => document.getElementById("days").closest("[inert]") === null)); // a quick choice counts
  await page.type("5"); // closes them, and counts
  assert.equal(await areShown(), false);
  assert.equal(await page.amount(), "¥5");
  await page.tap("#show-days");
  await page.tap("#days button", "昨天", 150);
  await sleep(500);
  assert.equal(await areShown(), false);
  assert.equal(await page.text("show-days"), "昨天 ▾");
  assert.equal(await page.merchant(), "");
  await page.submit();
  await page.recorded("5");
  assert.equal(app.entries()[0].spent_on, yesterday);
  assert.equal(await page.text("show-days"), "今天 ▾");
});

test("the list tells what the month took and the weekdays", async (t) => {
  const { page } = await start(t);
  await page.make("300");
  await page.make("900");
  await page.refund("¥300");
  await page.submit();
  await page.recorded("−300");
  await page.make("50");
  await page.look();
  await page.shows("month-spent", "花了 ¥950");
  await page.openEntry("¥50");
  await page.canSave();
  await page.tapEditor("删除");
  await page.closed();
  await page.shows("month-spent", "花了 ¥900");
  await page.tap("#show-deleted");
  await page.listed("¥50");
  assert.equal(await page.text("month-spent"), "花了 ¥900");
  const weekday = new Intl.DateTimeFormat("zh-CN", { weekday: "short", timeZone: "Asia/Tokyo" }).format();
  assert.equal(await page.run(() => document.querySelector("#entries .day").textContent), `今天 ${weekday}`);
});

test("quick taps stop at the first and the current month", async (t) => {
  const { app, page } = await start(t);
  const shows = (month) => page.until((text) => document.getElementById("month").textContent === text, monthName(month));
  const clickFourTimes = (id) =>
    page.run((id) => {
      for (let i = 0; i < 4; ++i) {
        document.getElementById(id).click();
      }
    }, id);
  await page.look();
  await clickFourTimes("previous-month");
  await shows(app.startMonth);
  await clickFourTimes("next-month");
  await shows(app.thisMonth);
});

for (const isDateFirst of [true, false]) {
  test(`the largest back-dated refund fits, date ${isDateFirst ? "before" : "after"} amount`, async (t) => {
    const { app, page } = await start(t);
    const setDate = () => page.setDate(`${app.lastMonth}-20`);
    await page.resize(360, 640);
    await page.record("10000000");
    await page.recorded("10,000,000");
    const top = await topOfKeypad(page);
    await page.refund("¥10,000,000");

    if (isDateFirst) {
      await page.erase(8);
      await setDate();
      await page.type("10000000");
    }

    if (!isDateFirst) {
      await setDate();
    }

    assert.equal(await page.amount(), "−¥10,000,000");
    assert.ok(
      await page.run(() => {
        const amount = document.getElementById("amount");
        return amount.scrollWidth <= amount.clientWidth;
      }),
      "the amount is not cut off",
    );
    assert.equal(await topOfKeypad(page), top);
  });
}

test("a new merchant leaves the category buttons in place", async (t) => {
  const { page } = await start(t);
  await page.run(() => {
    window.kept = document.querySelector("#categories button");
  });
  await page.setMerchant("新店");
  await page.record("5", "外食");
  await page.recorded("5");
  await page.pick("外食");
  await page.until(() => document.getElementById("recent").textContent.includes("新店"));
  assert.ok(await page.run(() => window.kept.isConnected));
});

test("markup in a merchant stays text and does not widen the page", async (t) => {
  const { page } = await start(t);
  await page.setMerchant("<img src=x onerror=alert(1)>");
  await page.record("1");
  await page.listed("onerror");
  assert.equal(await page.run(() => document.images.length), 0);
  assert.ok(await page.run(() => document.documentElement.scrollWidth <= innerWidth));
});

test("each member sees who recorded what", async (t) => {
  const { page, gateway } = await start(t);
  await page.make("66");
  gateway.member = "b";
  await page.open();
  await page.make("77");
  const [own, other] = await page.list();
  assert.match(own, /\|我\|¥77/);
  assert.match(other, /\|A\|¥66/);
});

// Where the refund button was, the form has its record button or a key then.
for (const [width, height] of [
  [430, 800],
  [360, 640],
  [375, 553],
]) {
  test(`a double tap on refund only starts it, at ${width}×${height}`, async (t) => {
    const { page, gateway } = await start(t);
    await page.resize(width, height);
    await page.make("456", "超市日用");
    await page.openEntry("¥456");
    await page.canSave();
    await page.tap("#editor-return", null, 150);
    await page.offers("超市日用 −¥456");
    await gateway.idle();
    assert.equal(await page.amount(), "−¥456");
    assert.equal(gateway.sent(send).length, 1);
  });
}

test("a double tap on record does not record the draft that comes back", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("456", "超市日用");
  await page.type("79");
  await page.pick("其他");
  await page.refund("¥456");
  await page.offers("超市日用 −¥456");
  // The draft returns on local commit, not on the server's reply.
  const held = gateway.hold(send, { at: "answer" });
  await page.run(() => {
    new MutationObserver((_, observer) => {
      if (document.getElementById("submit").textContent.includes("¥79") && !document.getElementById("entry").disabled) {
        observer.disconnect();
        const { x, y, width, height } = document.getElementById("submit").getBoundingClientRect();
        document.elementFromPoint(x + width / 2, y + height / 2).click();
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "5", bubbles: true }));
        window.hasTapped = true;
      }
    }).observe(document.getElementById("entry"), { attributes: true, childList: true, subtree: true });
  });
  await page.submit();
  await held.arrived;
  await page.until(() => window.hasTapped);
  await held.release();
  await page.recorded("−456");
  await page.offers("其他 ¥79");
  await gateway.idle();
  assert.equal(app.entries().length, 2);
});

test("a refund that was refused is kept beside another one", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("456", "超市日用");
  await page.make("99", "外食");
  await page.refund("¥456");
  gateway.refuse(send, 400, "invalid_input");
  await page.submit();
  await page.says("没有记上");
  gateway.heal();
  await page.choose("改一下");
  await page.offers("−¥456");
  await page.refund("¥99");
  await page.submit();
  await page.recorded("−99");
  await page.offers("超市日用 −¥456");
  await page.submit();
  await page.recorded("−456");
  assert.equal(app.entries().length, 4);
});

test("an open dialog offers the refund as soon as the form is free, and only then", async (t) => {
  const { page, gateway } = await start(t);
  const canRefund = (isWanted) =>
    page.until((isWanted) => document.getElementById("editor-return").matches(":enabled") === isWanted, isWanted);
  await page.make("456", "超市日用");
  gateway.lose(send);
  await page.record("5");
  await page.waits(1);
  const held = gateway.hold(abandon);
  await page.openWaiting("¥5");
  await page.choose("改一下"); // so the form waits for it
  await held.arrived;
  await page.openEntry("¥456");
  await page.canSave();
  await canRefund(false);
  await held.release();
  await canRefund(true);
});

test("lists read on the two sides of midnight are read again, once", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.setToday(`${app.thisMonth}-01`);
  const isRead = getMonth("/api/adjustments");
  const adjustment = { id: 1, requestId: "x", amount: 5, reason: "old", madeOn: `${app.lastMonth}-20`, version: 1 };
  const ofLastMonth = (body) => ({
    ...body,
    month: app.lastMonth,
    adjustments: [{ ...adjustment, createdBy: "a@example.test", createdByName: "A", deletedAt: null }],
  });
  await page.make("456");
  await gateway.idle();
  let count = gateway.sent(isRead).length;
  gateway.rewrite(isRead, ofLastMonth, { once: true });
  await page.comeBack();
  await gateway.idle();
  assert.equal(gateway.sent(isRead).length, count + 2);
  assert.equal((await page.list()).length, 1);

  // Twice in a row: the month on show stays as it was, and the page says so.
  count = gateway.sent(isRead).length;
  gateway.rewrite(isRead, ofLastMonth);
  await page.comeBack();
  await gateway.idle();
  assert.equal(gateway.sent(isRead).length, count + 2);
  assert.deepEqual(await page.list(), ["📌 其他|我|¥456"]);
  await page.toastSays("没有读全");
});

test("that the lists were not read takes nothing away from the news of an entry", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.lose(get("/api/summary"));
  await page.record("500");
  await page.toastSays("没有更新成功");
  await page.recorded("500");
  await page.type("6"); // it covers the form, and coming back tells it again
  assert.equal(await page.toasts(), "");
  await page.erase(1);
  gateway.refuse(send, 400, "invalid_input");
  await page.record("501");
  await page.toastSays("没有更新成功");
  assert.equal(await page.choices(), "改一下,不要了,先放着");
  gateway.heal();
  await page.tap("#toasts button", "重新读取");
  await page.listed("¥500");
  assert.equal(await page.toasts(), "");
  assert.equal(app.count(500), 1);
});
