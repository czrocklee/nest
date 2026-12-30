// Waiting entries while the session ends, the member changes, the ledger is
// restored, or their ID turns out to stand for something else.

import assert from "node:assert/strict";
import { test } from "node:test";

import { abandon, get, send } from "./gateway.mjs";
import { start, startWithUnsent } from "./harness.mjs";

const kRequestId = "00000000-0000-4000-8000-0000000000aa";

test("after the session ends entries are still taken, and recorded after signing in", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.signOut();
  await page.record("31");
  await page.says("登录已过期。1 笔先留在这台设备上");
  await page.record("32");
  await page.says("登录已过期。2 笔先留在这台设备上");
  await page.waits(2);
  assert.equal(await page.choices(), "去登录,知道了");
  gateway.heal();
  await page.choose("去登录");
  await page.says("已补上 2 笔");
  assert.deepEqual([app.count(31), app.count(32)], [1, 1]);
});

test("coming back notices an expired session", async (t) => {
  const { page, gateway } = await startWithUnsent(t, "10");
  gateway.signOut();
  await page.comeBack();
  await page.says("登录已过期。1 笔先留在这台设备上");
});

test("settings are not offered until the first read succeeds", async (t) => {
  const { page, gateway } = await start(t, { isOpen: false });
  gateway.lose(get("/api/adjustments"));
  await page.load();
  await page.toastSays("没有更新成功");
  assert.ok(await page.run(() => document.getElementById("show-budget").disabled));
  gateway.heal();
  await page.tap("#toasts button", "重新读取");
  await page.openBudget();
});

test("a quote fetched across a ledger change cannot become a final quote for the wrong currency", async (t) => {
  const { app, page, gateway } = await start(t);
  const held = gateway.hold(get("/api/exchange-rate"));
  await page.tap("#currency");
  await page.type("10");
  await page.pick("外食");
  await held.arrived;
  app.replaceLedger("EUR");
  app.setRate("0.13");
  await held.release();
  await gateway.idle();
  assert.equal(await page.button(), "记 🍜 外食 10元");

  app.replaceLedger("JPY");
  app.setRate("20");
  await page.comeBack();
  await page.offers("10元 ≈ ¥200");
  await page.submit();
  await page.says("10元（¥200）");
  assert.equal(app.count(200), 1);
});

test("a new ledger never inherits a month outside its range", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.look();
  await page.tap("#previous-month");
  await gateway.idle();
  app.replaceLedger();
  app.moveStartTo(app.thisMonth);
  await page.comeBack();
  await page.shows("remaining", "剩余 ¥100,000");
  assert.ok(await page.run(() => document.getElementById("previous-month").disabled));
  assert.equal(await page.notice(), "");
});

test("an entry waits for its own member and is never recorded under another", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "41");
  gateway.heal();
  gateway.member = "b";
  await page.openWaiting("¥41");
  await page.choose("现在补发");
  await page.says("另一位成员");
  await page.choose("重新加载");
  await page.until(() => document.getElementById("notice-text").textContent === "");
  await page.unlocked();
  assert.equal((await page.waiting("a")).length, 1);
  await page.record("42");
  await page.recorded("42");
  assert.equal(await page.text("waiting"), "");
  assert.equal(app.count(41), 0);

  gateway.member = "a";
  await page.load();
  await page.says("已补上");
  assert.equal(app.entries().find((entry) => entry.amount === 41).created_by, "a@example.test");
});

test("a page of one member records nothing once the other is signed in", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.member = "b";
  await page.record("88");
  await page.says("另一位成员");
  assert.equal(app.entries().length, 0);
});

test("coming back after the other member signed in loads a page of their own", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.type("5");
  gateway.member = "b";
  await page.comeBack();
  await page.until(() => document.getElementById("amount").textContent === "¥0");
  await page.unlocked();
  await page.record("89");
  await page.recorded("89");
  assert.equal(app.entries()[0].created_by, "b@example.test");
});

test("only its own member may give up an entry", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "43");
  const refused = gateway.hold(abandon, { at: "answer" });
  gateway.member = "b";
  await page.openWaiting("¥43");
  await page.choose("不要了");
  await refused.arrived;
  // The refresh following the refusal would reload as B and clear the notice.
  gateway.member = "a";
  const { status, body } = await refused.release();
  assert.equal(status, 409);
  assert.equal(JSON.parse(body).error.code, "member_mismatch");
  await page.says("另一位成员");
  assert.equal((await page.waiting("a")).length, 1);

  // Also when the server need not be told.
  gateway.heal();
  app.replaceLedger();
  await page.reconnect();
  await page.says("恢复或重建过");
  await gateway.idle();
  gateway.member = "b";
  await page.choose("不要了");
  await page.until(() => document.getElementById("notice-text").textContent === "");
  await page.unlocked();
  assert.equal((await page.waiting("a")).length, 1);
});

test("after a restore an entry is recorded again only when a person decides so", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "51", "外食");
  gateway.heal();
  app.replaceLedger();
  await page.reconnect();
  await page.says("恢复或重建过");
  assert.equal(await page.choices(), "重新记一笔,不要了,先放着");
  const requestIds = () => gateway.sent(send).map(({ body }) => JSON.parse(body).requestId);
  const [first] = requestIds();

  // Not by the page itself, nor after a reload.
  await page.record("52"); // the new ledger takes others
  await page.recorded("52");
  const count = requestIds().length;
  await page.load();
  await page.says("恢复或重建过");
  await gateway.idle();
  assert.equal(requestIds().length, count);
  await page.choose("重新记一笔");
  await page.offers("记 🍜 外食 ¥51");
  await page.submit();
  await page.recorded("51");
  assert.equal(app.count(51), 1);
  assert.notEqual(requestIds().at(-1), first);
});

test("the form takes nothing until the ledger that replaced the old one is known", async (t) => {
  const { app, page, gateway } = await start(t);
  app.replaceLedger();
  gateway.lose(get("/api/ledger"));
  await page.record("53");
  await page.toastSays("没有更新成功");
  assert.ok(await page.isLocked());
  gateway.heal();
  await page.tap("#toasts button", "重新读取");
  await page.unlocked();
  assert.equal(await page.text("unsent"), "1 笔没记上");
});

test("a finding survives failed calls and an expired session", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "61");
  gateway.heal();
  app.replaceLedger();
  await page.reconnect();
  await page.says("恢复或重建过");
  await gateway.idle();
  gateway.signOut();
  await page.choose("不要了");
  await page.says("登录已过期");
  gateway.heal();
  gateway.lose(get("/api/me"));
  await page.openWaiting("¥61");
  await page.choose("不要了");
  await page.says("暂时无法确认");
  gateway.heal();
  await page.choose("不要了");
  await page.says("已放弃");
  assert.deepEqual(await page.waiting(), []);
  assert.equal(await page.text("unsent"), "");
});

test("an entry the other member abandoned can be recorded under a new ID", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "61");
  gateway.heal();
  const [{ requestId }] = await page.waiting();
  app.sql("INSERT INTO abandoned_request VALUES (?, 'b@example.test', '2027-01-01T00:00:00Z')", requestId);
  await page.reconnect();
  await page.says("另一位成员放弃");
  assert.equal(await page.choices(), "改一下,不要了,先放着");
  await page.choose("改一下");
  await page.offers("¥61");
  await page.submit();
  await page.recorded("61");
  assert.equal(app.count(61), 1);
  assert.notEqual(app.entries()[0].request_id, requestId);
});

test("an ID that stands for another entry shows both, also after a reload", async (t) => {
  const { app, page } = await start(t);
  await page.useRequestId(kRequestId);
  await page.make("199", "外食");
  await page.useRequestId(kRequestId);
  await page.record("62", "超市日用");
  await page.says("请先核对另一笔记录");
  await page.load();
  await page.says("请先核对另一笔记录再决定是否重记：A 今天 外食 ¥199");
  assert.match(await page.notice(), /^没有记上：今天 超市日用 ¥62/);
  await page.choose("不要了");
  await page.says("已放弃");
  assert.deepEqual(await page.waiting(), []);
  assert.deepEqual([app.count(199), app.count(62)], [1, 0]);
});

test("an entry of the old ledger is not recorded in the new one although the page has read that", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "51");
  app.replaceLedger();
  await page.comeBack();
  await gateway.idle();
  gateway.heal();
  await page.reconnect();
  await page.says("恢复或重建过");
  assert.equal(app.count(51), 0);
});

test("a temporarily missing ledger takes new entries again without reloading", async (t) => {
  const { app, page, gateway } = await start(t);
  const [{ epoch }] = app.sql("SELECT epoch FROM ledger");
  gateway.rewrite(get("/api/ledger"), () => ({ status: "uninitialized" }));
  await page.comeBack();
  await page.until(() => isShown(document.getElementById("setup")));
  gateway.heal();
  await page.comeBack();
  await page.unlocked();
  await page.make("71");
  assert.equal(gateway.sent(send)[0].headers["x-nest-epoch"], epoch);
  assert.equal(app.count(71), 1);
  assert.deepEqual(await page.waiting(), []);
});

test("a missing ledger does not turn a lost success into a new request", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.loseAnswer(send);
  await page.record("72");
  await page.waits(1);
  const [original] = await page.waiting();
  assert.equal(app.count(72), 1);
  gateway.lose(send);
  gateway.rewrite(get("/api/ledger"), () => ({ status: "uninitialized" }));
  await page.comeBack();
  await page.until(() => isShown(document.getElementById("setup")));
  assert.deepEqual(await page.waiting(), [original]);
  gateway.heal();
  await page.reconnect();
  await page.waits(0);
  await page.listed("¥72");
  assert.equal(gateway.sent(send).at(-1).body, original.body);
  assert.equal(app.audits("create"), 1);
});

for (const editing of [false, true]) {
  test(`the original ledger returns ${editing ? "during" : "before"} re-entry: check the old ID first`, async (t) => {
    const { app, page, gateway } = await start(t);
    gateway.loseAnswer(send);
    await page.record("73");
    await page.waits(1);
    const [original] = await page.waiting();
    gateway.heal();
    app.replaceLedger();
    await page.comeBack();
    await page.says("恢复或重建过");
    await gateway.idle();
    if (editing) {
      await page.choose("重新记一笔");
      await page.offers("¥73");
    }

    app.sql("UPDATE ledger SET epoch = ?", original.epoch);
    await page.comeBack();
    await page.until(async (epoch) => (await import("/page.js")).page.ledger?.epoch === epoch, original.epoch);
    if (editing) {
      await page.submit();
    } else {
      await page.openWaiting("¥73");
      await page.choose("重新记一笔");
    }
    await page.says("已补上");
    assert.deepEqual(await page.waiting(), []);
    assert.deepEqual(gateway.sent(abandon).map(({ url }) => url), [`/api/expenses/by-request/${original.requestId}/abandon`]);
    assert.equal(app.audits("create"), 1);
    assert.equal(app.audits("abandon"), 0);
    assert.equal(await page.amount(), "¥0");
    await page.make("74");
    assert.equal(app.count(74), 1);
  });
}

test("a late 201 during a batch leaves every old entry for review in the replacement ledger", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "400");
  await page.record("490");
  await page.waits(2);
  const before = await page.waiting();
  gateway.heal();
  const first = gateway.hold(send, { at: "answer" });
  await page.reconnect();
  await first.arrived;
  assert.equal(app.count(400), 1);
  app.replaceLedger();
  app.sql("DELETE FROM expense");
  await page.comeBack();
  await page.says("恢复或重建过");
  assert.equal((await first.release()).status, 201);
  await page.until(async () => !(await import("/page.js")).page.isSending);
  assert.deepEqual(await page.waiting(), before.map((entry) => ({ ...entry, review: { kind: "restored" } })));
  assert.equal(await page.text("unsent"), "2 笔没记上");
  assert.equal(app.entries().length, 0);
  assert.match(await page.notice(), /恢复或重建过/);
});

test("a refused entry can still be settled after the ledger was restored", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.refuse(send, 400, "invalid_input");
  await page.record("61");
  await page.says("没有记上");
  gateway.heal();
  const dropping = gateway.hold(abandon);
  await page.choose("不要了");
  await dropping.arrived;
  app.replaceLedger();
  assert.equal((await dropping.release()).status, 409);
  await page.says("恢复或重建过");
  await page.unlocked();
  await page.choose("不要了");
  await page.says("已放弃");
  assert.deepEqual(await page.waiting(), []);
});
