// Two tabs of one browser, which share what is waiting.

import assert from "node:assert/strict";
import { test } from "node:test";

import { abandon, get, save, send } from "./gateway.mjs";
import { start, startWithLostAnswer, startWithUnsent } from "./harness.mjs";
import { holdNextOpening } from "./page.mjs";

test("another tab sends what this one could not, and both agree", async (t) => {
  const { app, page, gateway } = await start(t);
  const original = gateway.hold(send);
  await page.record("21");
  await original.arrived;
  await page.says("还没同步：今天 其他 ¥21");
  const second = await page.secondTab();
  await second.load();
  await second.says("已补上：今天 其他 ¥21");
  assert.equal((await original.release()).status, 200);
  await page.hasSent();
  assert.equal(app.count(21), 1);
  assert.equal(await page.notice(), "", "told once");
  await page.activate();
  await page.waits(0);
});

test("confirmation of a send settled elsewhere leaves the next entry's notice alone", async (t) => {
  const { page, gateway } = await start(t);
  const original = gateway.hold(send, { at: "answer" });
  await page.record("21");
  await original.arrived;
  await page.settleElsewhere();
  const next = gateway.hold(send);
  await page.record("44");
  await page.says("¥44");
  await original.release();
  await next.arrived;
  assert.match(await page.notice(), /¥44/);
  await next.release();
});

test("an entry from another tab is retried byte for byte", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.lose(send);
  await page.addElsewhere(33);
  const [original] = await page.waiting();
  await gateway.asks(send, () => page.comeBack());
  await page.waits(1);
  await page.tap("#unsent");
  await page.shows("waiting", "¥33");
  gateway.heal();
  await page.reconnect();
  await page.says("已补上");
  assert.equal(gateway.sent(send).at(-1).body, original.body);
  assert.equal(app.count(33), 1);
});

test("another tab's entry for a new ledger is still checked for a duplicate", async (t) => {
  const { app, page, gateway } = await start(t);
  app.replaceLedger();
  app.record(480);
  await page.addElsewhere(480);
  const sending = gateway.hold(send);
  const ledger = gateway.hold(get("/api/ledger")); // the refresh's: the receipt check follows the send
  await page.reconnect();
  await ledger.arrived;
  await sending.release();
  await page.says("已补上");
  await ledger.release();
  await page.listHas(2);
  assert.equal(await page.text("checks"), "1 组待核对 · ¥480");
});

test("an entry that was settled in another tab is neither given up nor given back", async (t) => {
  const { page } = await startWithUnsent(t, "31");
  await page.settleElsewhere();
  await page.openWaiting("¥31");
  await page.choose("改一下");
  await page.says("在别的页面处理了");
  await page.waits(0);
  assert.equal(await page.amount(), "¥0");
});

test("giving up an entry that another tab has recorded says that it is recorded", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.loseAnswer(send);
  await page.record("34");
  await page.waits(1);
  gateway.lose(send);
  await page.settleElsewhere();
  await page.openWaiting("¥34");
  await page.choose("不要了");
  await page.says("已经记上了：今天 其他 ¥34");
  await page.waits(0);
  assert.equal(app.count(34), 1);
});

test("a late success from before a restore does not settle what a person has to look at", async (t) => {
  const { app, page, gateway } = await start(t);
  const original = gateway.hold(send, { at: "answer" });
  await page.record("21");
  await original.arrived;
  app.replaceLedger();
  app.sql("DELETE FROM expense");
  const second = await page.secondTab();
  await second.load();
  await second.says("恢复或重建过");
  assert.equal((await original.release()).status, 201);
  await page.says("恢复或重建过");
  const [{ review }] = await second.waiting();
  assert.equal(review.kind, "restored");
});

for (const [name, witness] of [
  ["two tabs discovering the same restore need only one review", null],
  ["a tab still on the original ledger sees it return before the same replacement", "original"],
  ["a tab on the replacement sees the original ledger return and leave again", "replacement"],
]) {
  test(name, async (t) => {
    const { app, page, gateway } = await startWithUnsent(t, "73");
    const [entry] = await page.waiting();
    const second = await page.secondTab();
    if (witness !== "replacement") await second.open();
    await page.activate();
    await gateway.idle();
    app.replaceLedger();
    await page.comeBack();
    await page.says("恢复或重建过");
    gateway.heal();
    await page.choose("重新记一笔");
    await page.offers("¥73");
    await page.type("0");
    await page.offers("¥730");
    const attempts = gateway.sent(send).length;

    if (witness === null) {
      await second.activate();
      await second.says("恢复或重建过");
    } else {
      if (witness === "replacement") {
        await second.activate();
        await second.open();
      }
      const [{ epoch }] = app.sql("SELECT epoch FROM ledger");
      app.sql("UPDATE ledger SET epoch = ?", entry.epoch);
      app.record(35);
      if (witness === "replacement") await second.comeBack();
      else await second.activate();
      await second.listed("¥35");
      app.sql("UPDATE ledger SET epoch = ?", epoch);
      app.changeElsewhere(35, "amount = 36");
      await second.comeBack();
      await second.listed("¥36");
    }

    await page.activate();
    await gateway.idle();
    if (witness !== null) {
      await page.submit();
      await page.says("恢复或重建过");
      assert.equal(await page.amount(), "¥730");
      await page.choose("重新记一笔");
      await page.offers("¥730");
      assert.equal(gateway.sent(send).length, attempts);
      assert.equal((await page.waiting())[0]?.requestId, entry.requestId);
    }
    await page.submit();
    await page.listed("¥730");
    assert.doesNotMatch(await page.notice(), /在别的页面处理了/);
    assert.equal(gateway.sent(send).length, attempts + 1);
    assert.equal(app.count(730), 1);
    assert.deepEqual(await page.waiting(), []);
  });
}

async function seeAnotherLedger(app, witness) {
  app.replaceLedger();
  app.sql("DELETE FROM expense");
  app.record(36);
  await witness.activate();
  await witness.listed("¥36");
}

test("a tab that missed both ledgers can still invalidate a decision to drop a payment", async (t) => {
  const { app, page: witness, gateway } = await start(t);
  app.replaceLedger();
  const page = await witness.secondTab();
  await page.open();
  gateway.loseAnswer(send);
  await page.record("73");
  await page.waits(1);
  const [entry] = await page.waiting();
  app.replaceLedger();
  await page.comeBack();
  await page.says("恢复或重建过");
  await page.listed("¥73");
  gateway.heal();
  const answer = gateway.hold(abandon, { at: "answer" });
  await page.choose("不要了");
  await answer.arrived;

  await seeAnotherLedger(app, witness);
  assert.equal((await answer.release()).status, 409);
  await page.unlocked();
  await gateway.idle();
  const [waiting] = await witness.waiting();
  assert.equal(waiting?.requestId, entry.requestId);
  assert.equal(waiting.body, entry.body);
  assert.equal(app.count(73), 0);
  assert.doesNotMatch(await page.notice(), /已放弃|在别的页面处理了/);
});

test("a correction that waits for the member check cannot adopt what another tab decided on the original ledger", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "73");
  const [entry] = await page.waiting();
  const second = await page.secondTab();
  await second.open(); // it never sees the replacement, so no marker warns the first tab
  await page.activate();
  await gateway.idle();
  app.replaceLedger();
  const [{ epoch: replacement }] = app.sql("SELECT epoch FROM ledger");
  await page.comeBack();
  await page.says("恢复或重建过");
  await gateway.idle();
  const check = gateway.hold(get("/api/me"), { at: "answer" });
  await page.choose("重新记一笔");
  await check.arrived;

  app.sql("UPDATE ledger SET epoch = ?", entry.epoch);
  await second.activate();
  // Until it has seen the original return, its tap would be about the first tab's finding.
  await second.until(async (epoch) => (await import("/sending.js")).waiting[0]?.review?.epoch === epoch, entry.epoch);
  await gateway.idle();
  await second.openWaiting("¥73");
  await second.says("恢复或重建过");
  await second.choose("重新记一笔");
  await second.offers("¥73");
  assert.equal((await second.waiting())[0].review.kind, "abandoned");
  app.sql("UPDATE ledger SET epoch = ?", replacement);
  gateway.heal();
  const attempts = gateway.sent(send).length;
  await check.release();
  await page.activate();
  await page.unlocked();
  await gateway.idle();
  assert.equal(await page.amount(), "¥0");
  assert.equal((await page.waiting())[0].requestId, entry.requestId);

  await page.says("要记的话请点“改一下”");
  await page.choose("改一下");
  await page.offers("¥73");
  assert.equal(gateway.sent(send).length, attempts, "only Record sends it");
  await page.type("1");
  await page.submit();
  await page.recorded("731");
  await page.waits(0);
  assert.deepEqual(app.entries().map(({ amount }) => amount), [731]);
});

test("a receipt that comes before the categories of its ledger cannot be changed under those of the last one", async (t) => {
  const { app, page, gateway } = await start(t);
  const second = await page.secondTab();
  app.replaceLedger();
  app.sql("UPDATE category SET name = '托儿' WHERE name = '交通'");
  app.sql("UPDATE category SET name = '交通' WHERE name = '学校'");
  await second.open();
  gateway.loseAnswer(send);
  await second.record("62", "外食");
  await second.waits(1);
  gateway.heal();
  gateway.refuse(get("/api/categories"), 503, "unavailable");
  await page.activate();
  await page.comeBack();
  await page.says("已补上：今天 外食 ¥62");
  await page.toastSays("没有更新成功");
  await page.tap("#notice-text button", "¥62");
  await page.toastSays("再在列表里核对这笔");
  assert.equal(await page.isVisible("editor"), false);
  gateway.heal();
  await page.comeBack();
  await page.openEntry("¥62");
  await page.chooseCategory("交通");
  await page.tapEditor("保存");
  await page.toastSays("已改");
  assert.equal(gateway.sent(save).length, 1);
  const [{ name }] = app.sql("SELECT name FROM expense JOIN category ON category.id = category_id");
  assert.equal(name, "交通");
});

async function startWithOriginalBackDuringCorrection(t) {
  const { app, page, gateway, entry } = await startWithLostAnswer(t, "73");
  app.sql("CREATE TEMP TABLE snapshot AS SELECT * FROM expense");
  app.replaceLedger();
  app.sql("DELETE FROM expense");
  await page.comeBack();
  await page.says("恢复或重建过");
  gateway.heal();
  await page.choose("重新记一笔");
  await page.type("5");
  await page.offers("¥735");
  const second = await page.secondTab();
  await second.open();
  await second.says("恢复或重建过");
  const [{ epoch: replacement }] = app.sql("SELECT epoch FROM ledger");
  app.sql("UPDATE ledger SET epoch = ?", entry.epoch);
  app.sql("INSERT INTO expense SELECT * FROM snapshot");
  return { app, page, second, gateway, entry, replacement };
}

test("without localStorage a late stored answer cannot erase an edited amount", async (t) => {
  const { app, page, second, gateway, entry } = await startWithOriginalBackDuringCorrection(t);
  for (const tab of [page, second]) {
    await tab.run(() => {
      Object.defineProperty(window, "localStorage", { get() { throw new DOMException("Disabled", "SecurityError"); } });
    });
  }
  await second.comeBack();
  await second.listed("¥73");
  await page.activate();
  await page.listed("¥73");
  await page.offers("¥735");
  const answer = gateway.hold(abandon, { at: "answer" });
  await page.submit();
  await answer.arrived;
  await seeAnotherLedger(app, second);
  assert.equal(JSON.parse((await answer.release()).body).status, "stored");
  await page.unlocked();
  await gateway.idle();
  assert.equal((await second.waiting())[0]?.requestId, entry.requestId);
  assert.equal(await page.amount(), "¥735");
  assert.doesNotMatch(await page.notice(), /已记|已补上|已经记上/);
});

test("a stored answer alone invalidates re-entry when the same replacement returns", async (t) => {
  const { app, page, second, gateway, entry, replacement } = await startWithOriginalBackDuringCorrection(t);
  const attempts = gateway.sent(send).length;
  const answer = gateway.hold(abandon, { at: "answer" });
  const ledger = gateway.hold(get("/api/ledger"));
  await second.choose("不要了");
  await answer.arrived;
  assert.equal(JSON.parse((await answer.release()).body).status, "stored");
  await ledger.arrived;
  app.sql("UPDATE ledger SET epoch = ?", replacement);
  app.sql("DELETE FROM expense");
  app.record(36);
  await ledger.release();
  await second.listed("¥36");
  await page.activate();
  await page.listed("¥36");
  await page.submit();
  await gateway.idle();
  assert.equal(gateway.sent(send).length, attempts);
  assert.equal((await page.waiting())[0]?.requestId, entry.requestId);
  assert.equal(await page.amount(), "¥735");
  await page.says("恢复或重建过");
});

test("a second restore invalidates a stored answer to an earlier review", async (t) => {
  const { app, page, gateway, entry } = await startWithLostAnswer(t, "735");
  app.replaceLedger();
  await page.comeBack();
  await page.says("恢复或重建过");
  gateway.heal();
  app.sql("UPDATE ledger SET epoch = ?", entry.epoch);
  await page.comeBack();
  await page.listed("¥735");
  await gateway.idle();
  const second = await page.secondTab();
  await second.open();
  await page.activate();
  await gateway.idle();
  const answer = gateway.hold(abandon, { at: "answer" });
  await page.openWaiting("¥735");
  await page.choose("重新记一笔");
  await answer.arrived;
  app.replaceLedger();
  app.sql("DELETE FROM expense");
  await second.activate();
  await second.says("恢复或重建过");
  await gateway.idle();
  const reply = await answer.release();
  assert.equal(JSON.parse(reply.body).status, "stored");
  await page.unlocked();
  await gateway.idle();
  const [waiting] = await second.waiting();
  assert.equal(waiting?.requestId, entry.requestId);
  assert.equal(waiting.review.kind, "restored");
  assert.equal(app.count(735), 0);
  assert.doesNotMatch(await page.notice(), /已补上|已记/);
});

test("a search protects another tab's send even while opening storage to publish the finding", async (t) => {
  const { app, page, gateway } = await start(t);
  const second = await page.secondTab();
  await second.open();
  await second.openSearch();
  const search = gateway.hold(get("/api/search"));
  await second.searchFor("river");
  await search.arrived;
  await page.activate();
  await gateway.idle();
  const answer = gateway.hold(send, { at: "answer" });
  await page.record("736");
  await answer.arrived;
  const [entry] = await page.waiting();
  await second.run(holdNextOpening);
  app.replaceLedger();
  app.sql("DELETE FROM expense");
  await search.release();
  await second.until(() => !!window.finishOpening);
  try {
    assert.equal((await answer.release()).status, 201);
    await page.hasSent();
    const [waiting] = await page.waiting();
    assert.equal(waiting?.requestId, entry.requestId);
    assert.equal(waiting.review.kind, "restored");
    assert.doesNotMatch(await page.notice(), /已记|已补上/);
  } finally {
    await second.run(() => window.finishOpening());
  }
});

test("entries added at the same moment by two tabs are all kept", async (t) => {
  const { page } = await start(t);
  const second = await page.secondTab();
  await second.open();
  const ids = Array.from({ length: 40 }, (_, i) => String(i));
  const add = async (batch) => {
    const { Outbox } = await import("/pending.js");
    const member = "x@example.test";
    const outbox = await Outbox.open(member);
    await Promise.all(batch.map((requestId) => outbox.add({ member, epoch: "e", requestId, body: "{}" })));
  };
  await Promise.all([page.run(add, ids.slice(0, 20)), second.run(add, ids.slice(20))]);
  const kept = await page.waiting("x");
  assert.deepEqual(kept.map(({ requestId }) => requestId).sort(), ids.sort());
});

test("the answer to a send counts although another tab has settled the entry", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.loseAnswer(send);
  await page.record("5", "超市日用");
  await page.waits(1);
  gateway.lose(send);
  await page.comeBack();
  await page.openEntry("¥5");
  await page.fill({ note: "n" });
  await page.tapEditor("保存");
  await page.toastSays("已改");
  await gateway.idle();
  app.changeElsewhere(5, "note = 'm'");
  gateway.heal();
  gateway.lose(get("/api/expenses")); // this would tell as well
  const answer = gateway.hold(send, { at: "answer" });
  await page.reconnect();
  await answer.arrived;
  await page.settleElsewhere();
  await answer.release();
  await page.until(() => !document.getElementById("toasts").textContent.includes("已改"));
});

test("sending an entry by hand that another tab has settled does not call it waiting", async (t) => {
  const { page } = await startWithUnsent(t, "31");
  await page.settleElsewhere();
  await page.openWaiting("¥31");
  await page.choose("现在补发");
  await page.says("在别的页面处理了");
  await page.waits(0);
});

test("an entry corrected in two tabs is recorded twice only when a person insists", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "31");
  await page.openWaiting("¥31");
  await page.choose("改一下");
  await page.offers("¥31");
  const second = await page.secondTab();
  await second.open();
  await second.says("没有记上");
  await second.choose("改一下");
  await second.offers("¥31");
  gateway.heal();
  await second.submit();
  await second.recorded("31");
  await page.activate();
  await page.tap("#submit", null, 230);
  await page.says("在别的页面处理了，这次没有记");
  await page.submit(); // even after the double-tap guard expires
  await page.says("在别的页面处理了，这次没有记");
  await gateway.idle();
  assert.equal(app.count(31), 1);
  await page.choose("另记一笔");
  await page.offers("¥31");
  await page.submit();
  await page.recorded("31");
  assert.equal(app.count(31), 2);
});
