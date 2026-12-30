// Changing, deleting and restoring a recorded entry.

import assert from "node:assert/strict";
import { test } from "node:test";

import { change, get, remove, restore, save, send } from "./gateway.mjs";
import { start } from "./harness.mjs";

test("saving replaces the content of an entry", async (t) => {
  const { app, page } = await start(t);
  await page.make("123");
  await page.tap("#notice-text button", "¥123");
  await page.until(() => document.getElementById("editor").open);
  assert.equal(await page.text("editor-unit"), "金额（JPY）");
  await page.fill({ amount: "４５６", merchant: " Kiosk ", note: "早饭" });
  await page.tapEditor("保存");
  await page.closed();
  await page.toastSays("已改");
  assert.equal(await page.run(() => document.querySelectorAll("#notice button").length), 0);
  await page.listed("Kiosk 其他 早饭");
  const [{ amount, merchant, note, version }] = app.entries();
  assert.deepEqual([amount, merchant, note, version], [456, "Kiosk", "早饭", 2]);
});

test("deleting another entry keeps the receipt and its undo", async (t) => {
  const { app, page } = await start(t);
  app.record(222);
  await page.make("333");
  await page.openEntry("¥222");
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  await page.tap("#notice-actions button", "撤销");
  await page.listHas(0);
  assert.equal(app.entries().length, 0);
});

test("a double tap on delete deletes once, and does not reach the undo", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("123");
  await page.openEntry("¥123");
  await page.canSave();
  await page.run(() => {
    document.getElementById("editor").addEventListener("close", () => {
      const undo = document.querySelector("#toasts button");
      window.undoHeld = undo?.textContent === "撤销" && undo.closest("[inert]") !== null;
    });
  });
  await page.tap("#editor-remove", null, 200);
  await page.toastSays("已删除");
  assert.ok(await page.run(() => window.undoHeld));
  await gateway.idle();
  assert.equal(app.entries().length, 0);
  assert.deepEqual([app.audits("expense.delete"), app.audits("expense.restore")], [1, 0]);
});

test("saving nothing new writes nothing", async (t) => {
  const { app, page } = await start(t);
  await page.make("456");
  await page.openEntry("¥456");
  await page.tapEditor("保存");
  await page.closed();
  assert.equal(app.audits("expense.update"), 0);
});

test("an invalid amount cannot be saved, and keys do not reach the form behind", async (t) => {
  const { page } = await start(t);
  await page.make("456");
  await page.openEntry("¥456");
  await page.canSave();
  await page.fill({ amount: "0" });
  assert.ok(await page.isDisabled("editor-save"));
  // A text input would consume the key even without the dialog guard.
  await page.run(() => document.getElementById("editor-close").focus());
  await page.pressKeys("7");
  await page.tapEditor("关闭");
  await page.confirmDiscard();
  await page.closed();
  assert.equal(await page.amount(), "¥0");
});

test("a deletion leaves the list and the balance, and can be undone", async (t) => {
  const { app, page } = await start(t);
  await page.make("456");
  const balance = await page.text("remaining");
  await page.tap("#notice-text button", "¥456");
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  assert.equal(await page.run(() => document.querySelectorAll("#notice button").length), 0);
  await page.listHas(0);
  assert.notEqual(await page.text("remaining"), balance);
  assert.equal(app.entries().length, 0);

  await page.comeBack();
  await app.gateway.idle();
  await page.tap("#toasts button", "撤销");
  await page.toastSays("已恢复");
  await page.listHas(1);
  assert.equal(await page.text("remaining"), balance);

  await page.openEntry("¥456");
  await page.fill({ amount: "12" });
  await page.tapEditor("保存");
  await page.listed("¥12");
  assert.equal(app.entries()[0].version, 4);
});

test("a deleted entry can be shown and restored from the list", async (t) => {
  const { app, page } = await start(t);
  await page.recordAndWait("456", "¥456");
  await page.openEntry("¥456");
  await page.tapEditor("删除");
  await page.listHas(0);
  await page.look();
  await page.tap("#show-deleted");
  await page.until(() => document.querySelectorAll("#entries .deleted").length === 1);
  assert.match(await page.run(() => document.querySelector("#entries .deleted").ariaLabel), /已删除.*¥456/);
  await page.openEntry("¥456");
  await page.tapEditor("恢复");
  await page.closed();
  await page.until(() => document.querySelectorAll("#entries .item:not(.deleted)").length === 1);
  assert.equal(app.count(456), 1);
});

test("a conflict shows the other change, which only a separate button replaces", async (t) => {
  const { app, page } = await start(t);
  await page.make("123");
  await page.openEntry("¥123");
  await page.fill({ amount: "200" });
  app.changeElsewhere(123, `amount = 300, spent_on = '${app.startMonth}-05'`);
  await page.tapEditor("保存");
  await page.statusSays("刚被改过");
  assert.equal(await page.run(() => document.querySelectorAll("#notice button").length), 0);
  assert.match(await page.text("editor-summary"), new RegExp(`${app.startMonth}-05.*¥300`), "with its full date");
  assert.equal(app.count(300), 1);
  await page.tapEditor("用我填的覆盖");
  await page.closed();
  assert.equal(app.count(200), 1);
});

test("a conflict shows a newly added category without replacing the draft", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("123", "超市日用");
  await page.openEntry("¥123");
  const [{ id: chosen }] = app.sql("SELECT id FROM category WHERE name = '外食'");
  await page.fill({ category: String(chosen), note: "my note" });
  const [{ id }] = app.sql("INSERT INTO category (name, icon, sort_order) VALUES ('宠物', '🐈', 17) RETURNING id");
  app.changeElsewhere(123, `category_id = ${id}, spent_on = '${app.startMonth}-05'`);

  const categories = gateway.hold(get("/api/categories"));
  await page.tapEditor("保存");
  await page.statusSays("刚被改过");
  await page.shows("editor-summary", `分类 ${id}`);
  await categories.arrived;
  await categories.release();
  await page.shows("editor-summary", "宠物");
  assert.equal(await page.value("editor-note"), "my note");
  assert.equal(await page.value("editor-category"), String(chosen));
  assert.equal(app.entries()[0].category_id, id);
});

test("an open dialog follows the other member's new category names", async (t) => {
  const { app, page } = await start(t);
  await page.make("123", "外食");
  await page.openEntry("¥123");
  await page.fill({ note: "my note" });
  app.sql("UPDATE category SET name = '托儿' WHERE name = '交通'");
  app.sql("UPDATE category SET name = '交通' WHERE name = '学校'");
  await page.comeBack();
  await page.until(() => [...document.getElementById("editor-category").options].some(({ text }) => text.endsWith(" 托儿")));
  assert.equal(await page.value("editor-note"), "my note");
  assert.equal(await page.value("editor-category"), String(app.entries()[0].category_id));
  await page.chooseCategory("交通");
  await page.tapEditor("保存");
  await page.closed();
  const [saved] = app.sql("SELECT name, expense.note FROM expense JOIN category ON category.id = category_id");
  assert.deepEqual({ ...saved }, { name: "交通", note: "my note" });
});

test("an entry deleted meanwhile offers only restoring, and keeps the edit for after it", async (t) => {
  const { app, page } = await start(t);
  await page.make("200");
  await page.openEntry("¥200");
  await page.fill({ amount: "201" });
  app.changeElsewhere(200, "deleted_at = '2027-01-01T00:00:00Z'");
  await page.tapEditor("保存");
  await page.statusSays("刚被删除");
  assert.ok(await page.run(() => document.getElementById("editor-save").hidden));
  assert.ok(await page.isDisabled("editor-amount"));
  await page.tapEditor("恢复");
  await page.statusSays("已恢复。你填的还没有保存");
  assert.equal(app.count(200), 1);
  await page.tapEditor("保存");
  await page.closed();
  assert.equal(app.count(201), 1);
});

const contents = (app) => app.entries().map(({ version, amount, note }) => [version, amount, note]);

test("a restore does not let an old draft replace what someone changed meanwhile", async (t) => {
  // Refused because the other member restored and changed it first, or answered
  // only after they changed it.
  for (const isRefused of [true, false]) {
    const { app, page, gateway } = await start(t);
    await page.make("150");
    await page.look();
    await page.tap("#show-deleted");
    await gateway.idle();
    await page.openEntry("¥150");
    await page.fill({ note: "my note" });
    app.changeElsewhere(150, "deleted_at = '2027-01-01T00:00:00Z'");
    await page.tapEditor("保存");
    await page.statusSays("刚被删除");
    const saves = gateway.sent(save).length;

    if (isRefused) {
      app.changeElsewhere(150, "deleted_at = NULL");
      app.changeElsewhere(150, "amount = 990");
      await page.tapEditor("恢复");
      await page.statusSays("已经恢复");
      await page.tapEditor("保存");
      await page.statusSays("这笔在你修改期间被改过，现在是");
    } else {
      const held = gateway.hold(restore, { at: "answer" });
      await page.tapEditor("恢复");
      await held.arrived;
      app.changeElsewhere(150, "amount = 990");
      await page.comeBack();
      await gateway.idle();
      await held.release();
      await page.statusSays("已恢复。这笔在你修改期间被改过");
    }

    await page.statusSays("¥990");
    assert.ok(await page.isDisabled("editor-save"));
    assert.equal(await page.run(() => document.getElementById("editor-confirm").hidden), false);
    assert.equal(gateway.sent(save).length, saves);
    assert.deepEqual(contents(app).at(-1).slice(1), [990, ""]);

    // Only the separate button replaces it.
    await page.tapEditor("用我填的覆盖");
    await page.closed();
    assert.deepEqual(contents(app).at(-1).slice(1), [150, "my note"]);
  }
});

test("an open dialog writes nothing once the page must be loaded again", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("150");
  await page.type("151");
  await page.pick("其他");
  await gateway.idle();
  // The browser never says whether it has kept the next entry.
  await page.run(() => {
    const { put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.put = function (...args) {
      this.transaction.oncomplete = null;
      return put.apply(this, args);
    };
  });
  await page.submit();
  await page.openEntry("¥150");
  await page.fill({ note: "my note" });
  await page.says("没能及时读写");
  await page.statusSays("请先记下未保存的内容，再重新加载核对");
  assert.ok(await page.isDisabled("editor-save"));
  assert.ok(await page.isDisabled("editor-remove"));
  assert.equal(await page.value("editor-note"), "my note");
  assert.equal(gateway.sent(change).length, 0);
  assert.deepEqual(contents(app), [[1, 150, ""]]);
});

test("an entry of another ledger cannot be changed until it is read again", async (t) => {
  const { app, page } = await start(t);
  await page.make("200");
  await page.openEntry("¥200");
  app.replaceLedger();
  await page.fill({ amount: "202" });
  await page.tapEditor("保存");
  await page.statusSays("恢复或重建");
  assert.ok(await page.isDisabled("editor-save"));
  await page.tapEditor("关闭");
  await page.confirmDiscard();
  await page.closed();
  await app.gateway.idle();
  await page.openEntry("¥200");
  await page.fill({ amount: "202" });
  await page.tapEditor("保存");
  await page.closed();
  assert.equal(app.count(202), 1);
});

test("a change whose answer was lost is not applied twice", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("123");

  gateway.loseAnswer(save);
  await page.openEntry("¥123");
  await page.fill({ amount: "124" });
  await page.tapEditor("保存");
  await page.statusSays("没有收到结果");
  gateway.heal();
  await page.tapEditor("保存");
  await page.toastSays("已改");
  await page.listed("¥124");
  assert.equal(app.audits("expense.update"), 1);

  gateway.loseAnswer(remove);
  await page.openEntry("¥124");
  await page.tapEditor("删除");
  await page.statusSays("没有收到结果");
  gateway.heal();
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  assert.equal(app.audits("expense.delete"), 1);

  gateway.loseAnswer(restore);
  await page.tap("#toasts button", "撤销");
  await page.statusSays("没有收到结果");
  gateway.heal();
  await page.run(() => document.getElementById("editor-restore").click()); // at once
  await page.toastSays("已恢复");
  assert.equal(app.audits("expense.restore"), 1);
});

test("a refused change writes nothing and says why", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("124");
  await page.openEntry("¥124");
  await page.fill({ amount: "125" });
  gateway.refuse(change, 503, "unavailable");
  await page.tapEditor("保存");
  await page.statusSays("暂时不可用");
  gateway.signOut();
  await page.tapEditor("保存");
  await page.statusSays("登录已过期，这次没有保存。请先记下未保存的内容，再关闭");
  await page.tapEditor("关闭");
  await page.confirmDiscard();
  await page.closed();
  assert.equal(app.count(124), 1);
});

test("an entry can be changed while another one is waiting", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("123");
  gateway.lose(send);
  await page.record("77");
  await page.waits(1);
  await page.openEntry("¥123");
  await page.fill({ amount: "321" });
  await page.tapEditor("保存");
  await page.closed();
  await gateway.idle();
  assert.equal(app.count(321), 1);
  await page.waits(1);
  gateway.heal();
  await page.reconnect();
  await page.says("已补上");
});

test("the other member may change an entry, on a page of their own", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("321");
  await page.openEntry("¥321");
  gateway.member = "b";
  await page.fill({ amount: "322" });
  await page.tapEditor("保存");
  await page.statusSays("另一位成员");
  assert.equal(app.count(321), 1);
  await page.run(() => {
    window.isOldPage = true;
  });
  await page.tapEditor("关闭");
  await page.confirmDiscard();
  await page.until(() => window.isOldPage === undefined);
  await page.unlocked();
  await page.openEntry("¥321");
  await page.fill({ amount: "322" });
  await page.tapEditor("保存");
  await page.closed();
  assert.equal(app.count(322), 1);
  assert.equal(app.entries()[0].created_by, "a@example.test", "the recorder stays");
});

test("a new date moves an entry to its month", async (t) => {
  const { app, page } = await start(t);
  await page.make("322");
  await page.openEntry("¥322");
  await page.fill({ date: `${app.startMonth}-05` });
  await page.tapEditor("保存");
  await page.closed();
  await page.listHas(0);
  assert.equal(app.entries()[0].spent_on, `${app.startMonth}-05`);
});

test("a failed refresh keeps the undo, and the switch shows what it is set to", async (t) => {
  const { page, gateway } = await start(t);
  await page.make("55");
  await page.openEntry("¥55");
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  await gateway.idle();
  await page.look();
  gateway.signOut();
  await page.tap("#show-deleted");
  await page.says("登录已过期");
  assert.equal(await page.run(() => document.getElementById("show-deleted").getAttribute("aria-pressed")), "true");
  assert.match(await page.toasts(), /撤销/);
});

test("pasted tabs separate words in the edited merchant and entry note", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  app.record(320);
  await page.open();
  await page.openEntry("¥320");
  await page.fill({ merchant: " Red\tApple ", note: "two\tbags" });
  await gateway.asks(save, () => page.tapEditor("保存"));
  await gateway.idle();
  const [row] = app.entries();
  assert.deepEqual([row.version, row.merchant, row.note], [2, "Red Apple", "two bags"]);
  await page.closed();
});

test("on a tiny screen the dialog scrolls to its buttons", async (t) => {
  const { app, page } = await start(t);
  await page.make("123");
  app.sql("UPDATE expense SET merchant = ?, note = ?", "店".repeat(64), "长".repeat(200));
  await page.resize(320, 480);
  await page.open();
  await page.openEntry("¥123");
  await page.fill({ note: "n" });
  app.changeElsewhere(123, "amount = 124");
  await page.tapEditor("保存");
  await page.statusSays("刚被改过");
  assert.ok(
    await page.run(() => {
      const editor = document.getElementById("editor");
      return (
        editor.scrollWidth <= editor.clientWidth && ["auto", "scroll"].includes(getComputedStyle(editor).overflowY)
      );
    }),
  );
  await page.tapEditor("关闭");
  await page.confirmDiscard();
  await page.closed();
});

test("a refund stays one when something else about it changes", async (t) => {
  const { app, page } = await start(t);
  await page.make("300");
  await page.refund("¥300");
  await page.submit();
  await page.openEntry("−¥300");
  await page.fill({ note: "n" });
  await page.tapEditor("保存");
  await page.closed();
  const [{ amount, note }] = app.entries();
  assert.deepEqual([amount, note], [-300, "n"]);
});

test("the category can be changed to any other", async (t) => {
  const { app, page } = await start(t);
  const idOf = (name) => app.sql("SELECT id FROM category WHERE name = ?", name)[0].id;
  await page.make("90");
  await page.openEntry("¥90");
  const { length } = app.sql("SELECT id FROM category");
  assert.equal(await page.run(() => document.getElementById("editor-category").options.length), length);
  await page.fill({ category: String(idOf("外食")) });
  await page.tapEditor("保存");
  await page.closed();
  assert.equal(app.entries()[0].category_id, idOf("外食"));
});

test("Escape does not close the dialog during a change", async (t) => {
  const { page, gateway } = await start(t);
  await page.make("90");
  await page.openEntry("¥90");
  await page.fill({ amount: "91" });
  const held = gateway.hold(save);
  await page.tapEditor("保存");
  await held.arrived;
  await page.pressEscape();
  await gateway.idle();
  assert.ok(await page.run(() => document.getElementById("editor").open));
  await held.release();
  await page.closed();
});

test("the dialogs fill in an amount grouped, and take it back like that", async (t) => {
  const { app, page } = await start(t);
  app.record(12345);
  app.adjust(-50_000, "fine");
  await page.comeBack();
  await page.openEntry("¥12,345");
  assert.equal(await page.value("editor-amount"), "12,345");
  await page.tap("#editor-amount");
  await page.run(() => document.getElementById("editor-amount").select());
  await page.pressKeys("1234567");
  assert.equal(await page.value("editor-amount"), "1,234,567");
  await page.tap("#editor-save");
  await page.closed();
  assert.equal(app.count(1234567), 1);

  await page.look();
  await page.tap("#entries .item", "−¥50,000");
  assert.equal(await page.value("adjustment-amount"), "50,000");
  await page.tapAdjustment("关闭");
  await page.openBudget();
  await page.tap("#budget-changes button", "¥100,000");
  assert.equal(await page.value("budget-amount"), "100,000");
});
