// Two tabs of one browser, which share what is waiting.

import assert from "node:assert/strict";
import { test } from "node:test";

import { get, send } from "./gateway.mjs";
import { start, startWithUnsent } from "./harness.mjs";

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
  await page.until(async () => !(await import("/page.js")).page.isSending);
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

test("an entry from an older tab is displayed in yen and retried byte for byte", async (t) => {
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

test("an older tab that sends a new ledger's entry still checks it for a duplicate", async (t) => {
  const { app, page, gateway } = await start(t);
  app.replaceLedger();
  app.record(480);
  await page.addElsewhere(480);
  const ledger = gateway.hold(get("/api/ledger"));
  await page.reconnect();
  await ledger.arrived;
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
