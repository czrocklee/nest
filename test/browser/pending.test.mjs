// Entries that cannot be recorded at once, on one page.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { abandon, get, send, sendOf } from "./gateway.mjs";
import { start, startWithUnsent } from "./harness.mjs";

const kChoices = "现在补发,改一下,不要了,先放着";

const essence = ({ headers, body }) => [headers["x-nest-member"], headers["x-nest-epoch"], body].join();
const amountsSent = (gateway) => gateway.sent(send).map(({ body }) => JSON.parse(body).amount);

test("without a connection one entry after the other is taken, and all are recorded once it is back", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.make("5");
  gateway.lose(() => true);
  await page.setMerchant("711");
  await page.record("21", "外食");
  await page.waits(1);
  await page.says("还没同步：今天 外食 711 ¥21");
  assert.equal(await page.button(), "输入金额，选分类", "the form is free");
  assert.equal(await page.isVisible("spent"), false);
  await page.record("22", "超市日用");
  await page.waits(2);
  await page.record("23");
  await page.waits(3);
  assert.deepEqual(
    (await page.waiting()).map(({ body }) => JSON.parse(body).amount),
    [21, 22, 23],
  );
  assert.equal(app.entries().length, 1);
  // Only the oldest is tried: the others would each wait as long for nothing.
  assert.deepEqual([...new Set(amountsSent(gateway))], [5, 21]);

  gateway.heal();
  await page.reconnect();
  await page.says("已补上 3 笔");
  await page.waits(0);
  await page.listed("¥23");
  assert.deepEqual(
    app.entries().map(({ amount }) => amount),
    [23, 22, 21, 5],
  );
  assert.ok(await page.isVisible("spent"));
  assert.deepEqual(await page.waiting(), []);
});

test("an entry whose answer was lost is sent again by itself, unchanged, and recorded once", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.loseAnswer(send);
  await page.record("50", "外食");
  await page.waits(1);
  gateway.heal();
  await page.says("已补上：今天 外食 ¥50"); // nothing told the page to try
  const requests = gateway.sent(send);
  assert.ok(requests.length >= 2);
  assert.equal(new Set(requests.map(essence)).size, 1);
  assert.equal(app.count(50), 1);
  assert.deepEqual(await page.waiting(), []);
});

test("a send without an answer shows as waiting while it goes on", async (t) => {
  const { app, page, gateway } = await start(t);
  const held = gateway.hold(send);
  await page.record("83");
  await held.arrived;
  assert.equal(await page.text("unsent"), "", "not yet");
  await page.waits(1);
  await page.record("84"); // waits for its turn
  assert.equal(gateway.sent(send).length, 1);
  await held.release();
  await page.recorded("84");
  await page.waits(0);
  assert.deepEqual([app.count(83), app.count(84)], [1, 1]);
});

test("an answer that takes too long counts as lost", async (t) => {
  const { app, page, gateway } = await start(t);
  const held = gateway.hold(send);
  await page.record("83");
  await held.arrived;
  await sleep(9000);
  await gateway.asks(send, () => {});
  await page.says("已补上");
  assert.equal((await held.release()).status, 200, "the first one arrives last");
  assert.equal(app.count(83), 1);
});

test("an entry keeps its own date when it is sent the next day", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "11");
  await page.loadTomorrow();
  await page.waits(1);
  assert.doesNotMatch(await page.text("waiting"), /今天/);
  gateway.heal();
  await page.reconnect();
  await page.says("已补上");
  assert.equal(new Set(gateway.sent(send).map(essence)).size, 1);
  assert.deepEqual(
    app.entries().map((entry) => [entry.amount, entry.spent_on]),
    [[11, app.today]],
  );
});

test("a session that ends before the receipt is checked asks to sign in at once", async (t) => {
  const { page, gateway } = await start(t);
  const answer = gateway.hold(send, { at: "answer" });
  await page.record("86");
  await answer.arrived;
  gateway.signOut();
  assert.equal((await answer.release()).status, 201);
  await page.says("登录已过期");
  assert.equal(gateway.sent(send).length, 1);
  assert.equal((await page.waiting()).length, 1);
});

async function replayWithoutPageSnapshot(page, gateway) {
  await page.waits(1);
  gateway.heal();
  gateway.lose(get("/api/ledger"));
  const replay = gateway.hold(send);
  await page.load();
  await replay.arrived;
  // Both reads fail. Only the second warning means the page is done scrolling.
  await page.toastSays("余额和列表没有更新成功");
  await page.dismissToast();
  await page.noToast();
  const check = gateway.hold(get("/api/ledger")); // the receipt needs one read; the page still gets none
  await replay.release();
  await check.arrived;
  await check.release();
  await page.says("已补上");
  await page.toastSays("余额和列表没有更新成功");
}

async function openReceipt(page) {
  await page.tap("#notice-text button");
  await page.until(() => document.getElementById("editor").open);
}

test("a receipt counts only once the ledger can be checked, and the entry is recorded once", async (t) => {
  const { app, page, gateway } = await start(t);
  const answer = gateway.hold(send, { at: "answer" });
  await page.record("85");
  await answer.arrived;
  gateway.lose(get("/api/ledger"));
  assert.equal((await answer.release()).status, 201);
  await page.waits(1);
  assert.doesNotMatch(await page.notice(), /已记|已补上/);
  gateway.heal();
  await page.reconnect();
  await page.says("已补上：今天 其他 ¥85");
  await page.waits(0);
  assert.equal(new Set(gateway.sent(send).map(essence)).size, 1);
  assert.equal(app.count(85), 1);
});

test("a replayed receipt uses its own currency and day even when the page cannot read the ledger", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false, baseCurrency: "USD", timeZone: "Pacific/Kiritimati" });
  await page.loadAt(`${app.today}T01:00:00+14:00`); // still yesterday in Tokyo
  await page.unlocked();
  gateway.loseAnswer(send);
  await page.record("12.34", "外食");
  await replayWithoutPageSnapshot(page, gateway);
  assert.equal(await page.notice(), "已补上：今天 外食 $12.34");
  await page.waits(0);
  assert.deepEqual(await page.waiting(), []);
  assert.equal(app.count(1234), 1);

  await openReceipt(page);
  assert.equal(await page.run(() => document.getElementById("editor-date").max), app.today);
  await page.canSave();
  assert.match(await page.text("editor-summary"), / \$12\.34$/);
  assert.equal(await page.value("editor-amount"), "12.34");
  await page.tapEditor("删除");
  await page.closed();
  assert.equal(app.count(1234), 0);
  assert.equal(app.audits("expense.delete"), 1);
});

test("a backdated receipt is not called today before the ledger arrives, and its open editor follows midnight", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false, timeZone: "Pacific/Kiritimati" });
  await page.loadAt(`${app.thisMonth}-02T01:00:00+14:00`);
  await page.unlocked();
  gateway.loseAnswer(send);
  await page.setDate(`${app.thisMonth}-01`);
  await page.record("12");
  await replayWithoutPageSnapshot(page, gateway);
  assert.doesNotMatch(await page.notice(), /今天/);
  await openReceipt(page);
  await page.fill({ note: "mine" });

  await page.setToday(`${app.thisMonth}-03`);
  gateway.heal();
  await page.comeBack();
  await page.unlocked();
  const bounds = await page.run(() => {
    const date = document.getElementById("editor-date");
    return [date.min, date.max];
  });
  assert.deepEqual(bounds, [`${app.startMonth}-01`, `${app.thisMonth}-03`]);
  assert.equal(await page.value("editor-note"), "mine");
});

test("an entry the server cannot take now does not keep the next one from it", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.refuse(sendOf(16), 503, "unavailable");
  await page.record("16");
  await page.waits(1);
  await page.record("17");
  await page.recorded("17");
  await page.waits(1);
  assert.deepEqual([app.count(16), app.count(17)], [0, 1]);
  gateway.heal();
  await page.reconnect();
  await page.says("已补上");
  assert.equal(app.count(16), 1);
});

for (const [name, fault] of [
  ["a redirect", (gateway) => gateway.redirect(send, "/moved")],
  ["part of an entry", (gateway) => gateway.rewrite(send, ({ requestId }) => ({ requestId }))],
]) {
  test(`${name} as the answer proves nothing`, async (t) => {
    const { app, page, gateway } = await start(t);
    fault(gateway);
    await page.record("19");
    await page.waits(1);
    assert.equal(gateway.sent(({ url }) => url === "/moved").length, 0);
    gateway.heal();
    await page.reconnect();
    await page.says("已补上");
    assert.equal(app.count(19), 1);
  });
}

test("a waiting entry can be sent by hand", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "18", "外食");
  await page.openWaiting("¥18");
  await page.says("不会重复记");
  assert.equal(await page.choices(), kChoices);
  await gateway.asks(send, () => page.choose("现在补发"));
  await page.says("先留在这台设备上，页面打开时会自动重试"); // it failed again, and the page says so
  gateway.heal();
  await page.openWaiting("¥18");
  await page.choose("现在补发");
  await page.recorded("18");
  assert.equal(app.count(18), 1);
});

test("an entry that was given up can never land", async (t) => {
  const { app, page, gateway } = await start(t);
  const original = gateway.hold(send, { isLost: true });
  await page.record("14");
  await original.arrived;
  gateway.lose(send);
  await page.waits(1);
  await page.openWaiting("¥14");
  await page.choose("不要了");
  await page.says("已放弃");
  await page.waits(0);
  assert.equal((await original.release()).status, 409);
  assert.equal(app.count(14), 0);
  assert.deepEqual(await page.waiting(), []);
});

test("giving up an entry that was stored reports it as recorded", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.loseAnswer(send);
  await page.record("15");
  await page.waits(1);
  gateway.lose(send); // so that nothing else tells
  await page.openWaiting("¥15");
  await page.choose("不要了");
  await page.says("已补上：今天 其他 ¥15");
  await page.choose("撤销");
  await page.toastSays("已删除");
  assert.equal(app.count(15), 0);
});

test("without a connection an entry is neither given up nor given back", async (t) => {
  const { page, gateway } = await start(t);
  gateway.lose(() => true);
  await page.record("24");
  await page.waits(1);

  for (const choice of ["不要了", "改一下"]) {
    await page.openWaiting("¥24");
    await page.choose(choice);
    await page.says("暂时无法确认");
    await page.unlocked();
    assert.equal(await page.amount(), "¥0");
    await page.choose("先放着");
  }

  assert.equal(gateway.sent(abandon).length, 2);
  assert.equal((await page.waiting()).length, 1);
});

test("a waiting entry comes back to be corrected, and the draft typed since returns after it", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.lose(send);
  await page.setMerchant("711");
  await page.record("16", "外食");
  await page.waits(1);
  await page.type("9");
  await page.openWaiting("¥16");
  await page.choose("改一下");
  await page.offers("记 🍜 外食 711 ¥16");
  await page.waits(0);
  gateway.heal();
  await page.type("0");
  await page.submit();
  await page.recorded("160");
  assert.equal(await page.amount(), "¥9");
  assert.deepEqual([app.count(160), app.count(16)], [1, 0]);
  const [first, second] = gateway.sent(send).map(({ body }) => JSON.parse(body).requestId);
  assert.notEqual(first, second);
});

test("a refused entry waits for a person and is not sent again, while others are", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.refuse(sendOf(71), 400, "invalid_input");
  await page.setMerchant("711");
  await page.record("71", "外食");
  await page.says("没有记上：今天 外食 711 ¥71（服务器不接受其中的内容，请核对金额、日期、分类和事件）");
  assert.equal(await page.text("unsent"), "1 笔没记上");
  assert.equal(await page.choices(), "改一下,不要了,先放着");
  gateway.heal();
  await page.record("72");
  await page.recorded("72");
  await page.load();
  await page.says("没有记上：今天 外食 711 ¥71"); // by itself
  await gateway.idle();
  assert.deepEqual(amountsSent(gateway), [71, 72]);
  await page.choose("改一下");
  await page.offers("记 🍜 外食 711 ¥71");
  await page.submit();
  await page.recorded("71");
  assert.equal(app.count(71), 1);
  assert.equal(await page.text("unsent"), "");
});

for (const [fields, word] of [
  ["amount = 456", "修改过"],
  ["deleted_at = '2027-01-01T00:00:00Z'", "删除了"],
]) {
  test(`an entry that was stored and since then ${word} is not called recorded as sent`, async (t) => {
    const { app, page, gateway } = await start(t);
    gateway.loseAnswer(send);
    await page.record("77");
    await page.waits(1);
    await page.record("79");
    await page.waits(2);
    app.changeElsewhere(77, fields);
    gateway.heal();
    await page.reconnect();
    await page.toastSays(word);
    await page.says("已补上：今天 其他 ¥79"); // not two
    assert.ok(
      await page.run(() => {
        const text = document.querySelector("#toasts p");
        return text.scrollWidth <= text.clientWidth;
      }),
      "the news is not cut off",
    );
    await page.waits(0);
    await page.make("78");
    await page.toastSays(word); // until it is read
  });
}

test("news of an edited foreign payment does not pair the original amount with the new conversion", async (t) => {
  const { app, page, gateway } = await start(t, { baseCurrency: "USD" });
  app.setRate("1.1");
  gateway.loseAnswer(send);
  await page.chooseCurrency("EUR");
  await page.record("12.34", "外食");
  await page.waits(1);
  app.changeElsewhere(1357, "amount = 5500, original_amount = 5000");
  gateway.heal();
  await page.reconnect();
  await page.toastSays("修改过");
  const news = await page.toasts();
  assert.match(news, /外食 €12\.34/);
  assert.doesNotMatch(news, /\$55\.00/);
});

test("a late answer does not bring back a merchant corrected since", async (t) => {
  const { app, page, gateway } = await start(t);
  const held = gateway.hold(send, { at: "answer" });
  await page.setMerchant("Corect");
  await page.record("5", "超市日用");
  await held.arrived;
  app.changeElsewhere(5, "merchant = 'Correct'");
  gateway.lose(sendOf(5)); // so that only the late answer tells
  await page.comeBack();
  await page.listed("Correct");
  gateway.lose(get("/api/merchants")); // which would put it right
  await held.release();
  await page.toastSays("修改过");
  await page.dismissToast();
  await page.pick("超市日用");
  assert.equal(
    await page.run(() => [...document.querySelectorAll("#recent button")].map((e) => e.textContent).join()),
    "Correct",
  );
});

test("a complaint about the lists goes once they are read", async (t) => {
  const { page, gateway } = await start(t);
  gateway.lose(get("/api/summary"));
  await page.comeBack();
  await page.toastSays("没有更新成功");
  gateway.heal();
  await page.reconnect();
  await page.noToast();
});

// An entry the member wanted to correct while the connection was bad, in whatever
// order the answers come.
for (const [name, act] of [
  [
    "is lost",
    async (page, gateway) => {
      gateway.loseAnswer(abandon);
      await page.choose("改一下");
      await page.says("暂时无法确认");
      gateway.heal();
      await page.reconnect();
      await page.says("没有记上：今天 外食 711 ¥16。要记的话");
      await page.choose("改一下");
    },
  ],
  [
    "comes after the refusal of the entry",
    async (page, gateway) => {
      gateway.heal();
      const answer = gateway.hold(abandon, { at: "answer" });
      await page.choose("改一下");
      await answer.arrived;
      await gateway.asks(send, () => page.reconnect());
      await page.says("没有记上：今天 外食 711 ¥16。要记的话");
      await answer.release();
    },
  ],
]) {
  test(`an entry to be corrected is not lost when the answer ${name}`, async (t) => {
    const { app, page, gateway } = await start(t);
    gateway.lose(send);
    await page.setMerchant("711");
    await page.record("16", "外食");
    await page.waits(1);
    await page.record("20");
    await page.waits(2);
    await page.openWaiting("¥16");
    await act(page, gateway);
    await page.offers("记 🍜 外食 711 ¥16");
    assert.equal(await page.mark(), "没记上 ✕");
    await page.type("0");
    await page.submit();
    await page.recorded("160");
    await page.listed("¥160");
    assert.deepEqual([app.count(16), app.count(160), app.count(20)], [0, 1, 1]);
    assert.deepEqual(await page.waiting(), []);
    assert.equal(await page.text("unsent"), "");
  });
}

test("an entry being corrected survives a reload, and is listed again when that is cancelled", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "16", "外食");
  await page.openWaiting("¥16");
  await page.choose("改一下");
  await page.offers("¥16");
  assert.equal(await page.text("unsent"), "", "it is in the form");
  gateway.signOut();
  await page.comeBack();
  await page.says("登录已过期");
  gateway.heal();
  await page.choose("去登录");
  await page.says("没有记上：今天 外食 ¥16");
  await page.choose("改一下");
  await page.offers("¥16");
  await page.tap("#mark");
  assert.equal(await page.text("unsent"), "1 笔没记上");
  await page.openWaiting("¥16");
  await page.choose("不要了");
  await page.says("已放弃");
  assert.deepEqual(await page.waiting(), []);
  assert.equal(app.entries().length, 0);
});

test("the waiting count includes both refused and still pending entries", async (t) => {
  const { page, gateway } = await start(t);
  gateway.refuse(send, 400, "invalid_input");
  await page.record("71");
  await page.says("没有记上");
  gateway.heal();
  gateway.lose(send);
  await page.record("72");
  await page.says("还没同步");
  assert.equal(await page.text("unsent"), "1 笔没记上。1 笔待同步");
  assert.equal((await page.waiting()).length, 2);
});

test("what was caught up on is counted without what was not recorded", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.lose(send);

  for (const amount of ["71", "72", "73"]) {
    await page.record(amount);
    await page.waits(Number(amount) - 70);
  }

  gateway.heal();
  gateway.refuse(sendOf(71), 400, "invalid_input");
  await page.reconnect();
  await page.listed("¥73");
  await page.says("没有记上：今天 其他 ¥71"); // which needs the member, and the others do not
  assert.equal(await page.text("unsent"), "1 笔没记上");
  assert.deepEqual([app.count(71), app.count(72), app.count(73)], [0, 1, 1]);
});

test("a refused entry whose first send is still on its way cannot land beside the corrected one", async (t) => {
  const { app, page, gateway } = await start(t);
  const original = gateway.hold(send, { isLost: true });
  await page.record("71");
  await original.arrived;
  await page.waits(1);
  gateway.refuse(send, 400, "invalid_input");
  await page.reconnect();
  await page.says("没有记上");
  gateway.heal();
  await page.choose("改一下");
  await page.offers("¥71");
  await page.type("0");
  await page.submit();
  await page.recorded("710");
  await original.release();
  assert.deepEqual([app.count(71), app.count(710)], [0, 1]);
});

test("after many failures the page tries about once a minute", async (t) => {
  const { page, gateway } = await start(t, { isOpen: false });
  await page.preload(() => {
    const original = window.setTimeout;
    window.setTimeout = (act, ms, ...rest) => original(act, String(act).includes("sendWaiting") ? ms / 50 : ms, ...rest);
  });
  await page.open();
  gateway.lose(send);
  await page.record("71");
  await sleep(6000); // five minutes
  const { length } = gateway.sent(send);
  assert.ok(length >= 5 && length <= 9, `${length} sends`);
});

test("a tap on its way to a question that has just been answered chooses nothing", async (t) => {
  const { page, gateway } = await startWithUnsent(t, "31");
  await page.type("900");
  await page.pick("水电网话");
  await page.openWaiting("¥31");
  await page.choices();
  const [x, y] = await page.middleOf("#notice-actions button:nth-child(3)");
  gateway.heal();
  assert.ok(await page.isHeldOnChange("notice-text", () => page.reconnect(), "entry"));
  await page.tapAt(x, y);
  await page.says("已补上");
  await page.offers("记 💡 水电网话 ¥900");
});
