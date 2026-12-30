import assert from "node:assert/strict";
import { test } from "node:test";

import { daysBefore, shiftMonth } from "../../web/entry.js";
import { get, getMonth, send } from "./gateway.mjs";
import { start } from "./harness.mjs";

async function expectView(page, name) {
  await page.until((name) => isShown(document.getElementById(name)), name);
  const state = await page.run(() => {
    const visible = (id) => isShown(document.getElementById(id));
    const tabs = ["show-overview", "show-form", "show-journal"];
    return {
      panes: ["overview", "entry", "journal"].filter(visible),
      pressed: tabs.filter(visible).map((id) => document.getElementById(id).getAttribute("aria-pressed")),
      search: visible("show-search"),
      record: visible("show-entry"),
    };
  });
  assert.deepEqual(state, {
    panes: [name],
    pressed: ["overview", "entry", "journal"].map((pane) => String(pane === name)),
    search: true,
    record: name !== "entry",
  });
}

async function drag(page, selector, dx) {
  const [x, y] = await page.until((selector) => {
    const target = document.querySelector(selector);
    if (!target || target.closest("[inert]")) return null;
    const box = target.getBoundingClientRect();
    const point = [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];
    return target.contains(document.elementFromPoint(...point)) && point;
  }, selector);
  await page.dragFrom(x, y, dx, 0);
}

test("swiping to the journal and back neither picks a category nor opens an entry", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.record(320);
  await page.open();
  await expectView(page, "entry");
  await page.pick("外食");
  await page.type("43");
  await drag(page, "#categories button:nth-child(4)", -190);
  await expectView(page, "journal");
  await drag(page, "#journal .item", 165);
  await expectView(page, "entry");
  assert.equal(await page.run(() => document.querySelector("dialog[open]") !== null), false);
  assert.equal(await page.button(), "记 🍜 外食 ¥43");
  assert.deepEqual(
    app.entries().map((entry) => entry.amount),
    [320],
  );
});

const rows = (page, id) =>
  page.run(
    (id) =>
      [...document.getElementById(id).querySelectorAll(".day, .item")]
        .filter(isShown)
        .map((row) => (row.matches(".day") ? row.textContent : row.querySelector(".money").textContent)),
    id,
  );

test("a horizontal drag on a key or the record button never changes views or submits", async (t) => {
  const { app, page } = await start(t);
  await page.resize(390, 844);
  await page.type("72");
  await page.pick("外食");
  await drag(page, "#key-3", -180);
  await expectView(page, "entry");
  await drag(page, "#submit", 150);
  await expectView(page, "entry");
  assert.equal(await page.amount(), "¥72");
  assert.deepEqual(app.entries(), []);
});

test("the preview cuts off at three rows, not three contributions to today's net spending", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.record(200, { minutes: 3 });
  app.record(100, { minutes: 2 });
  app.record(-30, { minutes: 1 });
  app.record(80);
  await page.open();
  await page.shows("preview", "¥80");
  const [today, ...preview] = await rows(page, "preview");
  assert.match(today, /今天.*¥350(?!\d)/);
  assert.deepEqual(preview, ["¥80", "−¥30", "¥100"]);

  await page.openAdjustment();
  await page.setAdjustment({ amount: "500", reason: "年终奖" });
  await page.tapAdjustment("添加");
  await page.toastSays("调整已加上");
  await page.tap("#show-journal");
  await page.shows("journal", "年终奖");
  const [day, ...journal] = await rows(page, "journal");
  assert.match(day, /今天.*¥350(?!\d)/);
  assert.deepEqual(journal, ["+¥500", "¥80", "−¥30", "¥100", "¥200"]);
});

test("the preview shares three places across days but counts even the entries it stops showing", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  const day = daysBefore(app.today, 1);
  app.record(100, { day });
  app.record(200, { day });
  app.record(300);
  await page.open();
  const amounts = async () => (await rows(page, "preview")).filter((text) => text.startsWith("¥"));
  assert.deepEqual(await amounts(), ["¥300", "¥200", "¥100"]);
  app.record(400);
  await page.comeBack();
  await page.shows("preview", "¥400");
  assert.deepEqual(await amounts(), ["¥400", "¥300", "¥200"]);
  app.changeElsewhere(100, "amount = 120");
  await page.comeBack();
  await page.shows("preview", "¥320");
  assert.deepEqual(await amounts(), ["¥400", "¥300", "¥200"]);
});

test("browsing last month leaves the journal grouped by spending date and the draft dated today", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.record(110);
  app.record(220, { day: `${app.lastMonth}-12` });
  app.record(330, { day: `${app.lastMonth}-05` });
  await page.open();
  await page.pick("外食");
  await page.type("74");
  await page.tap("#show-overview");
  await expectView(page, "overview");
  await page.tapMonth(app.lastMonth);
  await page.shows("entries", "¥330");
  await page.tap("#show-journal");
  await expectView(page, "journal");
  await page.shows("journal", "¥110");
  const next = await page.until(() => {
    if (document.getElementById("journal").innerText.includes("¥330")) return "loaded";
    const older = document.getElementById("older");
    return older && isShown(older) && !older.disabled && "older";
  });
  if (next === "older") {
    await page.tap("#older");
  }
  await page.shows("journal", "¥330");
  const [today, first, twelfth, second, fifth, third] = await rows(page, "journal");
  assert.match(today, /今天.*¥110(?!\d)/);
  assert.match(twelfth, /12日.*¥220(?!\d)/);
  assert.match(fifth, /5日.*¥330(?!\d)/);
  assert.deepEqual([first, second, third], ["¥110", "¥220", "¥330"]);

  await page.tap("#show-entry");
  await expectView(page, "entry");
  await page.shows("preview", "¥110");
  assert.equal(await page.button(), "记 🍜 外食 ¥74");
  await page.submit();
  await page.recorded("74");
  assert.equal(app.entries()[0].spent_on, app.today);
});

test("moving entries around an unchanged day keeps its buttons and the reader's focus", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  const date = (day) => `${app.lastMonth}-${day}`;
  app.record(100, { day: date(10) });
  app.record(200, { day: date(20) });
  await page.open();
  await page.setToday(`${app.thisMonth}-01`); // the journal also reads last month
  await page.look();
  await page.tapMonth(app.lastMonth);
  await page.listed("¥200");
  await page.run(() => {
    window.kept = ["entries", "days-list"].map((id) => document.querySelector(`#${id} .item`));
    window.kept[0].focus();
  });

  app.changeElsewhere(100, `spent_on = '${date(25)}'`);
  app.record(300, { day: date(15) });
  await page.comeBack();
  await page.listed("¥300");
  assert.ok(await page.run(() => document.activeElement === window.kept[0] && window.kept[1].isConnected));
  for (const id of ["entries", "days-list"]) {
    const amounts = await page.run(
      (id) => [...document.querySelectorAll(`#${id} .item .money`)].map((e) => e.textContent),
      id,
    );
    assert.deepEqual(amounts, ["¥100", "¥200", "¥300"]);
  }
});

for (const fromCurrent of [true, false]) {
  test(`the journal rereads a payment moved ${fromCurrent ? "to" : "from"} last month during refresh`, async (t) => {
    const { app, page, gateway } = await start(t, { isOpen: false });
    const first = `${app.thisMonth}-01`;
    const previous = daysBefore(first, 1);
    app.record(785, { day: fromCurrent ? first : previous });
    await page.open();
    await page.setToday(first);
    await page.goJournal();
    await gateway.idle();
    const last = gateway.hold(getMonth("/api/expenses", app.lastMonth));
    await page.comeBack();
    await last.arrived;
    await gateway.idle();
    const moved = fromCurrent ? previous : first;
    app.changeElsewhere(785, `spent_on = '${moved}'`);
    await last.release();
    await gateway.idle();
    const days = await page.run(() =>
      [...document.querySelectorAll("#days-list .item")].map((item) => item.closest("[data-date]").dataset.date),
    );
    assert.deepEqual(days, [moved]);
    assert.equal(app.count(785), 1);
  });
}

test("swapping two equal payments between months cannot show one of them twice", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  const first = `${app.thisMonth}-01`;
  const previous = daysBefore(first, 1);
  app.record(785, { day: first, merchant: "North" });
  app.record(785, { day: previous, merchant: "South" });
  await page.open();
  await page.setToday(first);
  await page.goJournal();
  await gateway.idle();
  const last = gateway.hold(getMonth("/api/expenses", app.lastMonth));
  await page.comeBack();
  await last.arrived;
  await gateway.idle();
  app.changeElsewhere(785, `spent_on = CASE spent_on WHEN '${first}' THEN '${previous}' ELSE '${first}' END`);
  await last.release();
  await gateway.idle();
  const items = await page.run(() => [...document.querySelectorAll("#days-list .item")].map((item) => item.textContent));
  assert.equal(items.length, 2);
  assert.match(items[0], /South/);
  assert.match(items[1], /North/);
});

test("the journal loads the device's last day of the month when the server has already moved on", async (t) => {
  const { app, page } = await start(t);
  const day = daysBefore(`${app.thisMonth}-01`, 1);
  await page.setToday(day);
  app.record(476, { day });
  await page.refresh();
  await page.goJournal();
  assert.match(await page.text("days-list"), /¥476/);
});

test("a refresh spanning month end still loads yesterday for the journal", async (t) => {
  const { app, page, gateway } = await start(t);
  const first = `${app.thisMonth}-01`;
  const yesterday = daysBefore(first, 1);
  await page.setToday(yesterday);
  app.record(475, { day: yesterday });
  await gateway.idle();
  const summary = gateway.hold(getMonth("/api/summary"), { at: "answer" });
  await page.comeBack();
  await summary.arrived;
  await page.setToday(first);
  await summary.release();
  await gateway.idle();
  await page.goJournal();
  await page.shows("days-list", "¥475");
});

test("the day picker and older-month button leave with the old journal", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  app.record(430);
  await page.open();
  await page.goJournal();
  assert.ok(await page.isVisible("older"));
  await page.tap("#jump");
  await page.shows("week", "¥430");
  const lists = gateway.hold(getMonth("/api/summary"));
  app.replaceLedger();
  await page.comeBack();
  await lists.arrived;
  assert.equal(await page.isVisible("week"), false);
  assert.equal(await page.isVisible("older"), false);
  await lists.release();
  await page.shows("days-list", "¥430");
  assert.ok(await page.isVisible("older"));
});

test("a waiting back-date joins its confirmed day only once that month is loaded", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  const day = `${app.startMonth}-12`;
  app.record(360, { day });
  await page.open();
  gateway.lose(send);
  await page.setDate(day);
  await page.record("120");
  await page.waits(1);
  await page.tap("#unsent");
  await page.shows("waiting", "¥120");
  assert.doesNotMatch(await page.text("preview"), /¥120/);
  await page.goJournal();
  assert.doesNotMatch(await page.text("days-list"), /¥120/);
  if (daysBefore(app.today, 6).startsWith(app.thisMonth)) {
    const label = await page.text("older");
    await page.tap("#older");
    await page.until((label) => document.getElementById("older").textContent !== label, label);
  }
  await page.tap("#older");
  await page.shows("days-list", "¥360");
  const [, dayTitle, ...items] = await rows(page, "days-list");
  assert.match(dayTitle, /12日.*1 笔待同步.*¥360/);
  assert.deepEqual(items, ["¥120", "¥360"]);
});

test("a device already in next month counts the server's current month only once", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.record(310);
  await page.open();
  await page.setToday(`${shiftMonth(app.thisMonth, 1)}-01`);
  await page.refresh();
  await page.goJournal();
  const [, day, ...items] = await rows(page, "days-list");
  assert.match(day, /¥310/);
  assert.deepEqual(items, ["¥310"]);
});

for (const [device, day] of [
  ["behind", (app) => daysBefore(`${app.thisMonth}-01`, 1)],
  ["ahead", (app) => `${shiftMonth(app.thisMonth, 1)}-01`],
]) {
  test(`with the device's month ${device}, the month controls follow the month on screen`, async (t) => {
    const { app, page } = await start(t);
    app.record(301);
    app.record(302, { day: `${app.lastMonth}-15` });
    await page.setToday(day(app));
    await page.comeBack();
    await page.look();
    await page.listed("¥301");
    assert.ok(await page.isDisabled("next-month"));
    await page.tap("#previous-month");
    await page.listed("¥302");
    await page.tap("#next-month");
    await page.listed("¥301");
    await page.tapMonth(app.lastMonth);
    await page.listed("¥302");
    await page.tap("#this-month");
    await page.listed("¥301");
    assert.equal(await page.isVisible("this-month"), false);
  });
}

test("a device two months ahead still loads the ledger and offers no month it lacks", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  app.record(303);
  await page.loadAt(`${shiftMonth(app.thisMonth, 2)}-01T12:00:00+09:00`);
  await page.unlocked();
  await page.look();
  await page.listed("¥303");
  await page.tap("#show-menu");
  await page.tap("#menu-year");
  const month = `${Number(app.thisMonth.slice(5))}月`;
  await page.until(() => document.getElementById("yearbook").open);
  assert.match(await page.text("year-summary"), new RegExp(`^${app.thisMonth.slice(0, 4)}`));
  assert.match(await page.run(() => document.querySelector("#year-months").lastElementChild.textContent), new RegExp(`^${month}`));
  assert.ok(await page.isDisabled("later-year"));
  const months = gateway.sent((request) => request.url.includes("month=")).map(({ url }) => /month=([\d-]+)/.exec(url)[1]);
  assert.deepEqual(months.filter((asked) => asked > app.thisMonth), []);
});

for (const behind of [2, 30]) {
  test(`the log skips no month on a device ${behind} months behind`, async (t) => {
    const { app, page, gateway } = await start(t, { isOpen: false });
    const [previous, older, oldest] = [-1, -2, -3].map((delta) => shiftMonth(app.thisMonth, delta));
    app.moveStartTo(oldest);
    app.record(303);
    app.record(444, { day: `${previous}-15` });
    const device = shiftMonth(app.thisMonth, -behind);
    await page.loadAt(`${device}-27T12:00:00+09:00`);
    await page.unlocked();
    await page.tap("#show-journal");
    await page.shows("days-list", "¥303");
    const asked = () => [...new Set(gateway.sent(get("/api/expenses"))
      .flatMap(({ url }) => /month=([\d-]+)/.exec(url)?.[1] ?? []))];
    assert.deepEqual(asked(), device < oldest ? [] : [device]);
    assert.match(await page.text("older"), new RegExp(`${Number(previous.slice(5))}月`));
    await page.tap("#older");
    await page.shows("days-list", "¥444");
    assert.deepEqual(asked().filter((month) => month !== device), [previous]);
    const next = device === older ? oldest : older;
    assert.match(await page.text("older"), new RegExp(`${Number(next.slice(5))}月`));
  });
}

test("after a failed step back, Previous still starts from the month on screen", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  app.record(100);
  app.record(200, { day: `${app.lastMonth}-12` });
  app.record(300, { day: `${app.startMonth}-12` });
  await page.open();
  await page.look();
  gateway.lose(getMonth("/api/summary", app.lastMonth), { once: true });
  await page.tap("#previous-month");
  await page.toastSays("没有更新成功");
  assert.equal((await page.trend()).listed, app.thisMonth);
  await page.listed("¥100");

  await page.tap("#previous-month");
  await page.noToast();
  assert.equal((await page.trend()).listed, app.lastMonth);
  await page.listed("¥200");
});

test("Next retries an inconsistent month and Read again keeps the failed target", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  app.record(200, { day: `${app.lastMonth}-12` });
  await page.open();
  await page.look();
  await page.tapMonth(app.startMonth);
  await page.until(() => document.getElementById("previous-month").disabled);
  const summary = getMonth("/api/summary", app.lastMonth);
  gateway.rewrite(summary, (row) => ({ ...row, spent: row.spent + 1 }));
  await page.tap("#next-month");
  await page.toastSays("没有读全");
  assert.equal((await page.trend()).listed, app.startMonth);

  gateway.heal();
  gateway.lose(summary, { once: true });
  await page.tap("#next-month");
  await page.toastSays("没有更新成功");
  assert.equal((await page.trend()).listed, app.startMonth);
  await page.tap("#toasts button", "重新读取");
  await page.listed("¥200");
  assert.equal((await page.trend()).listed, app.lastMonth);
});

test("jumping to yesterday pushes today's sticky button out from under the heading", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.record(100);
  for (let i = 0; i < 15; ++i) app.record(200, { day: daysBefore(app.today, 1) });
  await page.resize(375, 667);
  await page.open();
  await page.goJournal();
  await page.tap("#jump");
  assert.equal(await page.run(() => getComputedStyle(document.querySelector("#week :disabled"), "::after").content), "none");
  await page.tap("#week button", "昨天");
  const [bar, today, yesterday] = await page.run(() => [
    document.getElementById("bar").getBoundingClientRect().bottom,
    document.querySelector("#days-list button.day").getBoundingClientRect().bottom,
    document.querySelector("#days-list div.day").getBoundingClientRect().top,
  ]);
  assert.equal(yesterday, bar);
  assert.ok(today <= bar);
});

test("the journal's deleted entries link opens the current month's full list even after looking back", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.record(960);
  app.sql("UPDATE expense SET deleted_at = created_at");
  for (let i = 1; i <= 15; ++i) app.record(i);
  await page.resize(375, 667);
  await page.open();
  await page.look();
  await page.tapMonth(app.lastMonth);
  await page.until(() => !document.getElementById("this-month").hidden);
  await page.goJournal();
  await page.tap("#monthly-link");
  await page.until(() => document.querySelector("#entries .deleted")?.textContent.includes("¥960"));
  assert.ok(await page.run(() => {
    const top = document.getElementById("monthly").getBoundingClientRect().top;
    return top >= document.getElementById("bar").getBoundingClientRect().bottom && top < innerHeight / 2;
  }));
});

test("the journal keeps its place independently of the month and returns to today on a second tap", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  for (let i = 1; i <= 24; ++i) app.record(100 + i);
  await page.resize(375, 667);
  await page.open();
  await page.goJournal();
  await page.run(() => scrollTo(0, 550));
  const top = await page.until(() => scrollY > 400 && scrollY);
  await page.look();
  await page.tapMonth(app.lastMonth);
  await page.until(() => !document.getElementById("this-month").hidden);
  await page.goRecord();
  await page.type("360");
  await page.goJournal();
  assert.equal(await page.run(() => scrollY), top);
  await page.tap("#show-journal");
  assert.equal(await page.run(() => scrollY), 0);
  await page.look();
  assert.ok(await page.isVisible("this-month"));
  await page.tap("#show-entry");
  assert.equal(await page.amount(), "¥360");
});

test("a draft still on screen across midnight shows its original date before it can be recorded", async (t) => {
  const { app, page } = await start(t);
  await page.type("850");
  await page.pick("外食");
  await page.passDay();
  await page.submit();
  assert.equal(await page.text("show-days"), "昨天 ▾");
  assert.match(await page.button(), /^昨天 .*¥850$/);
  assert.deepEqual(app.entries(), []);
  await page.submit();
  await page.recorded("850");
  assert.equal(app.entries()[0].spent_on, app.today);
  assert.equal(await page.text("show-days"), "今天 ▾");
});

test("a restored amount is neither extended nor lost by starting a new entry", async (t) => {
  const { app, page } = await start(t);
  await page.make("800", "衣物");
  await page.type("360");
  await page.pick("便利店");
  await page.refund("¥800");
  await page.submit();
  await page.recorded("−800");
  await page.type("2");
  await page.shows("resume-title", "¥360");
  await page.pressEscape();
  assert.equal(await page.amount(), "¥360");
  await page.type("2");
  await page.tap("#new-draft");
  assert.equal(await page.amount(), "¥2");
  assert.equal(await page.button(), "选分类");
  await page.type("380");
  await page.pick("超市日用");
  await page.submit();
  await page.recorded("2,380");
  await page.offers("便利店 ¥360");
  await page.type("5");
  await page.tap("#append-draft");
  assert.equal(await page.amount(), "¥3,605");
  assert.deepEqual(app.entries().map(({ amount }) => amount), [2380, -800, 800]);
});

test("the receipt leaves search tappable immediately, and closing search returns to its tab", async (t) => {
  const { page } = await start(t);
  await page.resize(320, 640);
  await page.tap("#show-journal");
  await page.tap("#show-form");
  await page.tap("#merchant");
  await page.pressKeys("711");
  await page.record("128");
  await page.recorded("128");
  const [x, y] = await page.middleOf("#show-search");
  await page.tapAt(x, y);
  await page.until(() => document.activeElement.id === "search-text");
  await page.pressKeys("711");
  await page.shows("found", "¥128");
  await page.tap("#close-search");
  await expectView(page, "entry");
});
