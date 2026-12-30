// Looking instead of recording: what is left, and what the money went to.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { get, getMonth, send } from "./gateway.mjs";
import { monthName, start } from "./harness.mjs";

const nameOf = (month) => `${Number(month.slice(5))}月`;

async function breakdown(page, button) {
  await page.tap(button);
  await page.until(() => document.getElementById("breakdown").open && isShown(document.getElementById("sum")));
  const result = await page.sum();
  await page.tap("#breakdown button");
  await page.closed("breakdown");
  return result;
}

const progress = (page) =>
  page.run(() => {
    const bar = document.getElementById("progress");
    return isShown(bar) ? bar.firstElementChild.getBoundingClientRect().width / bar.getBoundingClientRect().width : null;
  });

test("the overview takes the place of the form, which comes back as it was left", async (t) => {
  const { page } = await start(t);
  await page.type("12");
  await page.pick("外食");
  await page.look();
  assert.equal(await page.isVisible("entry"), false);
  await page.pressKeys("5"); // nobody sees where it would go
  await page.goRecord();
  assert.equal(await page.isLooking(), false);
  assert.equal(await page.button(), "记 🍜 外食 ¥12");
  await page.tap("#show-overview");
  assert.equal(await page.isLooking(), true);
  await page.shows("show-entry", "继续记 ¥12");
  await page.tap("#show-form");
  assert.equal(await page.isLooking(), false);
  await page.offers("记 🍜 外食 ¥12");
});

test("a receipt opens the entry it confirms, but a problem still needs a decision", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("300");
  await page.tap("#notice-text", null, 120);
  await page.until(() => document.getElementById("editor").open);
  assert.equal(await page.value("editor-amount"), "300");
  await page.tap("#editor-close");
  await page.closed();
  await gateway.idle();
  assert.equal(app.count(300), 1, "a double tap stops at the editor");
  assert.equal(await page.isLooking(), false);

  gateway.refuse(send, 400, "invalid_input");
  await page.record("10");
  await page.says("没有记上");
  await page.tap("#notice-text");
  await page.says("没有记上"); // this one has to be settled
  assert.equal(await page.run(() => document.getElementById("editor").open), false);
});

test("the balance and the month's spending are whole on a narrow phone", async (t) => {
  const { app, page } = await start(t);
  await page.resize(320, 640);
  app.sql("UPDATE budget_change SET amount = 1000000");
  app.record(345678, { category: "外食", merchant: null });
  await page.comeBack();
  await page.look();
  await page.shows("remaining", "¥2,654,322");
  await page.shows("hero-amount", "¥2,654,322");
  await page.shows("hero-spent", "¥345,678");
  assert.ok(
    await page.run(() =>
      ["#remaining span:last-child", "#hero-amount", "#hero-spent b"].every((selector) => {
        const amount = document.querySelector(selector);
        const { left, right, width } = amount.getBoundingClientRect();
        const box = amount.closest("button").getBoundingClientRect();
        return (
          isShown(amount) && width > 0 && amount.scrollWidth <= amount.offsetWidth && left >= box.left && right <= box.right
        );
      }),
    ),
  );
  assert.ok(await page.run(() => document.documentElement.scrollWidth <= innerWidth));
});

test("an overspent balance keeps its minus sign in the header, month and breakdown", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.record(307410, { category: "外食", merchant: null });
  await page.resize(320, 640);
  await page.open();
  assert.equal(await page.text("remaining"), "超支 −¥7,410");
  await page.look();
  assert.equal(await page.text("hero-amount"), "−¥7,410");
  assert.equal((await breakdown(page, "#hero")).超支, "−¥7,410");
});

test("the month shows unsynced entries above the charts without deducting them", async (t) => {
  const { page, gateway } = await start(t);
  await page.resize(320, 640);
  gateway.lose(send);
  await page.record("360");
  await page.waits(1);
  await page.look();
  await page.shows("hero-amount", "¥300,000");
  assert.ok(await page.run(() => {
    const badge = document.getElementById("unsent");
    const box = badge.getBoundingClientRect();
    return box.bottom <= document.getElementById("trend").getBoundingClientRect().top &&
      badge.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }));
  await page.tap("#unsent");
  await page.shows("waiting", "¥360");
});

test("the page opens as it was left", async (t) => {
  const { page } = await start(t);
  await page.look();
  await page.open();
  assert.equal(await page.isLooking(), true);
  await page.goJournal();
  await page.open();
  assert.ok(await page.isVisible("journal"));
  await page.tap("#show-entry");
  await page.open();
  assert.ok(await page.isVisible("entry"));
  assert.equal(await page.isLooking(), false);
});

test("a double tap on the way in or back does nothing more", async (t) => {
  const { page, gateway } = await start(t);
  await page.resize(360, 540);
  await page.type("12");
  await page.pick("外食");
  await page.tap("#show-overview", null, 120);
  assert.equal(await page.isLooking(), true);
  const [x, y] = await page.middleOf("#show-entry");
  await page.tap("#show-entry", null, 120);
  await page.until((x, y) => document.getElementById("submit").contains(document.elementFromPoint(x, y)), x, y);
  await gateway.idle();
  assert.equal(gateway.sent(send).length, 0);
  assert.equal(await page.button(), "记 🍜 外食 ¥12");
});

test("the balance stays in sight over the list, and so does a way back to the form", async (t) => {
  const { app, page } = await start(t);
  Array.from({ length: 20 }, () => app.record(100, { category: "外食", merchant: "A" }));
  await page.comeBack();
  await page.listHas(20);
  const canRecord = () => page.isVisible("show-entry");
  assert.equal(await canRecord(), false, "the form is there");
  await page.look();
  assert.equal(await canRecord(), true);
  await page.run(() => scrollTo(0, document.body.scrollHeight));
  assert.ok(await page.run(() => scrollY > 0));
  assert.ok(
    await page.run(() =>
      ["remaining", "show-entry"].every((id) => {
        const target = document.getElementById(id);
        const { x, y, width, height } = target.getBoundingClientRect();
        return target.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }),
    ),
  );
  await page.tap("#show-entry");
  await page.until(() => !isShown(document.getElementById("show-entry")));
  assert.equal(await page.isLooking(), false);
  assert.equal(await page.run(() => scrollY), 0);
  await page.type("7");
  assert.equal(await page.amount(), "¥7");
});

test("the last entry of the month can be reached above the dock", async (t) => {
  const { app, page } = await start(t);
  Array.from({ length: 20 }, () => app.record(100, { category: "外食", merchant: "A" }));
  await page.comeBack();
  await page.listHas(20);
  await page.look();
  assert.ok(
    await page.run(() => {
      scrollTo(0, document.body.scrollHeight);
      const top = document.getElementById("dock").getBoundingClientRect().top;
      const last = document.querySelector("#entries li:last-child .item");
      const box = last.getBoundingClientRect();
      return box.bottom <= top && last.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }),
  );
});

test("the overview shows how the balance comes about, also while it is changed", async (t) => {
  const { app, page } = await start(t);
  await page.make("700");
  await page.look();
  assert.deepEqual(await breakdown(page, "#hero"), {
    上月结转: "¥200,000",
    本月预算: "+¥100,000",
    已花: "−¥700",
    剩余: "¥299,300",
  });
  assert.equal(await page.text("spent"), `${nameOf(app.thisMonth)}花了 ¥700`);
  await page.openBudget();
  await page.setBudget(app.thisMonth, "150000");
  await page.tapBudget("看看影响");
  await page.tapBudget("确认改为");
  await page.shows("remaining", "¥349,300");
  await page.tapBudget("关闭");

  await page.openAdjustment();
  await page.setAdjustment({ amount: "500", reason: "r" });
  await page.tapAdjustment("添加");
  await page.shows("remaining", "¥349,800");
  assert.deepEqual(await breakdown(page, "#show-sum"), {
    上月结转: "¥200,000",
    本月预算: "+¥150,000",
    "调整（r）": "+¥500",
    已花: "−¥700",
    剩余: "¥349,800",
  });
});

test("the spending opens from the category to its merchants, and the smaller ones fold", async (t) => {
  const { app, page } = await start(t);
  ["外食", "交通", "学校", "医疗", "衣物", "玩乐", "旅行"].forEach((name, i) => app.record(700 - i * 100, { category: name, merchant: null }));
  app.record(5000, { category: "外食", merchant: "A" });
  app.record(3000, { category: "外食", merchant: "a" });
  app.record(-1000, { category: "外食", merchant: "A" });
  await page.look();
  await page.comeBack();
  await page.shows("hero-spent", "已花 ¥9,800");
  const top = ["🍜 外食 4 笔 ¥7,700", "🚃 交通 1 笔 ¥600", "🏫 学校 1 笔 ¥500", "🏥 医疗 1 笔 ¥400", "👕 衣物 1 笔 ¥300"];
  assert.deepEqual(await page.spending(), [...top, "其余 2 类 2 笔 ¥300"]);

  const widths = await page.run(() =>
    [...document.querySelectorAll("#spending .bar span")]
      .filter(isShown)
      .map((e) => e.getBoundingClientRect().width),
  );
  [600, 500, 400, 300].forEach((amount, i) =>
    assert.ok(Math.abs(widths[i + 1] / widths[0] - amount / 7700) < 0.01, `the bar of ¥${amount}`),
  );

  await page.tap("#spending summary", "外食");
  await page.tap("#spending summary", "其余 2 类");
  const open = (count, without) => [
    `🍜 外食 ${count} 笔 ¥7,${without}`,
    "A 3 笔 ¥7,000",
    ...top.slice(1),
    "其余 2 类 2 笔 ¥300",
    "🎡 玩乐 1 笔 ¥200",
    "🧳 旅行 1 笔 ¥100",
  ];
  assert.deepEqual(await page.spending(), open(4, "700").toSpliced(2, 0, "没填商家 1 笔 ¥700"));

  app.record(100, { category: "外食", merchant: null }); // what is open stays open
  await page.comeBack();
  await page.shows("hero-spent", "已花 ¥9,900");
  assert.deepEqual(await page.spending(), open(5, "800").toSpliced(2, 0, "没填商家 2 笔 ¥800"));
});

test("a past month shows what it came to, and the header the balance of today", async (t) => {
  const { app, page } = await start(t);
  app.record(30000, { category: "旅行", merchant: "Rail", day: `${app.lastMonth}-05` });
  app.record(1000, { category: "外食", merchant: null });
  await page.look();
  await page.comeBack();
  await page.shows("hero-spent", "已花 ¥1,000");
  await page.tap("#previous-month");
  await page.shows("hero-spent", "已花 ¥30,000");
  const [before, last, next] = [app.startMonth, app.lastMonth, app.thisMonth].map(nameOf);
  await page.shows("hero-label", `${last}末结余（已转入${next}）`);
  await page.shows("hero-amount", "¥170,000");
  await page.shows("hero-available", "总额度 ¥200,000");
  assert.ok(Math.abs((await progress(page)) - 0.15) < 0.001);
  assert.deepEqual(await breakdown(page, "#hero"), {
    [`${before}结转`]: "¥100,000",
    [`${last}预算`]: "+¥100,000",
    已花: "−¥30,000",
    [`${last}末结余（已转入${next}）`]: "¥170,000",
  });
  assert.deepEqual(await page.spending(), ["🧳 旅行 1 笔 ¥30,000"]);
  assert.equal(await page.isVisible("show-budget"), false);
  assert.equal(await page.isVisible("show-adjustment"), false);
  assert.equal(await page.text("remaining"), "剩余 ¥269,000");
  assert.equal(await page.text("spent"), `${next}花了 ¥1,000`);

  await page.tap("#this-month");
  await page.shows("hero-spent", "已花 ¥1,000");
  await page.shows("hero-label", `${next}剩余`);
  await page.shows("hero-amount", "¥269,000");
  assert.deepEqual(await page.spending(), ["🍜 外食 1 笔 ¥1,000"]);
  assert.equal(await page.isVisible("this-month"), false);
  await page.openBudget();
});

test("a draft that comes back or starts as a refund brings the form with it", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("300");
  await page.look();
  await page.refund("¥300");
  assert.equal(await page.button(), "记 📌 其他 −¥300");
  assert.equal(await page.isLooking(), false);

  const held = gateway.hold(send);
  await page.submit();
  await held.arrived;
  await page.look();
  app.replaceLedger(); // so it was not stored, and can be recorded again
  await held.release();
  await page.choose("重新记一笔");
  await page.offers("记 📌 其他 −¥300");
});

test("the trend announces a monthly note and stops announcing it when cleared", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.sql("INSERT INTO month_memory(month, text) VALUES (?, '海边散步')", app.lastMonth);
  await page.open();
  await page.look();
  const label = (month) => page.run((month) => document.querySelector(`#months [data-month='${month}']`).ariaLabel, month);
  assert.match(await label(app.lastMonth), /家庭记忆/);
  assert.doesNotMatch(await label(app.thisMonth), /家庭记忆/);
  app.sql("UPDATE month_memory SET text = '', version = 2");
  await page.comeBack();
  await page.until(() => !document.querySelector("#months .noted"));
  assert.doesNotMatch(await label(app.lastMonth), /家庭记忆/);
});

test("the trend lists the month tapped and shows it beside its budget", async (t) => {
  const { app, page } = await start(t);
  const { startMonth, lastMonth, thisMonth } = app;
  app.sql("INSERT INTO budget_change (effective_month, amount, set_by, set_at) VALUES (?, 200000, 'x', 'x')", lastMonth);
  app.record(50000, { category: "旅行", merchant: null, day: `${startMonth}-05` });
  app.record(400000, { category: "旅行", merchant: null, day: `${lastMonth}-05` });
  app.record(-200000, { category: "外食", merchant: null }); // a refund alone has no bar
  await page.look();
  await page.comeBack();
  await page.shows("hero-spent", "已花 −¥200,000");
  assert.equal(await progress(page), null, "no progress bar for a net refund");
  assert.deepEqual(await page.trend(), { months: [startMonth, lastMonth, thisMonth], listed: thisMonth });

  // Of the full height, which is the largest amount there is.
  const shares = await page.run(() =>
    [...document.querySelectorAll("#months .plot")].map((plot) => {
      const box = plot.getBoundingClientRect();
      const bar = plot.querySelector(".bar").getBoundingClientRect();
      const budget = plot.querySelector(".budget").getBoundingClientRect();
      return [bar.height / box.height, (box.bottom - budget.bottom) / box.height];
    }),
  );
  [
    [50000, 100000],
    [400000, 200000],
    [0, 200000],
  ].forEach((amounts, i) =>
    amounts.forEach((amount, k) =>
      assert.ok(Math.abs(shares[i][k] - amount / 400000) < 0.03, `${amount}: ${shares[i][k]}`),
    ),
  );
  assert.equal(
    await page.run((month) => document.querySelector(`[data-month="${month}"]`).getAttribute("aria-label"), lastMonth),
    `${monthName(lastMonth)}花了 ¥400,000，预算 ¥200,000`,
  );

  await page.resize(360, 640);
  const place = () =>
    page.run(() => JSON.stringify(document.querySelector("#months button").getBoundingClientRect()));
  const before = await place();
  await page.tapMonth(lastMonth);
  await page.shows("hero-spent", "已花 ¥400,000");
  await page.shows("hero-label", `${nameOf(lastMonth)}末超支`);
  assert.equal(await page.text("hero-amount"), "−¥150,000");
  assert.equal(await progress(page), 1, "an overspent month fills the bar");
  assert.deepEqual(await page.list(), ["🧳 旅行|B|¥400,000"]);
  assert.equal((await page.trend()).listed, lastMonth);
  assert.equal(await place(), before, "the next bar is where it was");

  await page.tapMonth(thisMonth);
  await page.shows("hero-spent", "已花 −¥200,000");
  assert.equal(await progress(page), null);
  assert.equal(await page.isVisible("this-month"), false);
  assert.equal(await place(), before);
});

test("trend labels use the replacement ledger's currency even when the amounts are unchanged", async (t) => {
  const { app, page } = await start(t);
  await page.look();
  const label = () => page.run(() => document.querySelector("#months button").ariaLabel);
  assert.match(await label(), /花了 ¥0，预算 ¥100,000/);

  app.replaceLedger("USD");
  await page.comeBack();
  await page.shows("trend-budget", "$1,000.00");
  assert.match(await label(), /花了 \$0\.00，预算 \$1,000\.00/);
});

for (const list of ["expenses", "bills", "ledger"]) {
  test(`a replacement detected by ${list} invalidates the lists even when the totals still agree`, async (t) => {
    const { app, page, gateway } = await start(t, { isOpen: false });
    app.record(1234);
    await page.open();
    const late = gateway.hold(getMonth(`/api/${list}`));
    const first = list === "ledger" && gateway.hold(get("/api/ledger")); // let the opening read through
    await page.comeBack();
    if (first) await first.release();
    await late.arrived;
    await gateway.idle(); // all the other lists came from the yen ledger
    app.replaceLedger("USD");
    app.sql("UPDATE expense SET currency = 'USD', merchant = 'Shop'");
    app.sql("INSERT INTO bill (category_id, merchant, amount) VALUES (10, 'Music', 5678)");
    const ledger = gateway.hold(get("/api/ledger"));
    await late.release();
    await ledger.arrived;
    assert.deepEqual(await page.list(), []);
    assert.deepEqual(await page.bills(), []);
    await ledger.release();
    await page.listed("$12.34");
    await page.hasBills("📺 Music 订阅|记 $56.78");
  });
}

test("a trend of another moment than the lists is read again, and one month has none", async (t) => {
  const { app, page } = await start(t);
  const { thisMonth } = app;
  await page.look();
  await page.refreshAcrossChange({ before: "trend", after: ["summary", "expenses"] }, () => {
    app.record(700, { category: "外食", merchant: null });
  });
  await page.shows("hero-spent", "已花 ¥700");
  await page.until(
    (month) => document.querySelector(`[data-month="${month}"]`).getAttribute("aria-label").includes("¥700"),
    thisMonth,
  );

  app.moveStartTo(thisMonth);
  await page.comeBack();
  await page.until(() => !isShown(document.getElementById("trend")));
});

test("a trend read after a budget change makes the page reread the earlier balance", async (t) => {
  const { app, page } = await start(t);
  await page.look();
  await page.refreshAcrossChange({ before: "summary", after: ["trend"] }, () => {
    app.sql("UPDATE budget_change SET amount = 60000");
  });
  await page.shows("remaining", "¥180,000");
  assert.equal((await breakdown(page, "#hero")).本月预算, "+¥60,000");
  assert.match(await page.run(() => document.querySelector("#months button:last-child").getAttribute("aria-label")), /¥60,000/);
});

test("the entries of a category or a merchant can be listed alone", async (t) => {
  const { app, page } = await start(t);
  await page.resize(360, 640);
  app.record(5000, { category: "外食", merchant: "A" });
  app.record(3000, { category: "外食", merchant: "a" });
  app.record(700, { category: "外食", merchant: null });
  app.record(90, { category: "交通", merchant: "A" });
  Array.from({ length: 12 }, () => app.record(100, { category: "交通", merchant: "Rail" }));
  app.record(40, { category: "外食", merchant: "A" });
  app.sql("UPDATE expense SET deleted_at = 'x' WHERE amount = 40");
  app.adjust(500, "bonus");
  await page.look();
  await page.comeBack();
  await page.listHas(17);
  assert.equal(await page.filter(), null);

  // With rows enough to fill the screen, one comes to where the finger is.
  const isDialogOpen = () => page.run(() => document.querySelector("dialog[open]") !== null);
  await page.tap("#spending summary", "交通");
  assert.equal(await page.filter(), null, "opening a category does not narrow the list");
  await page.listHas(17);
  await page.tap("#spending .all", "看这 13 笔", 120);
  assert.equal(await page.filter(), "🚃 交通|13 笔，共 ¥1,290");
  await sleep(300);
  assert.equal(await isDialogOpen(), false, "a double tap stops there");
  assert.ok(
    await page.run(() => {
      const box = document.getElementById("filter").getBoundingClientRect();
      const header = document.getElementById("bar").getBoundingClientRect();
      const dock = document.getElementById("dock").getBoundingClientRect();
      return box.top >= header.bottom && box.bottom <= dock.top;
    }),
    "the list is in sight",
  );

  await page.tap("#show-all", null, 120);
  assert.equal(await page.filter(), null);
  await page.listHas(17);
  await sleep(300);
  assert.equal(await isDialogOpen(), false);

  await page.tap("#spending summary", "外食");
  await page.tap("#spending .all", "看这 3 笔");
  assert.equal(await page.filter(), "🍜 外食|3 笔，共 ¥8,700");
  assert.deepEqual(await page.list(), ["🍜 外食|B|¥700", "🍜 a 外食|B|¥3,000", "🍜 A 外食|B|¥5,000"]);

  // One spelled differently is the same merchant, called as it was last.
  await page.tap("#spending .part", "a");
  assert.equal(await page.filter(), "🍜 外食 a|2 笔，共 ¥8,000");
  assert.deepEqual(await page.list(), ["🍜 a 外食|B|¥3,000", "🍜 A 外食|B|¥5,000"]);
  await page.tap("#spending .part", "没填商家");
  assert.equal(await page.filter(), "🍜 外食 没填商家|1 笔，共 ¥700");
  assert.deepEqual(await page.list(), ["🍜 外食|B|¥700"]);

  // It holds while entries come in, and counts no deleted ones.
  await page.tap("#spending .part", "a");
  app.record(1, { category: "外食", merchant: "A" });
  await page.comeBack();
  await page.listed("¥1");
  assert.equal(await page.filter(), "🍜 外食 a|3 笔，共 ¥8,001");
  await page.tap("#show-deleted");
  await page.listed("¥40");
  assert.equal(await page.filter(), "🍜 外食 a|3 笔，共 ¥8,001");
});

test("the list is whole again in another month, another ledger and beside the form", async (t) => {
  const { app, page } = await start(t);
  app.record(5000, { category: "外食", merchant: "A" });
  app.record(20, { category: "外食", merchant: null, day: `${app.lastMonth}-05` });
  app.record(90, { category: "交通", merchant: null, day: `${app.lastMonth}-05` });
  app.record(80, { category: "交通", merchant: null });
  const pick = async () => {
    await page.look();
    await page.run(() => {
      document.querySelector("#spending details").open = true;
    });
    await page.tap("#spending .part", "A");
    assert.equal(await page.filter(), "🍜 外食 A|1 笔，共 ¥5,000");
    await page.listHas(1);
  };
  await page.look();
  await page.comeBack();
  await page.listHas(2);
  await pick();
  await page.tap("#previous-month");
  await page.listHas(2);
  assert.equal(await page.filter(), null);
  await page.tap("#this-month");
  await page.listed("¥5,000");
  assert.equal(await page.filter(), null, "it does not come back");

  await pick();
  app.replaceLedger();
  await page.comeBack();
  await page.listHas(2);
  assert.equal(await page.filter(), null);

  await pick();
  await page.make("7", "交通"); // brings the form back
  assert.equal(await page.filter(), null);
  await page.listHas(3);
});
