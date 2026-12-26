// Looking at the monthly budget and changing it.

import assert from "node:assert/strict";
import { test } from "node:test";

import { shiftMonth } from "../../web/entry.js";
import { get, preview, removeBudget, saveBudget } from "./gateway.mjs";
import { start } from "./harness.mjs";

const name = (month) => `${Number(month.slice(0, 4))}年${Number(month.slice(5))}月`;
const stored = (app) =>
  app
    .sql("SELECT effective_month, amount FROM budget_change ORDER BY effective_month")
    .map(({ effective_month, amount }) => `${effective_month} ${amount}`);
const audits = (app) => app.sql("SELECT count(*) AS n FROM audit_log WHERE command LIKE 'budget.%'")[0].n;

// As the other member would; the revision goes with it.
function changeElsewhere(app, month, amount) {
  app.sql(
    "INSERT INTO budget_change VALUES (?, ?, 'b@example.test', '2027-01-01T00:00:00Z') " +
      "ON CONFLICT DO UPDATE SET amount = excluded.amount, set_by = excluded.set_by",
    month,
    amount,
  );
  app.sql("UPDATE ledger SET budget_revision = budget_revision + 1");
}

async function previewChange(page, month, amount) {
  await page.openBudget();
  await page.setBudget(month, amount);
  await page.tapBudget("看看影响");
}

// Waits until act has loaded the page again and nothing on it moves any more: a
// tap would land beside its target.
async function loadsAgain(page, gateway, act) {
  await page.run(() => void (window.isOld = true));
  await act();
  await page.until(() => window.isOld === undefined && !document.getElementById("entry").disabled);
  await gateway.idle();
}

test("a change shows its effect before it is saved, and can be deleted again", async (t) => {
  const { app, page } = await start(t);
  const balance = await page.text("remaining");
  await page.openBudget();
  assert.deepEqual(await page.budgetList(), [`${name(app.startMonth)}起|我|¥100,000`]);
  await page.setBudget(app.lastMonth, "１２０,０００");
  await page.tapBudget("看看影响");
  await page.shows(
    "budget-preview",
    `${name(app.lastMonth)}起，每月预算+¥20,000；截至${name(app.thisMonth)}的结余+¥40,000`,
  );
  assert.deepEqual(stored(app), [`${app.startMonth} 100000`]);
  await page.tapBudget("确认改为 ¥120,000");
  await page.budgetSays("已保存");
  assert.deepEqual(stored(app), [`${app.startMonth} 100000`, `${app.lastMonth} 120000`]);
  await page.shows("remaining", "¥340,000");

  await page.tap("#budget-changes button", `${name(app.lastMonth)}起`);
  await page.tapBudget("删除");
  await page.shows("budget-preview", "每月预算−¥20,000");
  await page.tapBudget("确认删除");
  await page.budgetSays("已删除");
  assert.deepEqual(stored(app), [`${app.startMonth} 100000`]);
  await page.shows("remaining", balance);
  await page.tapBudget("关闭");
  assert.equal(audits(app), 2);
});

test("a double tap on the preview saves nothing, and typing takes the preview back", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.openBudget();
  await page.setBudget(app.thisMonth, "90000");
  await page.repeatSubmitOnText("budget", "budget-preview", { initialClicks: 2 });
  await gateway.idle();
  assert.equal(gateway.sent(saveBudget).length, 0);
  await page.shows("budget-preview", "−¥10,000");
  await page.setBudget(app.thisMonth, "80000");
  await page.shows("budget-submit", "看看影响");
  assert.equal(await page.text("budget-preview"), "");
  assert.equal(audits(app), 0);
});

test("only what the ledger takes can be previewed, and the first budget stays", async (t) => {
  const { app, page } = await start(t);
  await page.openBudget();

  for (const [month, amount] of [
    [app.thisMonth, ""],
    [app.thisMonth, "-1"],
    [app.thisMonth, "100000001"],
    [shiftMonth(app.startMonth, -1), "1"],
    [app.startMonth, "100000"], // as it is
  ]) {
    await page.setBudget(month, amount);
    assert.ok(await page.run(() => document.getElementById("budget-submit").disabled), `${month} ${amount}`);
  }

  assert.ok(await page.run(() => document.getElementById("budget-remove").hidden));
  await page.setBudget(app.thisMonth, "0");
  await page.tapBudget("看看影响");
  await page.shows("budget-preview", "−¥100,000");
});

test("a change by the other member meanwhile leads to a new preview", async (t) => {
  const { app, page } = await start(t);
  await previewChange(page, app.thisMonth, "150000");
  await page.shows("budget-preview", "+¥50,000");
  changeElsewhere(app, app.thisMonth, 130000);
  await page.tapBudget("确认改为 ¥150,000");
  await page.budgetSays("预算刚被改过，请看新的影响再确认");
  await page.shows("budget-preview", "+¥20,000");
  assert.equal((await page.budgetList())[1], `${name(app.thisMonth)}起|B|¥130,000`);
  assert.equal(audits(app), 0);
  await page.tapBudget("确认改为 ¥150,000");
  await page.budgetSays("已保存");
  assert.deepEqual(stored(app), [`${app.startMonth} 100000`, `${app.thisMonth} 150000`]);
});

test("a preview made in another month has to be looked at again", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.openBudget();
  await page.setBudget(app.thisMonth, "150000");
  gateway.rewrite(preview, (body) => ({ ...body, asOfMonth: app.lastMonth }));
  await page.tapBudget("看看影响");
  await page.shows("budget-preview", `截至${name(app.lastMonth)}`);
  gateway.heal();
  await page.tapBudget("确认改为");
  await page.budgetSays("已经到了新的一个月");
  await page.shows("budget-preview", `截至${name(app.thisMonth)}`);
  assert.equal(audits(app), 0);
  await page.tapBudget("确认改为");
  await page.budgetSays("已保存");
});

test("a deletion previewed in another month has to be looked at again", async (t) => {
  const { app, page, gateway } = await start(t);
  app.sql("INSERT INTO budget_change VALUES (?, 120000, 'b@example.test', 't')", app.thisMonth);
  app.sql("UPDATE ledger SET budget_revision = 2");
  await page.openBudget();
  await page.setBudget(app.thisMonth, "120000");
  gateway.rewrite(preview, (body) => ({ ...body, asOfMonth: app.lastMonth }), { once: true });
  await page.tapBudget("删除");
  await page.shows("budget-preview", `截至${name(app.lastMonth)}`);
  await page.tapBudget("确认删除");
  await page.budgetSays("已经到了新的一个月");
  assert.match(gateway.sent(removeBudget)[0].url, new RegExp(`expectedAsOfMonth=${app.lastMonth}`));
  assert.deepEqual(stored(app), [`${app.startMonth} 100000`, `${app.thisMonth} 120000`]);
  assert.equal(audits(app), 0);
  await page.shows("budget-preview", `截至${name(app.thisMonth)}`);
  await page.tapBudget("确认删除");
  await page.budgetSays("已删除");
  assert.deepEqual(stored(app), [`${app.startMonth} 100000`]);
});

for (const [title, fault] of [
  ["a change", "lose"],
  ["the answer to a change", "loseAnswer"],
]) {
  test(`${title} that is lost can be sent again and is applied once`, async (t) => {
    const { app, page, gateway } = await start(t);
    await previewChange(page, app.thisMonth, "150000");
    gateway[fault](saveBudget);
    await page.tapBudget("确认改为 ¥150,000");
    await page.budgetSays("没有收到结果，可能已经保存");
    gateway.heal();
    await page.tapBudget("确认改为 ¥150,000");
    await page.budgetSays("已保存");
    assert.equal(audits(app), 1);
  });
}

async function revertLateChange(app, page, gateway) {
  await previewChange(page, app.startMonth, "200000");
  const late = gateway.hold(saveBudget, { isLost: true });
  await page.tapBudget("确认改为 ¥200,000");
  await page.budgetSays("没有收到结果");
  await page.setBudget(app.startMonth, "100000");
  return late;
}

test("previewing and confirming the old budget stops a lost change that arrives later", async (t) => {
  const { app, page, gateway } = await start(t);
  const late = await revertLateChange(app, page, gateway);
  await gateway.asks(preview, () => page.tapBudget("看看影响"));
  await page.shows("budget-preview", `每月预算不变；截至${name(app.thisMonth)}的结余不变`);
  assert.equal(gateway.sent(saveBudget).length, 1);
  await page.tapBudget("确认改为 ¥100,000");
  await page.budgetSays("已保存");
  assert.equal((await late.release()).status, 409);
  assert.deepEqual(stored(app), [`${app.startMonth} 100000`]);
});

test("closing without confirming the old budget warns about the lost change", async (t) => {
  const { app, page, gateway } = await start(t);
  const late = await revertLateChange(app, page, gateway);
  await page.tapBudget("关闭");
  await page.confirmDiscard();
  await page.toastSays("¥200,000");
  await gateway.idle();
  await late.release();
  assert.deepEqual(stored(app), [`${app.startMonth} 200000`]);
  const problem = await page.run(() => document.querySelector("#toasts .problem")?.textContent);
  assert.match(problem, /¥200,000/);
});

test("a refused correction still warns about the amount that might arrive", async (t) => {
  const { app, page, gateway } = await start(t);
  const late = await revertLateChange(app, page, gateway);
  await page.tapBudget("看看影响");
  gateway.refuse(saveBudget, 503, "unavailable");
  await page.tapBudget("确认改为 ¥100,000");
  await page.budgetSays("不知道上次有没有保存");
  await page.tapBudget("关闭");
  await page.confirmDiscard();
  await page.toastSays("¥200,000");
  assert.doesNotMatch(await page.toasts(), /¥100,000/);
  await late.release();
});

test("closing during another preview still warns about a lost change", async (t) => {
  const { app, page, gateway } = await start(t);
  const late = await revertLateChange(app, page, gateway);
  const held = gateway.hold(preview);
  await page.tapBudget("看看影响");
  await held.arrived;
  await page.forceClose("budget");
  await page.toastSays("¥200,000");
  await held.release();
  await late.release();
});

test("what became of a change whose dialog is gone is told outside", async (t) => {
  const { app, page, gateway } = await start(t);
  await previewChange(page, app.thisMonth, "150000");
  let held = gateway.hold(saveBudget, { at: "answer" });
  await page.tapBudget("确认改为 ¥150,000");
  await held.arrived;
  await page.forceClose("budget");
  await held.release();
  await page.toastSays(`预算已改好：${name(app.thisMonth)}起每月 ¥150,000`);
  await page.shows("remaining", "¥350,000");

  await page.openBudget();
  assert.equal(await page.toasts(), "");
  await page.tap("#budget-changes button", `${name(app.thisMonth)}起`);
  await page.tapBudget("删除");
  await page.shows("budget-preview", "−¥50,000");
  held = gateway.hold(removeBudget);
  await page.tapBudget("确认删除");
  await held.arrived;
  await page.forceClose("budget");
  changeElsewhere(app, app.lastMonth, 1);
  await held.release();
  await page.toastSays(`预算没有改成：删除${name(app.thisMonth)}的改动`);
  await page.dismissToast();
  assert.equal(await page.toasts(), "");
});

test("another ledger ends the dialog, and the next one is about the new ledger", async (t) => {
  const { app, page, gateway } = await start(t);
  await previewChange(page, app.thisMonth, "150000");
  await page.shows("budget-preview", "+¥50,000");
  app.replaceLedger();
  await page.tapBudget("确认改为");
  await page.budgetSays("账本恢复或重建过，没有保存");
  await gateway.asks(get("/api/expenses"), async () => {
    await page.tapBudget("关闭");
    await page.confirmDiscard();
  });
  await gateway.idle();
  await previewChange(page, app.thisMonth, "150000");
  await page.tapBudget("确认改为");
  await page.budgetSays("已保存");
});

test("a refusal for another member stays until it has been read", async (t) => {
  const { app, page, gateway } = await start(t);
  await previewChange(page, app.thisMonth, "150000");
  await page.shows("budget-preview", "+¥50,000");
  gateway.member = "b";
  await page.tapBudget("确认改为");
  await page.budgetSays("现在登录的是另一位成员，没有保存");
  await gateway.idle();
  await page.budgetSays("现在登录的是另一位成员，没有保存");
  await loadsAgain(page, gateway, async () => {
    await page.tapBudget("关闭");
    await page.confirmDiscard();
  });
  await page.openBudget();
  assert.deepEqual(await page.budgetList(), [`${name(app.startMonth)}起|A|¥100,000`]);
  assert.equal(audits(app), 0);
});

test("an expired login is renewed from the dialog", async (t) => {
  const { app, page, gateway } = await start(t);
  await previewChange(page, app.thisMonth, "150000");
  await page.shows("budget-preview", "+¥50,000");
  gateway.signOut();
  await page.tapBudget("确认改为");
  await page.budgetSays("登录已过期，没有保存");
  gateway.heal();
  await loadsAgain(page, gateway, () => page.tapBudget("重新登录"));
  await page.openBudget();
  assert.equal(audits(app), 0);
});

test("a refusal does not deny an earlier change that is still in doubt", async (t) => {
  const { app, page, gateway } = await start(t);
  const offer = async () => {
    await previewChange(page, app.thisMonth, "150000");
    await page.shows("budget-preview", "+¥50,000");
  };
  await offer();
  const late = gateway.hold(saveBudget, { isLost: true });
  await page.tapBudget("确认改为");
  await page.budgetSays("没有收到结果");
  await page.pressEscape();
  await page.confirmDiscard();
  await page.until(() => !document.getElementById("budget").open);
  await page.dismissToast();
  await offer();
  gateway.refuse(saveBudget, 503, "unavailable");
  await page.tapBudget("确认改为");
  await page.budgetSays("不知道上次有没有保存");
  await late.release();
  gateway.heal();
  await page.tapBudget("确认改为");
  await page.budgetSays("已保存");
  assert.equal(audits(app), 1);
});

async function confirmChange(app, page, gateway) {
  await previewChange(page, app.thisMonth, "150000");
  await page.shows("budget-preview", "+¥50,000");
  const held = gateway.hold(saveBudget);
  await page.tapBudget("确认改为 ¥150,000");
  await held.arrived;
  return held;
}

async function saveAndLeave(app, page, gateway) {
  const held = await confirmChange(app, page, gateway);
  await page.forceClose("budget");
  return held;
}

test("an answer leaves a dialog opened since alone", async (t) => {
  const { app, page, gateway } = await start(t);
  const held = await saveAndLeave(app, page, gateway);
  await page.until(() => !document.getElementById("budget").open);
  await page.openBudget();
  await held.release();
  await page.toastSays("预算已改好");
  assert.equal(await page.text("budget-status"), "");
  assert.equal((await page.budgetList()).length, 1);
});

test("a refusal for another member stays to be read when the dialog is gone", async (t) => {
  const { app, page, gateway } = await start(t);
  const held = await saveAndLeave(app, page, gateway);
  gateway.member = "b";
  await held.release();
  await page.toastSays("预算没有改成");
  await gateway.idle();
  await page.toastSays("预算没有改成");
  assert.equal(audits(app), 0);
});

test("the dialog can be opened again before the browser reports its closing", async (t) => {
  const { page } = await start(t);
  await page.openBudget();
  await page.run(() => {
    document.getElementById("budget").close();
    document.getElementById("show-budget").click();
  });
  await page.until(() => document.querySelectorAll("#budget-changes button").length === 1);
  assert.ok(await page.run(() => document.getElementById("budget").open));
});

test("a budget that cannot be read says so", async (t) => {
  const { page, gateway } = await start(t);
  gateway.lose(get("/api/budget-changes"));
  await page.look();
  await page.tap("#show-budget");
  await page.budgetSays("没有读到预算");
  gateway.heal();
  await page.tapBudget("关闭");
  await page.openBudget();
});

test("a refused retry does not deny a budget that is known to be saved", async (t) => {
  const { app, page, gateway } = await start(t);
  const first = await saveAndLeave(app, page, gateway);
  const retry = await confirmChange(app, page, gateway);
  await first.release();
  await page.toastSays("预算已改好");
  // The first save also refreshes the page. It must still see the original ledger.
  await page.shows("remaining", "¥350,000");
  app.replaceLedger();
  gateway.member = "b";
  const refused = await retry.release();
  gateway.member = "a";
  assert.equal(refused.status, 409);
  assert.equal(JSON.parse(refused.body).error.code, "member_mismatch");
  await page.budgetSays("已保存");
  assert.deepEqual(stored(app), [`${app.startMonth} 100000`, `${app.thisMonth} 150000`]);
});
