// The session ends, the member changes or the ledger is restored under the page,
// above all while entries wait, whose ID can also turn out to stand for another.

import assert from "node:assert/strict";
import { test } from "node:test";

import { abandon, get, send } from "./gateway.mjs";
import { start, startWithLostAnswer, startWithUnsent } from "./harness.mjs";

const kRequestId = "00000000-0000-4000-8000-0000000000aa";
const restored = (app, entry) => ({ ...entry, review: { kind: "restored", epoch: app.sql("SELECT epoch FROM ledger")[0].epoch } });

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
  for (const matches of [get("/api/me"), send]) {
    const requests = gateway.sent(matches);
    assert.ok(requests.length > 0);
    for (const request of requests) assert.equal(request.headers["x-requested-with"], "XMLHttpRequest");
  }
});

test("a prompt refusal leaves a real waiting entry that needs persistent storage", async (t) => {
  const { page, gateway } = await start(t);
  await page.run(() => {
    window.persistenceRequests = 0;
    navigator.storage.persist = async () => ++window.persistenceRequests;
  });
  await page.make("412");
  assert.equal(await page.run(() => window.persistenceRequests), 0);
  gateway.refuse(send, 400, "invalid_input");
  await page.record("413");
  await page.says("没有记上");
  await gateway.idle();
  assert.equal(await page.run(() => window.persistenceRequests), 1);
});

test("a first read that explicitly refuses a member is not a network failure", async (t) => {
  const { page, gateway } = await start(t, { isOpen: false });
  gateway.refuse(get("/api/me"), 403, "forbidden");
  await page.load();
  await page.toastSays("你不是这个账本的成员");
  assert.ok(await page.isLocked());
  gateway.heal();
  await page.tap("#toasts button", "重新读取");
  await page.unlocked();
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

test("a conflict from before a restore does not take the other entry's category from the new ledger", async (t) => {
  const { app, page } = await start(t);
  await page.useRequestId(kRequestId);
  await page.make("199", "外食");
  await page.useRequestId(kRequestId);
  await page.record("62", "超市日用");
  await page.says("请先核对另一笔记录再决定是否重记：A 今天 外食 ¥199");
  const [{ id }] = app.sql("SELECT id FROM category WHERE name = '外食'");
  app.replaceLedger();
  app.sql("UPDATE category SET name = '房租', version = version + 1 WHERE id = ?", id);
  const [{ epoch }] = app.sql("SELECT epoch FROM ledger");
  await page.comeBack();
  await page.hasRead(epoch);
  await page.openWaiting("¥62");
  await page.says(`A 今天 分类 ${id} ¥199`);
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
  const { app, page, gateway, entry: original } = await startWithLostAnswer(t, "72");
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
  assert.equal(app.audits("expense.create"), 1);
});

for (const editing of [false, true]) {
  test(`the original ledger returns ${editing ? "during" : "before"} re-entry: check the old ID first`, async (t) => {
    const { app, page, gateway, entry: original } = await startWithLostAnswer(t, "73");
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
    await page.hasRead(original.epoch);
    if (editing) {
      await page.submit();
    } else {
      await page.openWaiting("¥73");
      await page.choose("重新记一笔");
    }
    await page.says("已补上");
    assert.deepEqual(await page.waiting(), []);
    assert.deepEqual(gateway.sent(abandon).map(({ url }) => url), [`/api/expenses/by-request/${original.requestId}/abandon`]);
    assert.equal(app.audits("expense.create"), 1);
    assert.equal(app.audits("expense.abandon"), 0);
    assert.equal(await page.amount(), "¥0");
    await page.make("74");
    assert.equal(app.count(74), 1);
  });
}

for (const source of ["search", "list"]) {
  test(`a ${source} that sees a replacement protects the queue before the ledger reload`, async (t) => {
    const { app, page, gateway } = await start(t);
    const answer = gateway.hold(send, { at: "answer" });
    await page.record("748");
    await answer.arrived;
    const [entry] = await page.waiting();
    assert.equal(app.count(748), 1);
    if (source === "search") await page.openSearch();
    await gateway.idle();

    // The list refresh first learns the *old* epoch and only then asks for the lists.
    const ledger = source === "list" && gateway.hold(get("/api/ledger"), { at: "answer" });
    if (ledger) {
      await page.comeBack();
      await ledger.arrived;
    }
    app.replaceLedger();
    app.sql("DELETE FROM expense");
    const reload = gateway.hold(get("/api/ledger"));
    if (ledger) await ledger.release();
    else await page.searchFor("river");
    await reload.arrived;
    try {
      assert.equal((await answer.release()).status, 201);
      await page.hasSent();
      assert.deepEqual(await page.waiting(), [restored(app, entry)]);
      assert.doesNotMatch(await page.notice(), /已记|已补上/);
    } finally {
      await reload.release();
    }
    await page.says("恢复或重建过");
    assert.equal(app.count(748), 0);
  });
}

test("a replacement reported in the editor protects a pending entry before the dialog closes", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("11");
  await gateway.idle();
  const answer = gateway.hold(send, { at: "answer" });
  await page.record("745");
  await answer.arrived;
  const [original] = await page.waiting();
  assert.equal(app.count(745), 1);
  await page.openEntry("¥11");
  app.replaceLedger();
  app.sql("DELETE FROM expense WHERE amount = 745");
  await page.fill({ note: "late" });
  await page.tapEditor("保存");
  await page.statusSays("恢复或重建");
  assert.equal((await answer.release()).status, 201);
  await page.hasSent();
  await gateway.idle();
  assert.equal(app.count(745), 0);
  assert.deepEqual(await page.waiting(), [restored(app, original)]);
  assert.doesNotMatch(await page.notice(), /已记|已补上/);
  assert.equal(await page.run(() => document.getElementById("editor").open), true);
});

test("a failed summary cannot hide a subsequent list's evidence of a restore", async (t) => {
  const { app, page, gateway } = await start(t);
  const answer = gateway.hold(send, { at: "answer" });
  await page.record("749");
  await answer.arrived;
  const [entry] = await page.waiting();
  const list = gateway.hold(get("/api/merchants"));
  gateway.refuse(get("/api/summary"), 503, "unavailable");
  await page.comeBack();
  await list.arrived;
  await page.toastSays("没有更新成功");
  await gateway.idle();
  gateway.heal();
  app.replaceLedger();
  app.sql("DELETE FROM expense");
  await list.release();
  await gateway.idle();
  await answer.release();
  await page.hasSent();
  assert.deepEqual(await page.waiting(), [restored(app, entry)]);
  await page.says("恢复或重建过");
  assert.equal(app.count(749), 0);
});

test("a decision waiting for the member check cannot adopt a later replacement", async (t) => {
  const { app, page, gateway, entry } = await startWithLostAnswer(t, "786");
  app.replaceLedger();
  await page.comeBack();
  await page.says("恢复或重建过");
  await gateway.idle();
  gateway.heal();
  const check = gateway.hold(get("/api/me"), { at: "answer" });
  await page.choose("重新记一笔");
  await check.arrived;
  app.replaceLedger();
  const [{ epoch }] = app.sql("SELECT epoch FROM ledger");
  await page.comeBack();
  await page.hasRead(epoch);
  await check.release();
  await page.unlocked();
  assert.equal(await page.amount(), "¥0");
  await page.says("恢复或重建过");
  assert.equal((await page.waiting())[0].requestId, entry.requestId);
  assert.equal(app.count(786), 1);
});

test("a decision to re-enter a payment does not carry over to a third ledger", async (t) => {
  const { app, page, gateway, entry } = await startWithLostAnswer(t, "735");
  app.sql("CREATE TEMP TABLE snapshot AS SELECT * FROM expense");
  app.replaceLedger();
  app.sql("DELETE FROM expense");
  await page.comeBack();
  await page.says("恢复或重建过");
  await gateway.idle();
  gateway.heal();
  await page.choose("重新记一笔");
  await page.offers("¥735");
  const attempts = gateway.sent(send).length;

  app.replaceLedger();
  app.sql("INSERT INTO expense SELECT * FROM snapshot");
  await page.comeBack();
  await page.listed("¥735");
  await gateway.idle();
  await page.submit();
  await gateway.idle();
  assert.equal(app.count(735), 1);
  assert.equal(gateway.sent(send).length, attempts);
  assert.equal((await page.waiting())[0].requestId, entry.requestId);
  await page.says("恢复或重建过");
  assert.equal(await page.amount(), "¥735");
  await page.choose("重新记一笔");
  await page.offers("¥735");
  assert.equal(gateway.sent(send).length, attempts, "checking the new ledger does not submit the draft");
  await page.type("0");
  await page.submit();
  await page.listed("¥7,350");
  await page.waits(0);
  assert.equal(app.count(735), 1);
  assert.equal(app.count(7350), 1);
});

for (const editing of [false, true]) {
  test(`a second restore unseen by the page cannot ${editing ? "replace" : "drop"} the original request`, async (t) => {
    const { app, page, gateway, entry: original } = await startWithLostAnswer(t, "73");
    assert.equal(app.count(73), 1);
    app.sql("CREATE TEMP TABLE snapshot AS SELECT * FROM expense");
    app.replaceLedger();
    if (editing) app.sql("DELETE FROM expense");
    await page.comeBack();
    await page.says("恢复或重建过");
    if (!editing) await page.listed("¥73");
    await gateway.idle();
    gateway.heal();
    if (editing) {
      await page.choose("重新记一笔");
      await page.type("5");
      await page.offers("¥735");
    }

    const attempts = gateway.sent(send).length;
    app.replaceLedger();
    app.sql(editing ? "INSERT INTO expense SELECT * FROM snapshot" : "DELETE FROM expense");
    await gateway.asks(abandon, () => editing ? page.submit() : page.choose("不要了"));
    await gateway.idle();
    const [{ epoch }] = app.sql("SELECT epoch FROM ledger");
    await page.hasRead(epoch);
    const entries = await page.waiting();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].requestId, original.requestId);
    assert.equal(entries[0].body, original.body);
    assert.equal(entries[0].review.epoch, epoch);
    assert.equal(gateway.sent(send).length, attempts);
    assert.equal(app.count(73), editing ? 1 : 0);
    await page.says("恢复或重建过");
    if (editing) assert.equal(await page.amount(), "¥735");
  });
}

async function backAfterDecision(t, inFlight = false) {
  const { app, page, gateway } = await start(t);
  const late = inFlight ? gateway.hold(send, { isLost: true }) : gateway.loseAnswer(send);
  await page.record("73");
  await page.waits(1);
  if (late) {
    await late.arrived;
    gateway.lose(send);
  }
  const [original] = await page.waiting();
  app.sql("CREATE TEMP TABLE snapshot AS SELECT * FROM expense");
  app.replaceLedger();
  app.sql("DELETE FROM expense");
  await page.comeBack();
  await page.says("恢复或重建过");
  await gateway.idle();
  gateway.heal();
  await page.choose("重新记一笔");
  await page.type("5");
  await page.offers("¥735");
  const decision = gateway.hold(abandon, { at: "answer" });
  await page.submit();
  await decision.arrived;
  app.sql("UPDATE ledger SET epoch = ?", original.epoch);
  app.sql("INSERT INTO expense SELECT * FROM snapshot");
  assert.equal((await decision.release()).status, 409);
  await page.says("恢复或重建过");
  await page.load();
  await page.says("恢复或重建过");
  const [correction] = await page.waiting();
  assert.equal(JSON.parse(correction.body).amount, 735);
  assert.equal(correction.previous[0].requestId, original.requestId);
  assert.equal(correction.previous[0].body, original.body);
  return { app, page, gateway, correction, original, late };
}

test("a restore after the abandon decision keeps both requests until the correction is settled", async (t) => {
  const { app, page, gateway, correction, original } = await backAfterDecision(t);
  const attempts = gateway.sent(send).length;
  await page.choose("重新记一笔");
  await page.offers("¥735");
  await page.submit();
  await gateway.idle();
  assert.equal(gateway.sent(send).length, attempts);
  assert.equal(app.count(73), 1);
  assert.equal(app.count(735), 0);
  await page.says("已经记上了");
  const check = gateway.sent(abandon).at(-1);
  assert.equal(check.url, `/api/expenses/by-request/${original.requestId}/abandon`);
  assert.equal(check.headers["x-nest-epoch"], original.epoch);
  assert.deepEqual(await page.waiting(), [correction]);
  assert.equal(await page.amount(), "¥735");
});

for (const dropping of [false, true]) {
  test(`a stored original that crosses a restore cannot ${dropping ? "drop" : "settle"} its correction`, async (t) => {
    const { app, page, gateway, correction, original } = await backAfterDecision(t);
    const attempts = gateway.sent(send).length;
    const answer = gateway.hold((request) => abandon(request) && request.url.includes(original.requestId), { at: "answer" });
    if (dropping) {
      await page.choose("不要了");
    } else {
      await page.choose("重新记一笔");
      await page.offers("¥735");
      await page.submit();
    }
    await answer.arrived;
    app.replaceLedger();
    app.sql("DELETE FROM expense");
    assert.equal(JSON.parse((await answer.release()).body).status, "stored");
    await page.says("恢复或重建过");
    await page.unlocked();
    await gateway.idle();
    const [held] = await page.waiting();
    assert.equal(held?.requestId, correction.requestId);
    assert.deepEqual(held.previous, correction.previous);
    assert.equal(held.review.epoch, app.sql("SELECT epoch FROM ledger")[0].epoch);
    assert.doesNotMatch(await page.notice(), /已放弃|已经记上/);
    if (!dropping) assert.equal(await page.amount(), "¥735");
    assert.equal(gateway.sent(send).length, attempts);
  });
}

const kIdHolders = [
  ["another entry", (app) => app.sql("UPDATE expense SET amount = 99"), "请先核对另一笔记录"],
  ["a cancelled request", (app, { requestId }) => {
    app.sql("DELETE FROM expense");
    app.sql("INSERT INTO abandoned_request VALUES (?, 'b@example.test', '2027-01-01T00:00:00Z')", requestId);
  }, "另一位成员放弃"],
];

for (const [holder, act, finding] of kIdHolders) {
  test(`a correction is kept and says so when its original's ID stands for ${holder}`, async (t) => {
    const { app, page, gateway, correction, original } = await backAfterDecision(t);
    act(app, original);
    const attempts = gateway.sent(send).length;
    await page.choose("重新记一笔");
    await page.offers("¥735");
    await page.submit();
    await page.says(finding);
    await page.says("¥73");
    assert.equal(await page.amount(), "¥735");
    assert.deepEqual(await page.waiting(), [correction]);
    assert.equal(gateway.sent(send).length, attempts);
  });

  test(`a correction whose original's ID stands for ${holder} is dropped only after saying so`, async (t) => {
    const { app, page, gateway, correction, original } = await backAfterDecision(t);
    act(app, original);
    const attempts = gateway.sent(send).length;
    await page.choose("不要了");
    await page.says(finding);
    assert.deepEqual(await page.waiting(), [correction]);
    await page.unlocked();
    await page.choose("不要了");
    await page.says("已放弃");
    assert.deepEqual(await page.waiting(), []);
    assert.equal(gateway.sent(send).length, attempts);
  });
}

for (const [holder, act, finding] of kIdHolders) {
  test(`a second drop that crosses a restore keeps the correction (${holder})`, async (t) => {
    const { app, page, gateway, correction, original } = await backAfterDecision(t);
    act(app, original);
    await page.choose("不要了");
    await page.says(finding);
    await page.unlocked();
    const answer = gateway.hold((request) => abandon(request) && request.url.includes(original.requestId), { at: "answer" });
    await page.choose("不要了");
    await answer.arrived;
    app.replaceLedger();
    app.sql("DELETE FROM expense");
    await answer.release();
    await page.says("恢复或重建过");
    const [held] = await page.waiting();
    assert.equal(held?.requestId, correction.requestId);
    assert.equal(held.body, correction.body);
    assert.deepEqual(held.previous, correction.previous);
    assert.equal(held.review.epoch, app.sql("SELECT epoch FROM ledger")[0].epoch);
  });
}

test("a restore after a conflict was shown keeps the correction from being dropped", async (t) => {
  const { app, page, correction } = await backAfterDecision(t);
  app.sql("UPDATE expense SET amount = 99");
  await page.choose("不要了");
  await page.says("请先核对另一笔记录");
  await page.unlocked();
  app.replaceLedger();
  await page.choose("不要了");
  await page.says("恢复或重建过");
  const [held] = await page.waiting();
  assert.equal(held?.requestId, correction.requestId);
  assert.deepEqual(held.previous, correction.previous);
});

test("discarding a correction also closes a late request on the returning ledger", async (t) => {
  const { app, page, late } = await backAfterDecision(t, true);
  await page.choose("不要了");
  await page.says("已放弃");
  assert.deepEqual(await page.waiting(), []);
  const answer = await late.release();
  assert.equal(answer.status, 409);
  assert.equal(JSON.parse(answer.body).error.code, "request_abandoned");
  assert.equal(app.count(73), 0);
});

test("an abandoned correction cannot hide a return of the original ledger before dropping", async (t) => {
  const { app, page, gateway } = await start(t);
  const late = gateway.hold(send, { isLost: true });
  await page.record("73");
  await late.arrived;
  await page.waits(1);
  const [original] = await page.waiting();
  gateway.lose(send);
  app.replaceLedger();
  await page.comeBack();
  await page.says("恢复或重建过");
  await page.choose("重新记一笔");
  await page.type("5");
  await page.offers("¥735");
  await page.submit();
  await page.says("还没同步");
  await page.openWaiting("¥735");
  await page.choose("改一下");
  await page.offers("¥735");
  await page.load();
  await page.says("没有记上");
  await gateway.idle();
  const [correction] = await page.waiting();
  assert.equal(correction.review.kind, "abandoned");
  app.sql("UPDATE ledger SET epoch = ?", original.epoch);
  await page.choose("不要了");
  await gateway.idle();
  assert.equal((await page.waiting())[0]?.requestId, correction.requestId);
  await page.choose("不要了");
  await page.waits(0);
  assert.equal(JSON.parse((await late.release()).body).error.code, "request_abandoned");
  assert.equal(app.count(73), 0);
});

test("a deleted original is not a receipt for a correction", async (t) => {
  const { app, page, correction } = await backAfterDecision(t);
  app.changeElsewhere(73, "deleted_at = updated_at");
  await page.choose("重新记一笔");
  await page.offers("¥735");
  await page.submit();
  await page.says("后来被删除了");
  assert.equal(await page.amount(), "¥735");
  assert.deepEqual(await page.waiting(), [correction]);
  assert.equal(app.count(735), 0);
});

test("a correction cannot carry a category picked in the replacement back into the original ledger", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "734");
  const [original] = await page.waiting();
  gateway.heal();
  app.replaceLedger();
  app.sql("UPDATE category SET name = '旅行票' WHERE name = '外食'");
  await page.comeBack();
  await page.says("恢复或重建过");
  await page.choose("重新记一笔");
  await page.pick("旅行票");
  await page.offers("旅行票 ¥734");
  const attempts = gateway.sent(send).length;
  app.sql("UPDATE ledger SET epoch = ?", original.epoch);
  app.sql("UPDATE category SET name = '外食' WHERE name = '旅行票'");
  const checking = gateway.hold(abandon, { at: "answer" });
  await page.submit();
  await checking.arrived;
  await page.comeBack();
  await page.hasRead(original.epoch);
  assert.equal((await checking.release()).status, 200);
  await page.unlocked();
  await gateway.idle();
  assert.equal(gateway.sent(send).length, attempts);
  assert.equal(app.count(734), 0);
  assert.equal((await page.waiting())[0].requestId, original.requestId);
  assert.equal(await page.amount(), "¥734");
  assert.ok(await page.isDisabled("submit"));
});

for (const loading of [true, false]) {
  test(`dropping a restored entry checks its ID with a ${loading ? "loading" : "stale"} ledger`, async (t) => {
    const { app, page, gateway } = await start(t);
    const late = gateway.hold(send, { isLost: true });
    await page.record("731");
    await late.arrived;
    await page.waits(1);
    const [original] = await page.waiting();
    app.replaceLedger();
    await page.comeBack();
    await page.says("恢复或重建过");
    await gateway.idle();

    app.sql("UPDATE ledger SET epoch = ?", original.epoch);
    const read = loading && gateway.hold(get("/api/ledger"));
    if (read) {
      await page.load();
      await read.arrived;
      await page.openWaiting("¥731");
    }
    try {
      await page.choose("不要了");
      await page.says("已放弃");
      assert.deepEqual(await page.waiting(), []);
      const reply = await late.release();
      assert.equal(reply.status, 409);
      assert.equal(JSON.parse(reply.body).error.code, "request_abandoned");
      assert.equal(app.count(731), 0);
      assert.equal(app.audits("expense.abandon"), 1);
      assert.equal(app.audits("expense.create"), 0);
    } finally {
      if (read) await read.release();
    }
  });
}

for (const editing of [false, true]) {
  test(`a stale view cannot ${editing ? "replace" : "discard"} an entry already stored in the original ledger`, async (t) => {
    const { app, page, gateway, entry: original } = await startWithLostAnswer(t, "732");
    gateway.heal();
    app.replaceLedger();
    await page.comeBack();
    await page.says("恢复或重建过");
    await gateway.idle();
    if (editing) {
      await page.choose("重新记一笔");
      await page.offers("¥732");
    }

    const attempts = gateway.sent(send).length;
    app.sql("UPDATE ledger SET epoch = ?", original.epoch);
    if (editing) await page.submit();
    else await page.choose("不要了");
    await gateway.idle();
    assert.deepEqual(await page.waiting(), [{ ...original, review: { kind: "restored", epoch: original.epoch, revision: 1 } }]);
    assert.doesNotMatch(await page.notice(), /已放弃/);
    await page.hasRead(original.epoch);
    if (editing) await page.submit();
    else await page.choose("不要了");
    await page.says("已补上");
    assert.deepEqual(await page.waiting(), []);
    assert.equal(gateway.sent(send).length, attempts);
    assert.equal(app.audits("expense.create"), 1);
  });
}

for (const dropping of [false, true]) {
  test(`${dropping ? "an answer to dropping a payment" : "a receipt"} that crosses a restore does not settle it`, async (t) => {
    const { app, page, gateway } = await start(t);
    if (dropping) gateway.loseAnswer(send);
    const answer = gateway.hold(dropping ? abandon : send, { at: "answer" });
    await page.record("736");
    if (dropping) {
      await page.waits(1);
      await page.openWaiting("¥736");
      await page.choose("不要了");
    }
    await answer.arrived;
    const [entry] = await page.waiting();
    app.replaceLedger();
    app.sql("DELETE FROM expense");
    assert.ok([200, 201].includes((await answer.release()).status));
    await page.says("恢复或重建过");
    await gateway.idle();
    assert.deepEqual(await page.waiting(), [restored(app, entry)]);
  });
}

async function returnDuringCorrection(t) {
  const { app, page, gateway, entry: original } = await startWithLostAnswer(t, "73");
  gateway.heal();
  app.replaceLedger();
  await page.comeBack();
  await page.says("恢复或重建过");
  await page.choose("重新记一笔");
  await page.type("5");
  await page.offers("¥735");
  app.sql("UPDATE ledger SET epoch = ?", original.epoch);
  const readBack = async () => {
    await page.comeBack();
    await page.hasRead(original.epoch);
    await gateway.idle();
  };
  return { app, page, gateway, original, readBack };
}

test("the receipt of a returning original leaves the edited amount in the form", async (t) => {
  const { app, page, gateway, readBack } = await returnDuringCorrection(t);
  await readBack();
  const attempts = gateway.sent(send).length;
  for (let tap = 0; tap < 2; ++tap) {
    await page.submit();
    await page.says("这笔已经记上了：今天 其他 ¥73。改过的内容没有记上，还在表单里");
    await page.unlocked();
    await gateway.idle();
    assert.equal(await page.amount(), "¥735");
    assert.deepEqual(await page.waiting(), []);
  }
  assert.equal(gateway.sent(send).length, attempts);
  assert.deepEqual([app.count(73), app.count(735)], [1, 0]);

  await page.choose("打开原来那笔");
  await page.until(() => document.getElementById("editor").open);
  assert.equal(await page.value("editor-amount"), "73");
  await page.forceClose("editor");
  await page.choose("另记一笔");
  await page.submit();
  await page.recorded("735");
  assert.deepEqual([app.count(73), app.count(735)], [1, 1]);
});

test("a late receipt of a returning original tells of its latest version and opens that", async (t) => {
  const { app, page, gateway, readBack } = await returnDuringCorrection(t);
  await readBack();
  const answer = gateway.hold(abandon, { at: "answer" });
  await page.submit();
  await answer.arrived;
  app.changeElsewhere(73, "amount = 970");
  await page.comeBack();
  await page.listed("¥970");
  await answer.release();
  await page.says("这笔之前已经记上，后来被修改过：今天 其他 ¥73。改过的内容没有记上，还在表单里");
  await page.unlocked();
  app.changeElsewhere(970, "amount = 971");
  await page.comeBack();
  await page.listed("¥971");
  await page.choose("打开原来那笔");
  await page.until(() => document.getElementById("editor").open);
  assert.equal(await page.value("editor-amount"), "971");
});

for (const [holder, act, finding] of kIdHolders) {
  test(`a correction learns that its ID stands for ${holder} in the returning ledger`, async (t) => {
    const { app, page, gateway, original, readBack } = await returnDuringCorrection(t);
    act(app, original);
    await readBack();
    const attempts = gateway.sent(send).length;
    await page.submit();
    await page.says(finding);
    assert.equal(await page.amount(), "¥735");
    assert.equal((await page.waiting())[0].review.kind, "conflict");
    assert.equal(gateway.sent(send).length, attempts);
    await page.unlocked();
    await page.choose("改一下");
    await page.submit();
    await page.recorded("735");
    assert.deepEqual(await page.waiting(), []);
    assert.equal(app.count(735), 1);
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
  await page.hasSent();
  assert.deepEqual(await page.waiting(), before.map((entry) => restored(app, entry)));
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
