// Putting money in or taking it out beside the monthly budget.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { shiftMonth } from "../../web/entry.js";
import { addAdjustment, get, getMonth, removeAdjustment, saveAdjustment, send } from "./gateway.mjs";
import { start } from "./harness.mjs";
import { within } from "./limits.mjs";

const rows = (app) =>
  app
    .sql("SELECT amount, reason, made_on, version, deleted_at FROM adjustment ORDER BY id")
    .map(
      ({ amount, reason, made_on, version, deleted_at }) =>
        `${made_on === app.today ? "" : `${made_on} `}${reason} ${amount} v${version}${deleted_at ? " deleted" : ""}`,
    );

async function draft(page, amount, reason) {
  await page.openAdjustment();
  await page.setAdjustment({ amount, reason });
}

async function add(page, amount, reason) {
  await draft(page, amount, reason);
  await page.tapAdjustment("添加");
  await page.closed("adjustment");
}

async function openRow(page, text) {
  await page.tap("#entries .item", text);
  await page.until(() => document.getElementById("adjustment").open);
}

test("money put in raises the balance and stands in the list, apart from the spending", async (t) => {
  const { app, page } = await start(t);
  await page.make("456");
  await add(page, "50,000", " 年终奖 ");
  await page.toastSays("调整已加上：年终奖 +¥50,000");
  await page.shows("remaining", "¥349,544");
  assert.deepEqual(rows(app), ["年终奖 50000 v1"]);
  assert.deepEqual(await page.list(), ["⚖️ 年终奖 调整|我|+¥50,000", "📌 其他|我|¥456"]);

  await openRow(page, "年终奖");
  assert.ok(await page.isDisabled("adjustment-submit")); // nothing new yet
  await page.setAdjustment({ reason: "存起来" });
  await page.tap("#adjustment label", "拿出去");
  await page.tapAdjustment("保存");
  await page.toastSays("调整已保存：存起来 −¥50,000");
  await page.shows("remaining", "¥249,544");

  const way = () => page.run(() => document.querySelector(".ways :checked")?.parentElement.textContent);
  await page.openAdjustment(); // a new one is put in, whatever the last one was
  assert.equal(await way(), "＋ 放进来");
  await page.tapAdjustment("关闭");
  await openRow(page, "存起来");
  assert.equal(await way(), "− 拿出去");
  await page.tapAdjustment("删除");
  await page.toastSays("调整已删除：存起来 −¥50,000");
  await page.shows("remaining", "¥299,544");
  await page.listHas(1);
  assert.deepEqual(rows(app), ["存起来 -50000 v3 deleted"]);
});

test("a USD withdrawal keeps its cents when reopened", async (t) => {
  const { app, page } = await start(t, { baseCurrency: "USD" });
  await draft(page, "12.05", "存起来");
  await page.tap("#adjustment label", "拿出去");
  await page.tapAdjustment("添加");
  await page.closed("adjustment");
  await page.shows("remaining", "$2,987.95");
  assert.deepEqual(rows(app), ["存起来 -1205 v1"]);
  await openRow(page, "−$12.05");
  assert.equal(await page.value("adjustment-amount"), "12.05");
});

test("an adjustment of an earlier month is carried over and listed there by its day", async (t) => {
  const { app, page } = await start(t);
  app.record(7, { by: "a", day: `${app.lastMonth}-20` });
  app.record(8, { by: "a", day: `${app.lastMonth}-05` });
  await page.openAdjustment();
  await page.setAdjustment({ amount: "1000", reason: "补", date: `${app.lastMonth}-10` });
  await page.tapAdjustment("添加");
  await page.shows("remaining", "¥300,985");
  assert.deepEqual(await page.list(), []);
  await page.tap("#previous-month");
  await page.listHas(3);
  assert.deepEqual(
    (await page.list()).map((row) => row.split("|")[2]),
    ["¥7", "+¥1,000", "¥8"],
  );
  assert.equal(await page.run(() => document.querySelectorAll("#entries .day").length), 3);
});

// Go through the API so that the change and its audit record commit together.
async function writeAdjustment(app, fields, before) {
  const { epoch } = app.sql("SELECT epoch FROM ledger")[0];
  const response = await fetch(`${app.gateway.origin}/api/adjustments${before ? `/${before.id}` : ""}`, {
    method: before ? "PUT" : "POST",
    headers: { "Content-Type": "application/json", "X-Nest-Member": "a@example.test", "X-Nest-Epoch": epoch },
    body: JSON.stringify({ ...fields, ...(before ? { version: before.version } : { requestId: crypto.randomUUID() }) }),
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function acrossMonths({ app, page, gateway }, write) {
  const reads = ["/api/summary", "/api/adjustments"].flatMap((path) => [
    gateway.hold(getMonth(path), { at: "answer" }),
    gateway.hold(getMonth(path, app.lastMonth)),
  ]);
  const done = page.refresh();
  await Promise.all(reads.map((read) => read.arrived));
  await write();
  await Promise.all(reads.map((read) => read.release()));
  await done;
}

test("a credit last month cannot leave the header showing a shortfall from before it", async (t) => {
  const session = await start(t, { isOpen: false });
  const { app, page } = session;
  const madeOn = `${app.lastMonth}-10`;
  await writeAdjustment(app, { amount: -350000, reason: "reserve", madeOn });
  await page.open();
  await page.look();
  await page.tap("#previous-month");
  await page.shows("hero-amount", "−¥150,000");
  assert.equal(await page.text("remaining"), "超支 −¥50,000");
  await acrossMonths(session, () => writeAdjustment(app, { amount: 120000, reason: "credit", madeOn }));
  assert.equal(await page.text("hero-amount"), "−¥30,000");
  assert.equal(await page.text("remaining"), "剩余 ¥70,000");
});

for (const toCurrent of [true, false]) {
  test(`an adjustment moved ${toCurrent ? "into" : "out of"} this month stays in the journal exactly once`, async (t) => {
    const session = await start(t, { isOpen: false });
    const { app, page, gateway } = session;
    const last = `${app.lastMonth}-10`;
    const fields = { amount: 120000, reason: "credit" };
    const before = await writeAdjustment(app, { ...fields, madeOn: toCurrent ? last : app.today });
    await page.open();
    await page.goJournal();
    if (!gateway.sent(getMonth("/api/adjustments", app.lastMonth)).length) {
      await page.tap("#older");
      await page.until(() => !document.getElementById("older").disabled);
    }
    await page.look();
    await page.tap("#previous-month");
    await page.until(() => !document.getElementById("this-month").hidden);
    await page.goJournal();
    const dates = () => page.run(() => [...document.querySelectorAll("#days-list .item")]
      .map((row) => row.closest("[data-date]").dataset.date));
    assert.deepEqual(await dates(), [before.madeOn]);
    const madeOn = toCurrent ? app.today : last;
    await acrossMonths(session, () => writeAdjustment(app, { ...fields, madeOn }, before));
    assert.deepEqual(await dates(), [madeOn]);
  });
}

test("a change of server day on both attempts keeps the previous view", async (t) => {
  const { app, page, gateway } = await start(t);
  await writeAdjustment(app, { amount: 600, reason: "bonus", madeOn: app.today });
  let reads = 0;
  gateway.rewrite(get("/api/ledger"), (ledger) => ({
    ...ledger,
    serverLedgerDay: ++reads % 2 ? `${app.thisMonth}-01` : `${app.thisMonth}-02`,
  }));
  await page.refresh();
  await page.toastSays("没有读全");
  assert.equal(reads, 4);
  assert.equal(await page.text("remaining"), "剩余 ¥300,000");
  assert.deepEqual(await page.list(), []);
  gateway.heal();
  await page.tap("#toasts button", "重新读取");
  await page.listed("bonus");
  await page.shows("remaining", "¥300,600");
});

test("only an amount with a reason and a possible date can be added", async (t) => {
  const { app, page } = await start(t);
  const canAdd = () => page.until(() => document.getElementById("adjustment-submit").matches(":enabled"));
  await page.openAdjustment();
  await page.setAdjustment({ amount: "1", reason: "r" });
  await canAdd();

  for (const fields of [
    { amount: "", reason: "r" },
    { amount: "0", reason: "r" },
    { amount: "100000001", reason: "r" },
    { amount: "1", reason: " " },
    { amount: "1", reason: "r", date: "2999-01-01" },
    { amount: "1", reason: "r", date: "" },
  ]) {
    await page.setAdjustment(fields);
    assert.ok(await page.isDisabled("adjustment-submit"), JSON.stringify(fields));
  }

  await page.setAdjustment({ date: app.today });
  await canAdd();
});

for (const fault of ["lose", "loseAnswer"]) {
  test(`an adjustment is added, changed and deleted once after ${fault}`, async (t) => {
    const { app, page, gateway } = await start(t);
    const twice = async (matches, text) => {
      gateway[fault](matches);
      await page.tapAdjustment(text);
      await page.adjustmentSays("没有收到结果");
      gateway.heal();
      await page.tapAdjustment(text);
      await page.closed("adjustment");
    };
    await draft(page, "500", "r");
    await twice(addAdjustment, "添加");
    await openRow(page, "r");
    await page.setAdjustment({ amount: "600" });
    await twice(saveAdjustment, "保存");
    await page.listed("+¥600");
    await openRow(page, "r");
    await twice(removeAdjustment, "删除");
    assert.deepEqual(rows(app), ["r 600 v3 deleted"]);
    assert.equal(app.audits("adjustment.%"), 3);
  });
}

async function revertLateChange(page, gateway) {
  await add(page, "500", "bonus");
  await openRow(page, "bonus");
  await page.setAdjustment({ amount: "10000" });
  const late = gateway.hold(saveAdjustment, { isLost: true });
  await page.tapAdjustment("保存");
  await page.adjustmentSays("没有收到结果");
  await page.setAdjustment({ amount: "500" });
  return late;
}

test("saving the old adjustment stops a lost change that arrives later", async (t) => {
  const { app, page, gateway } = await start(t);
  const late = await revertLateChange(page, gateway);
  await page.tapAdjustment("保存");
  await page.closed("adjustment");
  assert.equal((await late.release()).status, 409);
  assert.deepEqual(rows(app), ["bonus 500 v2"]);
});

test("closing without saving the old adjustment warns about the lost change", async (t) => {
  const { app, page, gateway } = await start(t);
  const late = await revertLateChange(page, gateway);
  await page.tapAdjustment("关闭");
  await page.closed("adjustment");
  await page.toastSays("bonus +¥10,000");
  await gateway.idle();
  await late.release();
  assert.deepEqual(rows(app), ["bonus 10000 v2"]);
  const problem = await page.run(() => document.querySelector("#toasts .problem")?.textContent);
  assert.match(problem, /bonus \+¥10,000/);
});

test("a corrected attempt changes what the lost one had added", async (t) => {
  const { app, page, gateway } = await start(t);
  await draft(page, "500", "r");
  gateway.loseAnswer(addAdjustment);
  await page.tapAdjustment("添加");
  await page.adjustmentSays("没有收到结果");
  gateway.heal();
  await page.setAdjustment({ amount: "5000" });
  await page.tapAdjustment("添加");
  await page.adjustmentSays(`上次填的已经加上了，现在是“${app.today} r +¥500”。再点保存会换成你写的`);
  assert.deepEqual(rows(app), ["r 500 v1"]);
  await page.tapAdjustment("保存");
  await page.closed("adjustment");
  assert.deepEqual(rows(app), ["r 5000 v2"]);
});

test("a change by the other member is shown before it can be replaced", async (t) => {
  const { app, page } = await start(t);
  await add(page, "500", "r");
  await openRow(page, "r");
  await page.setAdjustment({ reason: "mine" });
  app.sql("UPDATE adjustment SET amount = 900, version = 2");
  await page.tapAdjustment("保存");
  await page.adjustmentSays(`这笔调整刚被改过，现在是“${app.today} r +¥900”`);
  assert.deepEqual(rows(app), ["r 900 v2"]);
  await page.tapAdjustment("保存");
  await page.closed("adjustment");
  assert.deepEqual(rows(app), ["mine 500 v3"]);

  // The date alone counts too.
  await openRow(page, "mine");
  await page.setAdjustment({ amount: "600" });
  app.sql("UPDATE adjustment SET made_on = ?, version = 4", `${app.lastMonth}-10`);
  await page.tapAdjustment("保存");
  await page.adjustmentSays(`现在是“${app.lastMonth}-10 mine +¥500”`);
  app.sql("UPDATE adjustment SET made_on = ?, version = 3", app.today);
  await page.tapAdjustment("关闭");
  await page.confirmDiscard();
  await page.listed("+¥500");

  await openRow(page, "mine");
  app.sql("UPDATE adjustment SET deleted_at = 't', version = 4");
  await page.tapAdjustment("删除");
  await page.closed("adjustment"); // as wanted, whoever did it
  await page.listHas(0);
});

async function addAndLeave(page, held) {
  await page.tapAdjustment("添加");
  await held.arrived;
  await page.forceClose("adjustment");
}

test("what became of an adjustment whose dialog is gone is told outside", async (t) => {
  const { app, page, gateway } = await start(t);
  await draft(page, "500", "r");
  let held = gateway.hold(addAdjustment);
  await addAndLeave(page, held);
  await page.closed("adjustment");
  await held.release();
  await page.toastSays("调整已加上：r +¥500");
  await openRow(page, "r");
  await page.setAdjustment({ amount: "600" });
  held = gateway.hold(saveAdjustment);
  await page.tapAdjustment("保存");
  await held.arrived;
  await page.forceClose("adjustment");
  app.sql("UPDATE adjustment SET amount = 700, version = 2");
  await held.release();
  await page.toastSays(`调整没有改成：r +¥600。这笔调整刚被改过，现在是“${app.today} r +¥700”`);
  await page.listed("+¥700");
  await page.dismissToast();

  await draft(page, "1", "s");
  held = gateway.hold(addAdjustment);
  await addAndLeave(page, held);
  app.replaceLedger();
  await held.release();
  await page.toastSays("调整没有加上：s +¥1");
});

test("the double tap that opens an adjustment does not delete it", async (t) => {
  const { app, page, gateway } = await start(t);
  await add(page, "500", "r");
  await page.listed("+¥500");
  await page.run(() => {
    document.querySelector("#entries .item").click();
    document.getElementById("adjustment-remove").click();
  });
  await gateway.idle();
  assert.deepEqual(rows(app), ["r 500 v1"]);
  await page.tapAdjustment("删除");
  await page.closed("adjustment");
  assert.deepEqual(rows(app), ["r 500 v2 deleted"]);
});

test("a refused deletion shows the adjustment as it is, with nothing to save", async (t) => {
  const { app, page } = await start(t);
  await add(page, "500", "r");
  await openRow(page, "r");
  app.sql("UPDATE adjustment SET amount = -900, reason = 's', version = 2");
  await page.tapAdjustment("删除");
  await page.adjustmentSays(`这笔调整刚被改过，现在是“${app.today} s −¥900”。再点删除会删掉它`);
  await page.until(() => document.getElementById("adjustment-remove").matches(":enabled"));
  assert.ok(await page.isDisabled("adjustment-submit"));
  assert.deepEqual(
    await page.run(() => ["amount", "reason"].map((name) => document.getElementById(`adjustment-${name}`).value)),
    ["900", "s"],
  );
  await page.tapAdjustment("删除");
  await page.closed("adjustment");
  assert.deepEqual(rows(app), ["s -900 v3 deleted"]);
});

// Stored without an answer, never arrived, and still on its way when the same
// is added again.
for (const [name, fail] of [
  ["whose answer was lost", (gateway) => gateway.loseAnswer(addAdjustment)],
  ["that was lost", (gateway) => gateway.lose(addAdjustment)],
  ["that is late", (gateway) => gateway.hold(addAdjustment, { isLost: true })],
]) {
  test(`an adjustment ${name} is not added twice after closing the dialog`, async (t) => {
    const { app, page, gateway } = await start(t);
    await page.openAdjustment();
    // A refresh reads last month too in the first days of a month, and would tell of it.
    await page.setAdjustment({ amount: "500", reason: "r", date: `${app.startMonth}-10` });
    const held = fail(gateway);
    await page.tapAdjustment("添加");
    await page.adjustmentSays("没有收到结果");
    gateway.heal();
    await page.tapAdjustment("关闭");
    await page.confirmDiscard();
    await page.openAdjustment();
    await page.adjustmentSays("上次这笔没有收到结果，可能已经加上");
    await page.tapAdjustment("添加");
    await page.closed("adjustment");
    await page.toastSays("调整已加上：r +¥500");
    await held?.release();
    const added = `${app.startMonth}-10 r 500 v1`;
    assert.deepEqual(rows(app), [added]);

    // The next one is another.
    await page.openAdjustment();
    assert.equal(await page.text("adjustment-status"), "");
    await page.setAdjustment({ amount: "500", reason: "r" });
    await page.tapAdjustment("添加");
    await page.closed("adjustment");
    assert.deepEqual(rows(app), [added, "r 500 v1"]);
  });
}

test("an adjustment closed while it is sent is not added again either", async (t) => {
  const { app, page, gateway } = await start(t);
  await draft(page, "500", "r");
  const held = gateway.hold(addAdjustment);
  await addAndLeave(page, held);
  await page.openAdjustment();
  await page.tapAdjustment("添加");
  await page.closed("adjustment");
  await held.release();
  await gateway.idle();
  assert.deepEqual(rows(app), ["r 500 v1"]);
  assert.equal((await page.toasts()).split("调整已加上").length - 1, 1); // told once
});

for (const [width, height, isSlow] of [
  [390, 510, false],
  [390, 565, false],
  [390, 510, true],
]) {
  const answer = isSlow ? ", after a slow answer" : "";
  test(`a double tap on the button that saves reaches nothing below, at ${width}×${height}${answer}`, async (t) => {
    const { app, page, gateway } = await start(t);
    await page.resize(width, height);
    await add(page, "400", "r");
    await page.goRecord();
    await page.type("45");
    await page.pick("超市日用");
    await page.tap("#preview .item", "r");
    await page.run(() => scrollTo(0, 0)); // the form lies below
    await page.setAdjustment({ amount: "500" });
    const point = await page.until(() => {
      const button = document.getElementById("adjustment-submit");

      if (button.matches(":disabled")) {
        return null;
      }

      button.scrollIntoView({ block: "center" });
      const save = button.getBoundingClientRect();
      for (const key of document.querySelectorAll("#keypad button, #submit")) {
        const rect = key.getBoundingClientRect();
        const left = Math.max(save.left, rect.left);
        const top = Math.max(save.top, rect.top);
        const right = Math.min(save.right, rect.right);
        const bottom = Math.min(save.bottom, rect.bottom);
        if (right - left > 8 && bottom - top > 8) {
          const point = [Math.round((left + right) / 2), Math.round((top + bottom) / 2)];
          if (button.contains(document.elementFromPoint(...point))) {
            return point;
          }
        }
      }
      return null;
    });
    const held = isSlow ? gateway.hold(saveAdjustment, { at: "answer" }) : null;
    await page.run((x, y) => {
      document.getElementById("adjustment").addEventListener("close", () => {
        // Hit-test at close, not a round trip to the driver later.
        window.heldOnClose = document.getElementById("record").inert;
        document.elementFromPoint(x, y).click();
      });
    }, ...point);
    await page.tapAt(...point);

    if (held !== null) {
      await held.arrived;
      await sleep(600); // the hold of a tap is over (kSwapMs in web/dom.js), that of the close still to come
      await held.release();
    }

    // The second half lands where the button was, on the form, once it is gone.
    await page.until(() => window.heldOnClose !== undefined);
    assert.ok(await page.run(() => window.heldOnClose));
    await page.shows("remaining", "¥300,500");
    await gateway.idle();
    assert.deepEqual(rows(app), ["r 500 v2"]);
    assert.equal(app.entries().length, 0);
    assert.equal(await page.amount(), "¥45");
    await page.until(() => !document.getElementById("record").inert);
    assert.ok(await page.run((x, y) => document.elementFromPoint(x, y).closest("#keypad button, #submit") !== null, ...point));
    await page.submit(); // after a moment it works again
    await page.recorded("45");
  });
}

test("signing in again does not forget an adjustment that is still on its way", async (t) => {
  const { app, page, gateway } = await start(t);
  const late = await sendLate(page, gateway, "r");
  gateway.signOut();
  await page.tapAdjustment("添加");
  await page.adjustmentSays("登录已过期，不知道上次有没有保存");
  gateway.heal();
  await page.tapAdjustment("重新登录");
  await page.closed("adjustment");
  await page.unlocked();
  await page.listHas(0);

  // A refusal does not settle what was sent before the reload.
  await page.openAdjustment();
  await page.adjustmentSays("上次这笔没有收到结果，可能已经加上");
  gateway.refuse(addAdjustment, 503, "unavailable");
  await page.tapAdjustment("添加");
  await page.adjustmentSays("不知道上次有没有保存");
  gateway.heal();
  await page.tapAdjustment("关闭");
  await page.openAdjustment();
  await page.adjustmentSays("上次这笔没有收到结果，可能已经加上");
  await page.tapAdjustment("添加");
  await page.closed("adjustment");
  await late.release();
  assert.deepEqual(rows(app), ["r 500 v1"]);
});

test("the list settles an adjustment whose answer was lost", async (t) => {
  const { app, page, gateway } = await start(t);
  const late = await leaveUnanswered(page, gateway, "r");
  assert.equal(await page.toasts(), "");
  await late.release();
  await page.comeBack();
  await page.toastSays("调整已加上：r +¥500");
  await page.openAdjustment();
  assert.equal(await page.text("adjustment-status"), "");
  await page.setAdjustment({ amount: "500", reason: "r" });
  await page.tapAdjustment("添加");
  await page.closed("adjustment");
  assert.deepEqual(rows(app), ["r 500 v1", "r 500 v1"]);
});

test("a refused retry does not deny what is known to be added", async (t) => {
  const { app, page, gateway } = await start(t);
  let first = await reopenBeforeAnswer(page, gateway, "r");
  await page.adjustmentSays("上次这笔没有收到结果");
  await first.release();
  await page.toastSays("调整已加上：r +¥500");
  gateway.refuse(addAdjustment, 503, "unavailable");
  await page.tapAdjustment("添加");
  await page.closed("adjustment");
  gateway.heal();
  await gateway.idle();
  assert.equal(await page.toasts(), "调整已加上：r +¥500");
  assert.deepEqual(rows(app), ["r 500 v1"]);

  // Nor outside, once the dialog of the retry is gone.
  first = await reopenBeforeAnswer(page, gateway, "r");
  await page.adjustmentSays("上次这笔没有收到结果");
  const retry = gateway.hold(addAdjustment);
  await addAndLeave(page, retry);
  await first.release();
  await page.toastSays("调整已加上：r +¥500");
  await gateway.idle();
  gateway.member = "b";
  await retry.release();
  gateway.member = "a";
  await gateway.idle();
  assert.equal(await page.toasts(), "调整已加上：r +¥500");
  assert.deepEqual(rows(app), ["r 500 v1", "r 500 v1"]);
});

test("a replacement ledger cannot change the currency of an adjustment waiting for review", async (t) => {
  const { app, page, gateway } = await start(t, { baseCurrency: "USD" });
  await draft(page, "12.34", "Cash");
  gateway.lose(addAdjustment);
  await page.tapAdjustment("添加");
  await page.adjustmentSays("没有收到结果");

  gateway.heal();
  app.replaceLedger("JPY");
  await page.open();
  await page.shows("remaining", "¥300,000");
  await page.toastSays("账本恢复或重建过：Cash +$12.34。请在列表里核对");
  assert.deepEqual(rows(app), []);
  assert.equal(gateway.sent(addAdjustment).length, 1);
});

test("the success of an adjustment in a ledger replaced since is not called one", async (t) => {
  const { app, page, gateway } = await start(t);
  await draft(page, "500", "r");
  const held = gateway.hold(addAdjustment, { at: "answer" });
  await addAndLeave(page, held);
  app.replaceLedger();
  app.sql("DELETE FROM adjustment");
  await page.comeBack();
  await gateway.idle();
  await held.release();
  await page.toastSays("账本恢复或重建过：r +¥500。请在列表里核对");
  assert.doesNotMatch(await page.toasts(), /已加上/);
  await page.dismissToast();
  await page.openAdjustment();
  assert.equal(await page.text("adjustment-status"), "");
});

const kept = (page) =>
  page.run(async () => {
    const { Additions } = await import("/pending.js");
    return (await new Additions("adjustment").read("a@example.test")).attempts.length;
  });

// Sends one that reaches the server only when released, and whose answer is lost.
async function sendLate(page, gateway, reason = "bonus") {
  const held = gateway.hold(addAdjustment, { isLost: true });
  await draft(page, "500", reason);
  await page.tapAdjustment("添加");
  await held.arrived;
  await page.adjustmentSays("没有收到结果");
  return held;
}

async function leaveUnanswered(page, gateway, reason) {
  const late = await sendLate(page, gateway, reason);
  await page.tapAdjustment("关闭");
  await page.confirmDiscard();
  await gateway.idle();
  return late;
}

test("an already open dialog cannot add what another tab just sent", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.openAdjustment();
  const next = await page.secondTab();
  await next.open();
  const late = await sendLate(next, gateway);
  await page.activate();
  await page.setAdjustment({ amount: "500", reason: "bonus" });
  await page.tapAdjustment("添加");
  await page.adjustmentSays("另一页");
  await gateway.idle();
  assert.equal(gateway.sent(addAdjustment).length, 1);
  assert.ok(await page.isDisabled("adjustment-submit"));

  await page.tapAdjustment("关闭");
  await page.confirmDiscard();
  await page.openAdjustment();
  await page.adjustmentSays("上次这笔没有收到结果");
  await page.tapAdjustment("添加");
  await page.closed("adjustment");
  await page.toastSays("调整已加上：bonus +¥500");
  await late.release();
  assert.deepEqual(rows(app), ["bonus 500 v1"]);
});

test("another tab confirms an unanswered adjustment while its original dialog is open", async (t) => {
  const { app, page, gateway } = await start(t);
  await draft(page, "500", "bonus");
  gateway.loseAnswer(addAdjustment);
  await page.tapAdjustment("添加");
  await page.adjustmentSays("没有收到结果");
  gateway.heal();

  const other = await page.secondTab();
  await other.open();
  await other.toastSays("调整已加上：bonus +¥500");
  await page.activate();
  await page.listed("+¥500");
  await page.tapAdjustment("关闭");
  await page.confirmDiscard();
  await page.closed("adjustment");
  await gateway.idle();

  await page.openAdjustment();
  assert.equal(await page.text("adjustment-status"), "上次那笔已经在账本里了，请在列表里核对");
  assert.equal(await page.value("adjustment-amount"), "");
  assert.equal(gateway.sent(addAdjustment).length, 1);
  assert.deepEqual(rows(app), ["bonus 500 v1"]);
});

test("the list that confirms a late addition shows its effect on the balance", async (t) => {
  const { page, gateway } = await start(t);
  const late = await leaveUnanswered(page, gateway);

  // The summary is read before the addition reaches the ledger, the list after.
  const summary = gateway.hold(get("/api/summary"), { at: "answer" });
  const list = gateway.hold(getMonth("/api/adjustments"));
  await page.comeBack();
  await Promise.all([summary.arrived, list.arrived]);
  await late.release();
  await list.release();
  await summary.release();
  await page.toastSays("调整已加上：bonus +¥500");
  await page.listed("+¥500");
  assert.equal(await page.text("remaining"), "剩余 ¥300,500");
});

test("a list read before the ledger was replaced keeps what another tab sent to the new one", async (t) => {
  const { app, page, gateway } = await start(t);
  const old = gateway.hold(get("/api/merchants"), { at: "answer" });
  await page.comeBack();
  await old.arrived;
  await gateway.idle();
  app.replaceLedger();
  const next = await page.secondTab();
  await next.open();
  const first = await sendLate(next, gateway);
  assert.equal(await kept(next), 1);

  // The old tab's lists are of the old ledger, read before that send.
  await old.release();
  await gateway.idle();
  assert.equal(await kept(next), 1);
  assert.doesNotMatch(await page.toasts(), /bonus/);

  await next.open(); // reloaded
  await next.openAdjustment();
  await next.adjustmentSays("可能已经加上");
  await next.tapAdjustment("添加");
  await next.closed("adjustment");
  await first.release();
  await gateway.idle();
  assert.deepEqual(rows(app), ["bonus 500 v1"]);
});

test("an adjustment whose request ID this device cannot keep is not sent", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.run(() => {
    const { put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.put = function (record, key) {
      if (record.attempts?.some(({ content }) => content?.reason === "bonus")) {
        throw new DOMException("full", "QuotaExceededError");
      }
      return put.call(this, record, key);
    };
  });
  await draft(page, "500", "bonus");
  await page.tapAdjustment("添加");
  await page.adjustmentSays("存不下");
  assert.equal(await page.isDisabled("adjustment-submit"), true);
  assert.equal(gateway.sent(addAdjustment).length, 0);
  assert.deepEqual(rows(app), []);
});

// Let IndexedDB commit, but withhold the notification from the page. On a
// refresh only the adjustment has a pending attempt, not the entry or catalog.
async function holdCompletion(page, operation) {
  await page.run((operation) => {
    const original = IDBObjectStore.prototype[operation];
    IDBObjectStore.prototype[operation] = function (...args) {
      const request = original.apply(this, args);
      request.addEventListener("success", () => {
        if (operation === "get" && !request.result?.attempts?.length) {
          return;
        }
        IDBObjectStore.prototype[operation] = original;
        const { oncomplete } = this.transaction;
        this.transaction.oncomplete = (event) => {
          window.finishTransaction = () => oncomplete(event);
        };
      });
      return request;
    };
  }, operation);
}

async function timeOutClaim(page) {
  await holdCompletion(page, "put");
  await page.tapAdjustment("添加");
  await page.adjustmentSays("没有发出");
  await page.tapAdjustment("关闭");
  await page.confirmDiscard();
  await page.openAdjustment();
}

test("a timed-out adjustment claim leaves the slot free for another tab", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.openAdjustment();
  const next = await page.secondTab();
  await next.open();
  await draft(next, "500", "bonus");
  await timeOutClaim(next);
  assert.equal(await next.text("adjustment-status"), "");
  await page.activate();
  await page.setAdjustment({ amount: "700", reason: "gift" });
  await page.tapAdjustment("添加");
  await page.closed("adjustment");
  await next.run(() => window.finishTransaction());
  await gateway.idle();
  assert.equal(gateway.sent(addAdjustment).length, 1);
  assert.deepEqual(rows(app), ["gift 700 v1"]);
});

test("a timed-out adjustment claim on retry keeps the attempt actually sent", async (t) => {
  const { app, page, gateway } = await start(t);
  const late = await sendLate(page, gateway);
  await page.setAdjustment({ amount: "700" });
  await timeOutClaim(page);
  await page.run(() => window.finishTransaction());
  await page.adjustmentSays("可能已经加上");
  assert.equal(await page.value("adjustment-amount"), "500");
  assert.equal(gateway.sent(addAdjustment).length, 1);
  await page.tapAdjustment("添加");
  await page.closed("adjustment");
  await late.release();
  assert.deepEqual(rows(app), ["bonus 500 v1"]);
});

test("a slow adjustment snapshot defers settlement, not the ledger refresh", async (t) => {
  const { page, gateway } = await start(t);
  const late = await leaveUnanswered(page, gateway);
  await late.release();
  await holdCompletion(page, "get");
  const ledger = gateway.hold(get("/api/ledger"));
  await page.comeBack();
  await within(3_000, "the ledger before the five-second storage timeout", ledger.arrived);
  await page.run(() => window.finishTransaction());
  await ledger.release();
  await page.listed("+¥500");
  assert.equal(await kept(page), 1);
  await page.comeBack();
  await page.toastSays("调整已加上：bonus +¥500");
  assert.equal(await kept(page), 0);
});

test("one failed read when reopening an adjustment cannot offer a second ID", async (t) => {
  const { page, gateway } = await start(t);
  const late = await leaveUnanswered(page, gateway);
  await page.run(() => {
    const { get } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.get = function (key) {
      IDBObjectStore.prototype.get = get;
      const request = get.call(this, key);
      this.transaction.abort();
      return request;
    };
  });
  await page.openAdjustment();
  await page.adjustmentSays("读不到");
  assert.ok(await page.isDisabled("adjustment-submit"));
  await page.tapAdjustment("关闭");
  await page.openAdjustment();
  await page.adjustmentSays("上次这笔");
  assert.equal(gateway.sent(addAdjustment).length, 1);
  await late.release();
});

async function reopenBeforeAnswer(page, gateway, reason = "bonus") {
  const held = gateway.hold(addAdjustment, { at: "answer" });
  await draft(page, "500", reason);
  await addAndLeave(page, held);
  await page.openAdjustment();
  return held;
}

test("the first adjustment reply cannot undo a change already shown in the list", async (t) => {
  const { app, page, gateway } = await start(t);
  await draft(page, "500", "bonus");
  const held = gateway.hold(addAdjustment, { at: "answer" });
  await page.tapAdjustment("添加");
  await held.arrived;
  app.sql("UPDATE adjustment SET amount = 700, version = 2");
  await page.comeBack();
  await page.listed("+¥700");
  await held.release();

  await page.adjustmentSays(`上次填的已经加上了，现在是“${app.today} bonus +¥700”。再点保存会换成你写的`);
  assert.equal(await page.value("adjustment-amount"), "500");
  assert.doesNotMatch(await page.toasts(), /已加上/);
  assert.deepEqual(rows(app), ["bonus 700 v2"]);
});

test("an offline retry respects the newer adjustment already shown in the list", async (t) => {
  const { app, page, gateway } = await start(t);
  const held = await reopenBeforeAnswer(page, gateway);
  await page.adjustmentSays("上次这笔没有收到结果");
  await held.release();
  await page.toastSays("调整已加上：bonus +¥500");
  await gateway.idle();
  app.sql("UPDATE adjustment SET amount = 700, version = 2");
  await page.comeBack();
  await page.listed("+¥700");

  gateway.lose(addAdjustment);
  await gateway.asks(addAdjustment, () => page.tapAdjustment("添加"));
  await page.adjustmentSays(`上次填的已经加上了，现在是“${app.today} bonus +¥700”。再点保存会换成你写的`);
  assert.doesNotMatch(await page.toasts(), /已加上/);
  assert.equal(await page.value("adjustment-amount"), "500");
  assert.deepEqual(rows(app), ["bonus 700 v2"]);
  await page.tapAdjustment("保存");
  await page.closed("adjustment");
  assert.deepEqual(rows(app), ["bonus 500 v3"]);
});

test("an adjustment deleted since its late success is not called added", async (t) => {
  const { app, page, gateway } = await start(t);
  const held = await reopenBeforeAnswer(page, gateway);
  await held.release();
  await gateway.idle();
  app.sql("UPDATE adjustment SET deleted_at = '2026-01-01T00:00:00Z', version = 2");
  await page.tapAdjustment("添加");
  await page.adjustmentSays("这笔调整已经被删除了");
  assert.equal(await page.run(() => document.getElementById("adjustment").open), true);
  assert.doesNotMatch(await page.toasts(), /已加上/);
});

test("the late success of a first attempt says that the last one asked for more", async (t) => {
  const { app, page, gateway } = await start(t);
  const held = await reopenBeforeAnswer(page, gateway);
  await page.setAdjustment({ amount: "700" });
  gateway.lose(addAdjustment);
  gateway.lose(get("/api/adjustments"));
  await page.tapAdjustment("添加");
  await page.adjustmentSays("没有收到结果");
  await page.tapAdjustment("关闭");
  await page.confirmDiscard();
  await gateway.idle();
  await held.release();
  await page.toastSays("调整已经加上了，但和你填的不一样：bonus +¥700");
  assert.deepEqual(rows(app), ["bonus 500 v1"]);
});

test("a ledger replacement during the storage read stops an adjustment from opening for input", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.look();
  await gateway.idle();
  await page.run(async () => {
    const { Additions } = await import("/pending.js");
    const { read } = Additions.prototype;
    Additions.prototype.read = async function (...args) {
      Additions.prototype.read = read;
      const saved = await read.apply(this, args);
      await new Promise((resolve) => { window.finishRead = resolve; });
      return saved;
    };
    window.addEventListener("unhandledrejection", (event) => { window.failure = String(event.reason); });
  });
  await page.tap("#show-adjustment");
  await page.until(() => !!window.finishRead);
  const lists = gateway.hold(get("/api/memories"));
  app.replaceLedger();
  await page.comeBack();
  await lists.arrived;
  try {
    assert.equal(await page.run(async () => (await import("/page.js")).page.ledger), null);
    await page.run(() => window.finishRead());
    const result = await page.until(() => window.failure || document.getElementById("adjustment-status").textContent);
    assert.match(result, /账本恢复或重建过/);
    assert.ok(await page.isDisabled("adjustment-fields"));
    assert.ok(await page.isDisabled("adjustment-submit"));
    await page.tapAdjustment("关闭");
    await page.closed("adjustment");
  } finally {
    await lists.release();
  }
});

test("an adjustment read in a replaced ledger is changed only in that one", async (t) => {
  const { app, page, gateway } = await start(t);
  await add(page, "500", "old");
  await openRow(page, "old");
  const oldEpoch = app.sql("SELECT epoch FROM ledger")[0].epoch;
  app.replaceLedger();
  app.sql("DELETE FROM adjustment");
  const made = await writeAdjustment(app, { amount: 900, reason: "new", madeOn: app.today });
  assert.equal(made.id, 1); // the id and version of the one on show

  // The page learns of the new ledger while the dialog stays open.
  await page.comeBack();
  await page.listed("new");
  await page.tapAdjustment("删除");
  await page.adjustmentSays("账本恢复或重建过");
  assert.equal(gateway.sent(removeAdjustment)[0].headers["x-nest-epoch"], oldEpoch);
  assert.deepEqual(rows(app), ["new 900 v1"]);
});

test("a ledger that has not started lists nothing of the one before and offers no adjustment", async (t) => {
  const { app, page, gateway } = await start(t);
  await add(page, "500", "old");
  await page.listed("old");
  app.replaceLedger();
  app.moveStartTo(shiftMonth(app.thisMonth, 1));
  await page.comeBack();
  await page.shows("remaining", "账本从");
  await gateway.idle();
  assert.deepEqual(await page.list(), []);
  await page.openBudget();
  await page.tapBudget("关闭");
  assert.equal(await page.isVisible("show-adjustment"), false);
  assert.deepEqual([await page.sum(), await page.spending(), await page.text("spent")], [{}, [], ""]);
});
