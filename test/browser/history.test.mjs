// Who changed what.

import assert from "node:assert/strict";
import { test } from "node:test";

import { get, send } from "./gateway.mjs";
import { monthName, start } from "./harness.mjs";

const audit = get("/api/audit");
const kLongName = "一家名字特别特别长的海湾海鲜餐厅旧码头分店";

// Budget changes by the other member, in consecutive minor units.
function log(app, count, from = 1) {
  for (let i = from; i < from + count; ++i) {
    app.sql(
      `INSERT INTO audit_log (at, actor, command, entity_id, after_json) VALUES
       ('2020-01-31T15:05:00Z', 'b@example.test', 'budget.put', 'x', ?)`,
      JSON.stringify({ effectiveMonth: "2027-01", amount: i }),
    );
  }
}

const amountsOf = (changes) => changes.map((change) => Number(/¥([\d,]+)$/.exec(change.at(-1))?.[1].replace(",", "")));

test("the changes made on the page are listed with what was there before", async (t) => {
  const { app, page } = await start(t);
  await page.resize(360, 640);
  await page.record("1280", "外食");
  await page.openEntry("¥1,280");
  await page.fill({ amount: "1820", merchant: kLongName });
  await page.tap("#editor-save");
  await page.closed();
  await page.openEntry("¥1,820");
  await page.tap("#editor-remove");
  await page.closed();
  await page.listHas(0);

  await page.openHistory();
  const day = `${Number(app.today.slice(5, 7))}月${Number(app.today.slice(8))}日`;
  const deletion = ["我", `🍜 ${kLongName} 外食`, `删除 ¥1,820 ${day}`];
  const change = ["我", `🍜 ${kLongName} 外食`, "金额 ¥1,280 → ¥1,820", `商家 无 → ${kLongName}`];
  const setup = ["我", "📒 账本", `设置好了：从 ${monthName(app.startMonth)}开始，每月 ¥100,000`];
  assert.deepEqual(await page.changes(), [deletion, change, setup]);
  assert.equal(await page.isVisible("entries"), false);
  assert.equal(await page.run(() => document.documentElement.scrollWidth), 360);

  await page.tap("#history-recording");
  await page.hasChanges(4);
  assert.deepEqual(await page.changes(), [deletion, change, ["我", "🍜 外食", `新加 ¥1,280 ${day}`], setup]);
  await page.tap("#history-recording");
  await page.hasChanges(3);
});

test("history preserves line breaks and spaces in a monthly note", async (t) => {
  const { app, page } = await start(t);
  const text = "第一天\n  海边  散步  ";
  app.sql(
    `INSERT INTO audit_log (at, actor, command, entity_id, after_json) VALUES
     ('2020-01-31T15:05:00Z', 'b@example.test', 'memory.put', '2020-01', ?)`,
    JSON.stringify({ month: "2020-01", text, version: 1 }),
  );
  await page.openHistory();
  assert.equal(await page.run(() => document.querySelector("#changes .change p").innerText), `新加 ${text}`);
});

test("the ledger time zone sets both the audit date and clock, even with the default currency", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false, timeZone: "Etc/UTC" });
  await page.loadAt(`${app.today}T02:00:00Z`); // Today is the same in UTC and Tokyo.
  await page.unlocked();
  log(app, 1);
  await page.openHistory();
  await page.hasChanges(2);
  assert.match(await page.text("changes"), /2020年1月31日 周五.*? 15:05/);

  gateway.rewrite(get("/api/ledger"), (ledger) => ({ ...ledger, timeZone: "Asia/Tokyo" }));
  await page.comeBack();
  await page.until(() => /2020年2月1日 周六.*? 00:05/.test(document.getElementById("changes").textContent));
});

test("older changes are read on, and later ones join them", async (t) => {
  const { app, page, gateway } = await start(t);
  log(app, 120);
  await page.openHistory();
  await page.hasChanges(50);
  const [first] = await page.changes();
  assert.deepEqual(first, ["B", "💰 每月预算", "新加 2027年1月起每月 ¥120"]);
  assert.match(await page.text("changes"), /^2020年2月1日 周六.*? 00:05/, "the day and the time are those of Tokyo");

  const waiting = gateway.hold(audit);
  await page.tap("#history-older", "更早的", 120);
  await waiting.arrived;
  await waiting.release();
  await page.hasChanges(100);
  await gateway.idle();
  await page.hasChanges(100); // a double tap has asked for one page
  await page.tap("#history-older");
  await page.hasChanges(121);
  assert.equal(await page.isVisible("history-older"), false);
  const whole = Array.from({ length: 120 }, (_, i) => 120 - i);
  assert.deepEqual(amountsOf(await page.changes()).slice(0, 120), whole);

  log(app, 2, 121);
  await page.comeBack();
  await page.hasChanges(123);
  assert.deepEqual(amountsOf(await page.changes()).slice(0, 122), [122, 121, ...whole]);
  assert.equal(await page.isVisible("history-older"), false);

  // Too many to join: the list begins anew rather than hide that some are missing.
  log(app, 51, 123);
  await page.comeBack();
  await page.hasChanges(50);
  await page.tap("#history-older");
  await page.hasChanges(100);
  assert.deepEqual(amountsOf(await page.changes()), Array.from({ length: 100 }, (_, i) => 173 - i));
});

test("a replacement discovered on an older history page starts over in its own currency", async (t) => {
  const { app, page, gateway } = await start(t);
  log(app, 55);
  await page.openHistory();
  await page.hasChanges(50);

  app.replaceLedger("USD");
  app.sql("DELETE FROM audit_log");
  log(app, 1, 150000);
  const ledger = gateway.hold(get("/api/ledger"));
  await page.tap("#history-older");
  await ledger.arrived;
  assert.deepEqual(await page.changes(), []);
  await ledger.release();
  await page.shows("changes", "$1,500.00");
  assert.equal((await page.changes()).length, 1);
  assert.equal(await page.isVisible("history-older"), false);
});

test("history can be the first read to discover a replacement during a routine refresh", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.openHistory();
  await page.hasChanges(1);
  const late = gateway.hold(audit);
  await page.comeBack();
  await late.arrived;
  app.replaceLedger("USD");
  log(app, 1, 150000);
  await late.release();
  await page.shows("changes", "$1,500.00");
});

test("history retries an epoch mismatch only once and never draws the wrong page", async (t) => {
  const { page, gateway } = await start(t);
  gateway.rewrite(audit, (body) => ({ ...body, epoch: crypto.randomUUID() }));
  await page.openHistory();
  await page.shows("history-status", "没能读取");
  await gateway.idle();
  assert.equal(gateway.sent(audit).length, 2);
  assert.deepEqual(await page.changes(), []);
  gateway.heal();
  await page.tap("#history-older", "重新读取");
  await page.hasChanges(1);
});

test("a history that cannot be read says so and can be read again", async (t) => {
  const { app, page, gateway } = await start(t);
  log(app, 60);
  gateway.lose(audit);
  await page.openHistory();
  await page.shows("history-status", "没能读取，请检查网络后再试");
  gateway.heal();
  await page.tap("#history-older", "重新读取");
  await page.hasChanges(50);
  assert.equal(await page.text("history-status"), "");

  gateway.lose(audit);
  await page.tap("#history-older", "更早的");
  await page.shows("history-status", "没能读取，请检查网络后再试");
  await page.hasChanges(50);
  gateway.heal();
  await page.tap("#history-older", "重新读取");
  await page.hasChanges(61);

  // What is read again is what was missed, not what is older.
  log(app, 1, 61);
  gateway.lose(audit);
  await page.comeBack();
  await page.shows("history-status", "没能读取，请检查网络后再试");
  gateway.heal();
  await page.tap("#history-older", "重新读取");
  await page.hasChanges(62);
  assert.equal(await page.isVisible("history-older"), false);

  gateway.refuse(audit, 401, "unauthenticated");
  await page.tap("#history-recording");
  await page.says("登录已过期");
});

test("closing the history goes back to where it was opened", async (t) => {
  const { app, page } = await start(t);
  Array.from({ length: 30 }, (_, i) => app.record(i + 1));
  await page.comeBack();
  await page.listHas(30);
  const scrolled = () => page.run(() => Math.round(scrollY));

  await page.resize(360, 480);
  for (const view of ["record", "listed", "journal"]) {
    if (view === "listed") await page.look();
    if (view === "journal") await page.goJournal();
    await page.run(() => scrollTo(0, document.body.scrollHeight));
    const before = await scrolled();
    assert.ok(before > (view === "record" ? 0 : 500));
    if (view === "journal") {
      await page.tap("#show-history");
      await page.hasChanges(1);
    } else {
      await page.openHistory();
    }
    assert.equal(await scrolled(), 0);
    await page.tap("#close-history");
    assert.ok(await page.isVisible(view));
    assert.equal(await scrolled(), before);
  }
});

test("a send can retire the ledger before a refresh finishes reading its lists", async (t) => {
  const { app, page, gateway } = await start(t);
  const payment = gateway.hold(send);
  await page.record("80");
  await payment.arrived;
  await page.openHistory();
  await page.hasChanges(1);
  const old = gateway.hold(get("/api/merchants"), { at: "answer" });
  await page.comeBack();
  await old.arrived;
  app.replaceLedger();
  gateway.lose(get("/api/ledger"));
  assert.equal((await payment.release()).status, 409);
  await page.toastSays("没有更新成功");
  await old.release();
  await gateway.idle();
  assert.ok(await page.isLocked());
  assert.deepEqual(await page.changes(), []);
});

test("only the history last asked for is shown, and only that of this ledger", async (t) => {
  const { app, page, gateway } = await start(t);
  log(app, 60);
  await page.record("1280", "外食");
  await gateway.idle(); // since reading the lists reads this one too
  await page.openHistory();
  await page.tap("#history-older");
  await page.hasChanges(61);

  const slow = gateway.hold(audit);
  await page.tap("#history-recording");
  await slow.arrived;
  await page.tap("#history-recording");
  await page.hasChanges(50);
  await slow.release();
  await gateway.idle();
  assert.equal((await page.changes())[0][0], "B", "without what was recorded");

  // Another ledger has other changes under the same numbers.
  await page.tap("#history-older");
  await page.hasChanges(61);
  const lists = gateway.hold(get("/api/merchants"));
  app.sql(`UPDATE audit_log SET actor = 'c@example.test'`);
  app.replaceLedger();
  await page.comeBack();
  await lists.arrived;
  assert.deepEqual(await page.changes(), []);
  await lists.release();
  await page.hasChanges(50);
  assert.deepEqual([...new Set((await page.changes()).map(([who]) => who))], ["c@example.test"]);

  app.sql("DELETE FROM audit_log");
  app.replaceLedger();
  await page.comeBack();
  await page.shows("history-status", "还没有人改过什么");
  assert.deepEqual(await page.changes(), []);
});
