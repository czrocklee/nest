// The first day: a page without a ledger, and one of a ledger that starts later.

import assert from "node:assert/strict";
import { test } from "node:test";

import { shiftMonth } from "../../web/entry.js";
import { setUp } from "./gateway.mjs";
import { monthName, start, startWithUnsent } from "./harness.mjs";

const kLeft = "\uE012";

const shown = (page) =>
  page.run(() =>
    ["entry", "overview", "setup", "month-bar", "show-entry", "show-history"].filter((id) =>
      isShown(document.getElementById(id)),
    ),
  );
// Until the setup is gone. Returns whether what came in its place takes no taps yet.
const leavesSetup = async (page) => {
  const { isHeld } = await page.until(
    () => !isShown(document.getElementById("setup")) && { isHeld: document.getElementById("entry").closest("[inert]") !== null },
  );
  return isHeld;
};
const asksForSetup = (page) => page.until(() => isShown(document.getElementById("setup")));

async function startAtSetup(t) {
  const started = await start(t, { isOpen: false, hasLedger: false });
  await started.page.load();
  await asksForSetup(started.page);
  await started.page.chooseBase("JPY");
  return started;
}

test("Enter submits setup once without opening the hidden waiting panel", async (t) => {
  const { page, gateway } = await startAtSetup(t);
  await page.setFirstBudget("12345");
  await page.tap("#setup-budget");
  await page.pressEnter();
  await page.unlocked();
  await gateway.idle();
  assert.equal(gateway.sent(setUp).length, 1);
  assert.equal(await page.run(() => document.getElementById("unsent").ariaExpanded), "false");
  assert.equal(await page.isVisible("waiting"), false);
});

test("a new ledger is set up on the page and recorded in at once", async (t) => {
  const { app, page } = await start(t, { isOpen: false, hasLedger: false });
  await page.resize(360, 640);
  await page.load();
  await asksForSetup(page);
  assert.deepEqual(await shown(page), ["setup"]);

  const months = await page.run(() => [...document.getElementById("setup-month").options].map(({ value }) => value));
  assert.equal(await page.value("setup-month"), app.thisMonth);
  assert.deepEqual([months[0], months.at(-1), months.length], [shiftMonth(app.thisMonth, 3), shiftMonth(app.thisMonth, -12), 16]);

  const isReady = () => page.run(() => !document.getElementById("setup-submit").disabled);
  assert.equal(await page.value("setup-currency"), "");
  await page.setFirstBudget("1000");
  assert.equal(await isReady(), false, "a budget alone cannot choose the ledger currency");
  await page.setFirstBudget("");
  await page.chooseBase("JPY");
  assert.equal(await page.text("setup-submit"), "输入每月预算");
  for (const amount of ["", "30万", "100000001"]) {
    await page.setFirstBudget(amount);
    assert.equal(await isReady(), false, amount);
  }

  await page.setFirstBudget("０");
  assert.equal(await isReady(), true);
  assert.match(await page.text("setup-submit"), /¥0$/);
  await page.setFirstBudget("300,000");
  await page.chooseStart(app.lastMonth);
  assert.equal(await page.text("setup-note"), "");
  await page.tap("#setup-submit", `从 ${monthName(app.lastMonth)}开始，每月 ¥300,000`);
  assert.equal(await leavesSetup(page), true, "a double tap types nothing");
  await page.unlocked();
  assert.equal(await page.isLooking(), false);
  assert.deepEqual(app.sql("SELECT start_month, created_by FROM ledger").map(({ ...row }) => row), [
    { start_month: app.lastMonth, created_by: "a@example.test" },
  ]);
  assert.deepEqual(app.sql("SELECT amount FROM budget_change").map(({ amount }) => amount), [300000]);
  await page.record("1280", "外食");
  await page.shows("remaining", "剩余 ¥598,720");
});

test("the server's time zone sets the setup month and the day of the first entry", async (t) => {
  const { app, page } = await start(t, { isOpen: false, hasLedger: false, timeZone: "Pacific/Kiritimati" });
  await page.loadAt("2024-02-29T11:00:00Z"); // March 1 at UTC+14, still February in UTC and Tokyo
  await asksForSetup(page);
  assert.equal(await page.value("setup-month"), "2024-03");
  await page.chooseBase("CNY");
  await page.setFirstBudget("3000");
  await page.tap("#setup-submit");
  await page.unlocked();
  await page.record("12.34", "外食");
  await page.says("已记：今天 外食 12.34元");
  assert.deepEqual(app.entries().map(({ spent_on, amount, currency }) => [spent_on, amount, currency]),
    [["2024-03-01", 1234, "CNY"]]);
});

test("the chosen ledger currency survives a reload, an edit and a refund down to the last cent", async (t) => {
  const { app, page } = await startAtSetup(t);
  await page.chooseBase("USD");
  await page.setFirstBudget("1,500.05");
  await page.shows("setup-submit", "$1,500.05");
  await page.tap("#setup-submit");
  await page.unlocked();
  await page.record("12.34", "外食");
  await page.shows("remaining", "$1,487.71");
  await page.open();
  assert.equal(await page.value("currency-code"), "USD");
  await page.openEntry("$12.34");
  assert.equal(await page.value("editor-amount"), "12.34");
  await page.fill({ amount: "12.35" });
  await page.tapEditor("保存");
  await page.closed();
  await page.shows("remaining", "$1,487.70");
  await page.refund("$12.35");
  await page.submit();
  await page.shows("remaining", "$1,500.05");
  assert.deepEqual(app.entries().map(({ currency, amount, original_amount }) => [currency, amount, original_amount]),
    [["USD", -1235, null], ["USD", 1235, null]]);
});

test("a waiting correction cannot replace setup or the view before the ledger starts", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "90");
  await page.openWaiting("¥90");
  await page.choose("改一下");
  await page.offers("¥90");
  await page.tap("#mark");
  app.sql("DELETE FROM ledger");
  app.sql("DELETE FROM budget_change");
  gateway.heal();
  await page.comeBack();
  await asksForSetup(page);
  assert.ok(await page.run(() => !isShown(document.getElementById("waiting"))));
  await page.chooseBase("JPY");
  await page.setFirstBudget("0");
  await page.chooseStart(shiftMonth(app.thisMonth, 1));
  await page.tap("#setup-submit");
  await leavesSetup(page);
  await page.openWaiting("¥90");
  assert.doesNotMatch(await page.choices(), /改一下|重新记一笔/);
  await page.choose("先放着");
  assert.equal(app.sql("SELECT amount FROM budget_change")[0].amount, 0);
  app.moveStartTo(app.thisMonth);
  await page.comeBack();
  await page.unlocked();
  await page.openWaiting("¥90");
  await page.choose("改一下");
  await page.offers("¥90");
});

test("a ledger of a later month offers only its budget until then", async (t) => {
  const { app, page } = await startAtSetup(t);
  const nextMonth = shiftMonth(app.thisMonth, 1);
  await page.setFirstBudget("300000");
  await page.chooseStart(nextMonth);
  assert.equal(await page.text("setup-note"), `到了 ${monthName(nextMonth)}才能开始记账。`);
  await page.tap("#setup-submit");
  await leavesSetup(page);
  assert.deepEqual(await shown(page), ["overview"]);
  assert.equal(await page.text("remaining"), `账本从 ${monthName(nextMonth)}开始`);

  await page.tap("#show-budget");
  await page.setBudget(nextMonth, "280000");
  await page.tapBudget("看看影响");
  await page.tapBudget("确认改为 ¥280,000");
  await page.budgetSays("已保存");
  await page.tapBudget("关闭");

  // The month has come, and the form with it.
  app.moveStartTo(app.thisMonth);
  await page.comeBack();
  await page.unlocked();
  await page.shows("remaining", "剩余 ¥280,000");
  assert.deepEqual(await shown(page), ["entry"]);
  await page.goJournal();
  assert.deepEqual(await shown(page), ["show-entry", "show-history"]);
});

test("a setup without an answer is found out by a second tap", async (t) => {
  const { app, page, gateway } = await startAtSetup(t);
  await page.setFirstBudget("300000");
  gateway.lose(setUp);
  await page.tap("#setup-submit");
  await page.shows("setup-status", "没有收到结果，可能已经设置好了");
  assert.equal(app.sql("SELECT * FROM ledger").length, 0);

  gateway.heal();
  gateway.loseAnswer(setUp);
  await page.tap("#setup-submit");
  await page.until(() => !document.getElementById("setup-submit").disabled);
  assert.equal(app.sql("SELECT * FROM ledger").length, 1);
  await page.setFirstBudget("500000");
  gateway.heal();
  await page.tap("#setup-submit");
  await page.toastSays("账本已经设置好了");
  await page.shows("remaining", "剩余 ¥300,000");
  assert.equal(app.sql("SELECT * FROM budget_change").length, 1);
});

test("a setup by the other member replaces the question", async (t) => {
  const { app, page, gateway } = await startAtSetup(t);
  await page.setFirstBudget("300000");
  await page.chooseStart(app.lastMonth);
  await page.comeBack(); // changes nothing
  await gateway.idle();
  assert.equal(await page.text("setup-submit"), `从 ${monthName(app.lastMonth)}开始，每月 ¥300,000`);

  const other = await page.secondTab();
  await other.load();
  await asksForSetup(other);
  await other.chooseBase("EUR");
  await other.setFirstBudget("2000");
  await other.tap("#setup-submit");
  await leavesSetup(other);
  await page.activate();
  await page.comeBack();
  await leavesSetup(page);
  await page.shows("remaining", "剩余 €2,000.00");
  assert.equal(await page.value("currency-code"), "EUR");

  app.sql("DELETE FROM budget_change");
  app.sql("DELETE FROM ledger");
  await page.comeBack();
  await asksForSetup(page);
  gateway.refuse(setUp, 401, "unauthenticated");
  await page.chooseBase("JPY");
  await page.setFirstBudget("300000");
  await page.tap("#setup-submit");
  await page.says("登录已过期");
});

test("a grouped amount remains editable without native text replacement", async (t) => {
  const { app, page } = await startAtSetup(t);
  await page.tap("#setup-budget");
  await page.pressKeys("12345");
  await page.run(() => { document.execCommand = () => false; });
  await page.pressKeys("6");
  const amount = () => page.value("setup-budget");
  assert.equal(await amount(), "123,456");
  await page.pressBackspace();
  assert.equal(await amount(), "12,345");
  await page.run(() => { document.execCommand = undefined; });
  await page.pressKeys("7");
  assert.equal(await amount(), "123,457");
  await page.run(() => {
    const field = document.getElementById("setup-budget");
    const options = { bubbles: true, inputType: "insertText", data: "8" };
    field.dispatchEvent(new InputEvent("beforeinput", options)); // not cancelable
    field.value += "8";
    field.dispatchEvent(new InputEvent("input", options));
  });
  assert.equal(await amount(), "1,234,578");
  await page.tap("#setup-submit");
  await page.unlocked();
  assert.equal(app.sql("SELECT amount FROM budget_change")[0].amount, 1234578);
});

test("an unreported paste cannot turn a decimal comma into two more digits", async (t) => {
  const { page } = await startAtSetup(t);
  await page.run(() => {
    const field = document.getElementById("setup-budget");
    const options = { bubbles: true, inputType: "insertFromPaste", data: null };
    field.dispatchEvent(new InputEvent("beforeinput", options));
    field.value = "１，５０";
    field.dispatchEvent(new InputEvent("input", options));
  });
  assert.equal(await page.value("setup-budget"), "１，５０");
  assert.equal(await page.text("setup-submit"), "输入每月预算");
});

test("an edit other than the one announced is left as it is, and refused", async (t) => {
  const { page } = await startAtSetup(t);
  await page.tap("#setup-budget");
  await page.pressKeys("1234");
  // A keyboard that announces a digit and puts in a comma with it.
  const typeFive = (text) =>
    page.run((text) => {
      const field = document.getElementById("setup-budget");
      const options = { bubbles: true, inputType: "insertText", data: "5" };
      field.dispatchEvent(new InputEvent("beforeinput", options));
      field.value += text;
      field.dispatchEvent(new InputEvent("input", options));
      return field.value;
    }, text);
  assert.equal(await typeFive("，5"), "1,234，5");
  assert.equal(await page.text("setup-submit"), "输入每月预算");

  // The same announcement is acted on when it comes true.
  await page.setFirstBudget("1,234");
  assert.equal(await typeFive("5"), "12,345");
  assert.match(await page.text("setup-submit"), /¥12,345$/);
});

test("an amount is grouped while it is typed", async (t) => {
  const { page } = await startAtSetup(t);
  const field = () =>
    page.run(() => {
      const { value, selectionStart } = document.getElementById("setup-budget");
      return `${value.slice(0, selectionStart)}|${value.slice(selectionStart)}`;
    });
  await page.tap("#setup-budget");
  await page.pressKeys("300000");
  assert.equal(await field(), "300,000|");
  assert.match(await page.text("setup-submit"), /¥300,000$/);
  await page.pressBackspace();
  assert.equal(await field(), "30,000|");
  await page.pressKeys(kLeft);
  await page.pressKeys(kLeft);
  await page.pressKeys("5");
  assert.equal(await field(), "300,5|00");
  await page.pressKeys(kLeft + kLeft);
  await page.pressKeys("0");
  assert.equal(await field(), "3,000|,500");

  // What was pasted is not read as another amount.
  const paste = (text) =>
    page.run((text) => {
      const field = document.getElementById("setup-budget");
      field.select();
      const options = { bubbles: true, cancelable: true, data: text, inputType: "insertFromPaste" };
      if (field.dispatchEvent(new InputEvent("beforeinput", options))) {
        field.value = text;
        field.dispatchEvent(new InputEvent("input", options));
      }
    }, text);
  for (const text of ["1,50", "１，５０"]) {
    await paste(text);
    assert.equal(await field(), `${text}|`);
    assert.equal(await page.text("setup-submit"), "输入每月预算");
  }
  await paste("１，");
  await page.pressKeys("50");
  assert.equal(await field(), "１，50|");
  assert.equal(await page.text("setup-submit"), "输入每月预算");
  await paste("280000");
  assert.match((await field()).replace("|", ""), /^280,000$/);
  await page.pressKeys("1");
  assert.equal(await field(), "2,800,001|");
  assert.ok(await page.run(() => document.execCommand("undo")));
  assert.equal((await field()).replace("|", ""), "280,000");
  assert.match(await page.text("setup-submit"), /¥280,000$/);
});
