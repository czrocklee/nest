// Changes of entries that cross each other, the other member, or a closed
// dialog.

import assert from "node:assert/strict";
import { test } from "node:test";

import { get, getMonth, remove, restore, save, send } from "./gateway.mjs";
import { start } from "./harness.mjs";

// Starts saving with the given fields and leaves the dialog before the answer.
async function saveAndLeave(page, gateway, text, fields, options) {
  const held = gateway.hold(save, options);
  await page.openEntry(text);
  await page.fill(fields);
  await page.tapEditor("保存");
  await held.arrived;
  await page.forceClose("editor");
  return held;
}

async function closeAfterLostSave(page, text, amount) {
  await page.openEntry(text);
  await page.fill({ amount });
  await page.tapEditor("保存");
  await page.statusSays("没有收到结果");
  await page.tapEditor("关闭");
  await page.confirmDiscard();
}

async function deleteBeforeAnswer(page, gateway, text) {
  const answer = gateway.hold(remove, { at: "answer" });
  await page.openEntry(text);
  await page.tapEditor("删除");
  await answer.arrived;
  await page.forceClose("editor");
  return answer;
}

// Only the next refresh proves the page has dealt with the late answer.
async function releaseUntilRefresh(gateway, answer) {
  await gateway.idle();
  const refresh = gateway.hold(getMonth("/api/expenses"));
  const { status } = await answer.release();
  await refresh.arrived;
  return { refresh, status };
}

test("the undo of a deletion never reaches another ledger", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("123");
  await page.openEntry("¥123");
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  app.replaceLedger();
  app.sql("UPDATE expense SET request_id = ?, amount = 999", crypto.randomUUID());
  await page.comeBack();
  await gateway.idle();
  await page.tap("#toasts button", "撤销");
  await page.toastSays("恢复或重建");
  assert.equal(await page.isVisible("editor"), false);
  assert.equal(app.entries().length, 0);
});

test("the receipt of an entry from another ledger does not open the editor with this one's names", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("199", "外食");
  const [{ id }] = app.sql("SELECT id FROM category WHERE name = '外食'");
  app.replaceLedger();
  app.sql("UPDATE category SET name = '房租', version = version + 1 WHERE id = ?", id);
  await page.comeBack();
  await page.hasRead(app.sql("SELECT epoch FROM ledger")[0].epoch);
  await gateway.idle();
  await page.tap("#notice-text button", "¥199");
  await page.toastSays("再在列表里核对这笔");
  await page.toastSays(`分类 ${id} ¥199`);
  assert.equal(await page.isVisible("editor"), false);
  await page.openEntry("¥199");
  assert.match(await page.text("editor-summary"), /房租 ¥199/);
});

test("a change refused after a restore is not told under a category of the new ledger", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("199", "外食");
  const held = await saveAndLeave(page, gateway, "¥199", { note: "x" });
  const [{ id }] = app.sql("SELECT id FROM category WHERE name = '外食'");
  app.replaceLedger();
  app.sql("UPDATE category SET name = '房租', version = version + 1 WHERE id = ?", id);
  await page.comeBack();
  await page.hasRead(app.sql("SELECT epoch FROM ledger")[0].epoch);
  assert.equal((await held.release()).status, 409);
  await page.toastSays("这次没有保存");
  await page.toastSays(`分类 ${id} ¥199`);
});

test("a change in doubt leaves a warning, and saving the old content stops it", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("500");
  await page.make("800");
  const late = gateway.hold(save, { isLost: true });
  await closeAfterLostSave(page, "¥500", "600");
  await page.toastSays("没有收到结果");

  await page.openEntry("¥800");
  await page.fill({ note: "y" });
  await page.tapEditor("保存");
  await page.toastSays("已改");
  assert.match(await page.toasts(), /没有收到结果/, "news of another entry does not replace it");

  await page.openEntry("¥500");
  await page.tapEditor("保存");
  await page.closed();
  assert.equal((await late.release()).status, 409);
  assert.equal(app.count(600), 0);
});

test("a late answer leaves the dialog of the next entry alone", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("111");
  await page.make("800");
  const held = await saveAndLeave(page, gateway, "¥111", { amount: "125" });
  app.changeElsewhere(111, "amount = 112");
  await page.openEntry("¥800");
  assert.equal((await held.release()).status, 409);
  await gateway.idle();
  assert.match(await page.text("editor-summary"), /¥800/);
  await page.fill({ note: "y" });
  await page.tapEditor("保存");
  await page.closed();
  const notes = Object.fromEntries(app.entries().map(({ amount, note }) => [amount, note]));
  assert.deepEqual(notes, { 112: "", 800: "y" });
});

test("a conflict that arrives after leaving the dialog is told outside it, about that entry", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("500");
  const held = await saveAndLeave(page, gateway, "¥500", { amount: "501" });
  app.changeElsewhere(500, "amount = 502");
  await held.release();
  await page.toastSays("刚被改过");
  assert.match(await page.toasts(), /¥502/);
});

for (const [id, name] of [
  ["editor-save", "replace"],
  ["editor-remove", "delete"],
]) {
  test(`a second tap does not ${name} what the other member changed`, async (t) => {
    const { app, page, gateway } = await start(t, { isOpen: false });
    app.record(800, { by: "a", category: "其他", merchant: null });
    await page.open();
    await page.openEntry("¥800");
    await page.fill({ note: "z" });
    app.changeElsewhere(800, "amount = 789");
    await page.until((id) => !document.getElementById(id).matches(":disabled"), id);
    await page.clickTwice(id);
    await page.statusSays("刚被改过");
    await page.run(() => window.again());
    await page.run(() => document.getElementById("editor-confirm").click());
    await gateway.idle();
    assert.equal(app.count(789), 1);
    assert.equal(app.entries()[0].note, "");
  });
}

// After a conflict the buttons are dead for a moment, whatever else disables them.
const outwaitGuard = (page) =>
  page.run(async () => {
    const { kConflictMs } = await import("/dom.js");
    await new Promise((resolve) => setTimeout(resolve, kConflictMs));
  });

test("a conflict lets the member keep a new event before its name arrives", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  app.record(800);
  await page.open();
  await page.openEntry("¥800");
  await page.fill({ note: "train" });
  const id = app.addEvent("Winter visit");
  app.changeElsewhere(800, `event_id = '${id}'`);
  const names = gateway.hold(get("/api/memories"));
  await page.tapEditor("保存");
  await page.statusSays("刚被改过");
  await names.arrived;
  try {
    await outwaitGuard(page); // not the held response
    assert.ok(await page.isDisabled("editor-confirm"));
    assert.ok((await page.text("editor-summary")).includes(id));
    assert.ok(await page.isVisible("editor-event-field"));
    assert.equal(await page.value("editor-event"), "");
    await page.fill({ event: id });
    assert.equal(await page.value("editor-event"), id);
  } finally {
    await names.release();
  }
  await page.shows("editor-summary", "Winter visit");
  assert.equal(await page.value("editor-event"), id);
  await page.tapEditor("用我填的覆盖");
  await page.closed();
  const [row] = app.entries();
  assert.deepEqual([row.version, row.event_id, row.note], [3, id, "train"]);
});

test("a copy of the ledger does not name a new event for a draft of the original", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  const [{ epoch }] = app.sql("SELECT epoch FROM ledger");
  app.record(800);
  await page.open();
  await page.openEntry("¥800");
  await page.fill({ note: "train" });
  const id = app.addEvent("Winter visit");
  app.changeElsewhere(800, `event_id = '${id}'`);
  gateway.refuse(get("/api/memories"), 503, "unavailable");
  await page.tapEditor("保存");
  await page.statusSays("刚被改过");
  await gateway.idle();
  gateway.heal();

  app.replaceLedger();
  const [{ epoch: copy }] = app.sql("SELECT epoch FROM ledger");
  await page.comeBack();
  await page.hasRead(copy);
  await gateway.idle();
  await outwaitGuard(page);
  assert.ok((await page.text("editor-summary")).includes(id));
  app.sql("UPDATE ledger SET epoch = ?", epoch);
  await page.run(() => document.getElementById("editor-confirm").click());
  await gateway.idle();
  assert.equal(gateway.sent(save).length, 1);
  assert.deepEqual(app.entries().map(({ version, event_id }) => [version, event_id]), [[2, id]]);

  await page.fill({ event: id });
  await page.tapEditor("用我填的覆盖");
  await page.closed();
  assert.deepEqual(app.entries().map(({ version, event_id, note }) => [version, event_id, note]), [[3, id, "train"]]);
});

test("Enter saves like the button, but never replaces the other change", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("790");
  await page.openEntry("¥790");
  await page.fill({ note: "e" });
  app.changeElsewhere(790, "amount = 791");
  await page.canSave();
  // The field loses the focus while a change is under way.
  const pressEnterInNote = async () => {
    await page.run(() => document.getElementById("editor-note").focus());
    await page.pressEnter();
  };
  await pressEnterInNote();
  await page.statusSays("刚被改过");
  await page.until(() => !document.getElementById("editor-confirm").matches(":disabled"));
  await pressEnterInNote();
  await gateway.idle();
  assert.equal(app.entries()[0].note, "");
  assert.equal(app.count(791), 1);
});

test("a restored ledger does not deny an earlier send whose answer was lost", async (t) => {
  const { page, gateway } = await start(t);
  await page.make("301");
  await page.openEntry("¥301");
  await page.fill({ note: "n" });
  gateway.loseAnswer(save);
  await page.tapEditor("保存");
  await page.statusSays("没有收到结果");
  gateway.refuse(save, 409, "ledger_restored");
  await page.tapEditor("保存");
  await page.statusSays("可能已经生效");
});

test("a later conflict does not deny a lost change", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("750");
  await page.openEntry("¥750");
  await page.fill({ amount: "751" });
  gateway.loseAnswer(save);
  await page.tapEditor("保存");
  await page.statusSays("没有收到结果");
  gateway.heal();
  app.changeElsewhere(751, "note = 'B'");
  await page.tapEditor("保存");
  await page.statusSays("刚被改过");
  assert.doesNotMatch(await page.status(), /没有保存/);
});

test("a deletion that was overtaken by its restoration is not announced", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("70");
  const answer = await deleteBeforeAnswer(page, gateway, "¥70");
  await page.look();
  await page.tap("#show-deleted");
  await page.until(() => document.querySelectorAll("#entries .deleted").length === 1);
  await page.openEntry("¥70");
  await page.tapEditor("恢复");
  await page.toastSays("已恢复");
  await releaseUntilRefresh(gateway, answer);
  assert.doesNotMatch(await page.toasts(), /已删除|撤销/);
  assert.equal(app.count(70), 1);
});

test("news of an entry settled elsewhere leaves the undo", async (t) => {
  const { page, gateway } = await start(t);
  await page.make("61");
  gateway.lose(send);
  await page.record("62");
  await page.waits(1);
  await page.settleElsewhere();
  gateway.heal();
  await page.openEntry("¥61");
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  await page.reconnect();
  await page.waits(0);
  await gateway.idle();
  assert.match(await page.toasts(), /撤销/);
});

test("the undo names the entry whose answer was checked", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("81");
  gateway.rewrite(remove, (entry) => ({ ...entry, expense: { ...entry, id: 9999 } }));
  await page.openEntry("¥81");
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  await page.tap("#toasts button", "撤销");
  await page.toastSays("已恢复");
  assert.equal(app.count(81), 1);
  assert.ok(gateway.sent(restore).every(({ url }) => !url.includes("9999")));
});

test("the late success of a change does not hide that a newer one is in doubt", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("100");
  const answer = await saveAndLeave(page, gateway, "¥100", { amount: "300" }, { at: "answer" });
  await page.toastSays("没有收到结果");
  await page.comeBack();
  const late = gateway.hold(save, { isLost: true });
  await closeAfterLostSave(page, "¥300", "500");
  await releaseUntilRefresh(gateway, answer);
  assert.match(await page.toasts(), /没有收到结果.*稍后才生效.*¥300/);
  await late.release();
  assert.equal(app.count(500), 1);
});

test("the late refusal of a change leaves the undo of a newer deletion", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("100");
  app.changeElsewhere(100, "amount = 300");
  const answer = await saveAndLeave(page, gateway, "¥100", { amount: "200" }, { at: "answer" });
  await page.comeBack();
  await page.openEntry("¥300");
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  const { refresh, status } = await releaseUntilRefresh(gateway, answer);
  assert.equal(status, 409);
  await refresh.release();
  await page.tap("#toasts button", "撤销");
  await page.toastSays("已恢复");
  assert.equal(app.count(300), 1);
});

test("an entry deleted while it is taken off the waiting ones is told as deleted", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.loseAnswer(send);
  await page.setMerchant("Shop");
  await page.record("115");
  await page.waits(1);
  gateway.lose(send);
  await page.comeBack();
  await page.look(); // the preview also has the waiting entry for the same amount
  await page.listed("¥115");
  await gateway.idle();
  gateway.heal();
  // Taking it off completes only when the test says so.
  await page.run(() => {
    const { delete: remove } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.delete = function (...args) {
      IDBObjectStore.prototype.delete = remove;
      const { transaction } = this;
      const { oncomplete } = transaction;
      transaction.oncomplete = (event) => {
        window.finishClear = () => oncomplete(event);
      };
      return remove.apply(this, args);
    };
  });
  await page.openWaiting("¥115");
  await page.choose("现在补发");
  await page.until(() => typeof window.finishClear === "function");
  await page.openEntry("¥115");
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  await page.listHas(0);
  const merchants = gateway.hold(get("/api/merchants"));
  await page.run(() => window.finishClear());
  await merchants.arrived;
  await page.toastSays("后来被删除了");
  await page.pick("其他");
  assert.doesNotMatch(await page.text("recent"), /Shop/);
  await merchants.release();
  assert.equal(app.entries().length, 0);
});

test("a late answer does not deny that the entry was deleted here", async (t) => {
  const { page, gateway } = await start(t);
  gateway.loseAnswer(send);
  await page.record("100");
  await page.waits(1);
  gateway.heal();
  const answer = gateway.hold(send, { at: "answer" });
  await page.load();
  await answer.arrived;
  await page.look();
  await page.openEntry("¥100");
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  await answer.release();
  await page.toastSays("后来被删除了");
  assert.match(await page.toasts(), /撤销/);
});

test("late news of a replaced ledger leaves the undo of the new one", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("100");
  const answer = await deleteBeforeAnswer(page, gateway, "¥100");
  app.replaceLedger();
  app.sql("UPDATE expense SET request_id = ?, amount = 999, version = 1, deleted_at = NULL", crypto.randomUUID());
  await page.comeBack();
  await page.openEntry("¥999");
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  const { refresh } = await releaseUntilRefresh(gateway, answer);
  await refresh.release();
  assert.doesNotMatch(await page.toasts(), /¥100/);
  await page.tap("#toasts button", "撤销");
  await page.toastSays("已恢复");
  assert.equal(app.count(999), 1);
});

for (const [fields, text] of [
  ["amount = 700", "修改过"],
  ["deleted_at = '2027-01-01T00:00:00Z'", "删除了"],
]) {
  test(`an answer newer than the list tells that the entry was ${text === "修改过" ? "changed" : "deleted"}`, async (t) => {
    const { app, page, gateway } = await start(t);
    gateway.loseAnswer(send);
    await page.record("100");
    await page.waits(1);
    gateway.lose(send);
    await page.comeBack();
    await page.look();
    await page.listed("¥100");
    await gateway.idle();
    gateway.heal();
    app.changeElsewhere(100, fields);
    await page.reconnect();
    await page.toastSays(`后来被${text}`);
  });
}

test("a late refusal by a replaced ledger leaves the undo of the new one", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("100");
  const late = await saveAndLeave(page, gateway, "¥100", { amount: "200" });
  app.replaceLedger();
  app.sql("UPDATE expense SET request_id = ?, amount = 999", crypto.randomUUID());
  await page.comeBack();
  await page.openEntry("¥999");
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  assert.equal((await late.release()).status, 409);
  await page.toastSays("恢复或重建过");
  await page.tap("#toasts button", "撤销");
  await page.toastSays("已恢复");
  assert.equal(app.count(999), 1);
});

// The second one repeats the warning of the first word for word.
async function loseTwoChanges(page, gateway) {
  gateway.lose(save);

  for (let i = 0; i < 2; ++i) {
    await closeAfterLostSave(page, "¥100", "300");
    await page.toastSays("稍后才生效");
  }
}

test("a warning is updated in place, so that no button moves", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("100");
  await loseTwoChanges(page, gateway);

  await page.run(() => {
    window.warning = document.querySelector("#toasts .problem");
  });
  app.changeElsewhere(100, "amount = 700");
  await page.tap("#toasts button", "重新读取");
  await page.toastSays("¥700");
  assert.ok(await page.run(() => window.warning.isConnected));
  await page.dismissToast();
  await page.until(() => document.querySelector(".toast") === null);
});

test("one tap dismisses a warning that a second lost change has repeated", async (t) => {
  const { page, gateway } = await start(t);
  await page.make("100");
  await loseTwoChanges(page, gateway);

  await page.dismissToast();
  await page.until(() => document.querySelector(".toast") === null);
});

test("the late answer to an older deletion offers no undo once a newer change was told", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("500");
  await page.make("800");
  const held = await deleteBeforeAnswer(page, gateway, "¥500");
  await page.openEntry("¥800");
  await page.fill({ note: "n" });
  await page.tapEditor("保存");
  await page.toastSays("已改");
  await page.type("1"); // the next entry ends that message
  await page.until(() => !document.getElementById("toasts").textContent.includes("已改"));
  await held.release();
  await page.listHas(1);
  await gateway.idle();
  assert.equal(await page.toasts(), "");
  assert.equal(app.entries().length, 1);
});
