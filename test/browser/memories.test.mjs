import assert from "node:assert/strict";
import { test } from "node:test";

import { shiftMonth } from "../../web/entry.js";
import { get, send } from "./gateway.mjs";
import { start } from "./harness.mjs";

const fill = (page, fields) => page.run((fields) => {
  for (const [id, value] of Object.entries(fields)) {
    const input = document.getElementById(id);
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
}, fields);

async function addEvent(page, name, start) {
  await page.tap("#show-menu");
  await page.tap("#menu-events");
  await page.tap("#new-event");
  await fill(page, { "event-name": name, "event-start": start, "memory-text": "第一次坐飞机" });
  await page.tap("#memory-save");
  await page.tap("#all-events button", name);
  await page.shows("event-story", "第一次坐飞机");
}

test("a shared note marks its month, can be found after a reload and leaves a history when cleared", async (t) => {
  const { app, page } = await start(t);
  await page.look();
  await page.tapMonth(app.lastMonth);
  await page.shows("this-month", "本月");
  await page.tap("#write-memory");
  const text = "搬进了新家\n窗前有一棵 <tree>";
  await fill(page, { "memory-text": text });
  await page.tap("#memory-save");
  await page.shows("write-memory", text);
  assert.equal(await page.run(() => document.querySelector("#months .noted").dataset.month), app.lastMonth);
  await page.open();
  await page.openSearch();
  await page.searchFor("新家 窗前");
  await page.tap("#found-memories button", "<tree>");
  await page.shows("write-memory", text);
  await page.tap("#write-memory");
  await fill(page, { "memory-text": "" });
  await page.tap("#memory-save");
  await page.shows("write-memory", "留句话");
  assert.equal(await page.run(() => document.querySelectorAll("#months .noted").length), 0);
  await page.openHistory();
  await page.shows("changes", "窗前有一棵 <tree>");
  assert.equal(app.sql("SELECT version FROM month_memory WHERE month = ?", app.lastMonth)[0].version, 2);
});

test("a stale monthly note cannot overwrite the other member's change or lose what was typed", async (t) => {
  const { app, page } = await start(t);
  await page.look();
  await page.tap("#write-memory");
  await fill(page, { "memory-text": "我的草稿" });
  app.sql("INSERT INTO month_memory(month, text) VALUES (?, '另一句话')", app.thisMonth);
  await page.tap("#memory-save");
  await page.shows("memory-status", "另一句话");
  assert.equal(await page.value("memory-text"), "我的草稿");
  await page.pressEscape();
  await page.tap("#proceed");
  await page.shows("write-memory", "另一句话");
  assert.equal(app.sql("SELECT text FROM month_memory")[0].text, "另一句话");
});

for (const [status, code, reason] of [
  [403, "forbidden", "你不是这个账本的成员"],
  [409, "member_mismatch", "登录的成员变了。请先复制要保留的内容，然后在新标签页登录原账号。"],
  [409, "ledger_not_initialized", "账本还没有设置"],
  [503, "unavailable", "服务器暂时不可用"],
]) {
  test(`a refused monthly note explains ${code} and keeps the draft`, async (t) => {
    const { app, gateway, page } = await start(t);
    await page.look();
    await page.tap("#write-memory");
    await fill(page, { "memory-text": "我的草稿" });
    gateway.refuse(({ method, url }) => method === "PUT" && url === `/api/memories/${app.thisMonth}`, status, code);
    await page.tap("#memory-save");
    assert.equal(await page.until(() => document.getElementById("memory-status").textContent), reason);
    assert.equal(await page.value("memory-text"), "我的草稿");
  });
}

test("event edits keep focus and unchanged days in the month, journal and preview", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  const id = crypto.randomUUID();
  const day = `${app.lastMonth}-10`;
  app.sql("INSERT INTO life_event (id, title, starts_on, ends_on) VALUES (?, '旅行', ?, ?)", id, day, day);
  app.record(100, { day });
  app.sql("UPDATE expense SET event_id = ?", id);
  app.record(200, { day: `${app.lastMonth}-20` });
  await page.open();
  await page.setToday(`${app.thisMonth}-01`);
  await page.look();
  await page.tapMonth(app.lastMonth);
  await page.listed("旅行");
  const lists = ["entries", "days-list", "preview"];
  await page.run((lists) => {
    window.kept = lists.map((id) => [...document.querySelectorAll(`#${id} .item`)]);
    window.kept[0][0].focus();
  }, lists);
  const refresh = () => page.run(async () => (await import("/page.js")).app.refresh());
  const kept = () => page.run(() => document.activeElement === window.kept[0][0] && window.kept.every((rows) => rows[0].isConnected));
  assert.ok(await kept());
  app.sql("UPDATE life_event SET note = '第一次坐飞机', version = version + 1");
  await refresh();
  assert.ok(await kept());
  assert.ok(await page.run(() => window.kept.every((rows) => rows[1].isConnected)));
  app.sql("UPDATE life_event SET title = '看雪', version = version + 1");
  await refresh();
  for (const list of lists) assert.match(await page.text(list), /看雪/);
  assert.ok(await kept());
});

test("an event can span months and categories; linking and unlinking never changes the balance", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.record(100, { day: `${app.lastMonth}-02` });
  app.record(320, { day: `${app.lastMonth}-14` });
  app.record(720, { category: "交通" });
  await page.open();
  const balance = await page.text("remaining");
  await addEvent(page, "旅行", `${app.lastMonth}-10`);
  await page.tap("#assign-event");
  await page.shows("assign-choices", "¥320");
  assert.doesNotMatch(await page.text("assign-choices"), /¥100/);
  await page.tap("#assign-choices label", "¥320");
  await page.tap("#assign-submit");
  await page.shows("event-total", "¥320");
  await page.pressEscape();
  await page.pressEscape();
  const id = app.sql("SELECT id FROM life_event")[0].id;
  await page.openEntry("¥720");
  await page.fill({ event: id });
  await page.tap("#editor-save");
  await page.closed();
  await page.look();
  await page.tap("#month-events button", "¥1,040");
  await page.shows("event-categories", "交通 ¥720");
  await page.shows("event-categories", "外食 ¥320");
  await page.tap("#event-entries .item", "¥320");
  assert.equal(await page.value("editor-event"), id);
  await page.fill({ event: "" });
  await page.tap("#editor-save");
  await page.closed();
  await page.shows("event-total", "¥720");
  assert.equal(await page.text("remaining"), balance);
  assert.deepEqual(app.entries().map((row) => row.event_id), [id, null, null]);
});

test("a replacement discovered when linking entries never offers the other ledger's amounts", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  app.record(300);
  await page.open();
  await addEvent(page, "旅行", app.today);
  await page.until(() => !document.getElementById("event-status").textContent);

  app.replaceLedger("USD");
  app.sql("UPDATE expense SET amount = 1234, currency = 'USD'");
  const ledger = gateway.hold(get("/api/ledger"));
  await page.tap("#assign-event");
  await ledger.arrived;
  assert.equal(await page.text("assign-choices"), "");
  assert.equal(await page.isVisible("assign"), false);
  await ledger.release();
  await page.listed("$12.34");
  await page.look();
  await page.tap("#month-events button", "旅行");
  await page.tap("#assign-event");
  await page.shows("assign-choices", "$12.34");
});

test("a replacement discovered in event details cannot advance an open editor's version", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  const id = crypto.randomUUID();
  app.sql("INSERT INTO life_event (id, title, starts_on, ends_on) VALUES (?, 'Trip', ?, ?)", id, app.today, app.today);
  app.record(300);
  app.sql("UPDATE expense SET event_id = ?", id);
  await page.open();
  await page.look();
  await page.tap("#month-events button", "Trip");
  await page.tap("#event-entries .item", "¥300");
  await page.canSave();

  // Only the event detail is still outstanding when the database changes.
  const detail = gateway.hold(get(`/api/events/${id}/expenses`));
  await page.comeBack();
  await detail.arrived;
  app.replaceLedger();
  app.changeElsewhere(300, "amount = 700");
  const ledger = gateway.hold(get("/api/ledger"));
  await detail.release();
  await ledger.arrived;
  assert.equal(await page.text("event-entries"), "");
  assert.equal(await page.status(), "");
  await ledger.release();
  await page.listed("¥700");
  assert.equal(await page.value("editor-amount"), "300");
  assert.equal(await page.status(), "");
});

test("a narrow phone shows the checkbox, merchant and amount together when linking entries", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  app.record(320, { merchant: "花店" });
  await page.resize(360, 640);
  await page.open();
  await addEvent(page, "生日", app.today);
  await page.tap("#assign-event");
  await page.shows("assign-choices", "花店");
  await page.shows("assign-choices", "¥320");
  const overflow = await page.run(() => {
    const list = document.getElementById("assign-choices");
    return list.scrollWidth - list.clientWidth;
  });
  assert.equal(overflow, 0);
});

test("reading the entries of an event does not move its controls under a finger", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  const id = crypto.randomUUID();
  app.sql("INSERT INTO life_event (id, title, starts_on, ends_on) VALUES (?, 'Trip', ?, ?)", id, app.today, app.today);
  app.record(300);
  app.sql("UPDATE expense SET event_id = ?", id);
  await page.open();
  await page.tap("#show-menu");
  await page.tap("#menu-events");
  const held = gateway.hold(get(`/api/events/${id}/expenses`));
  await page.tap("#all-events button", "Trip");
  await held.arrived;
  const [x, y] = await page.run(() => {
    const box = document.getElementById("edit-event").getBoundingClientRect();
    return [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];
  });
  await held.release();
  await page.shows("event-entries", "¥300");
  await page.tapAt(x, y);
  await page.shows("memory-edit-title", "编辑事件");
});

test("an offline entry keeps its event after the device stops linking, even on a fresh page", async (t) => {
  const { app, page, gateway } = await start(t);
  await addEvent(page, "看雪", app.today);
  await page.tap("#toggle-event");
  await page.shows("active-event", "看雪");
  gateway.lose(send);
  await page.record("325", "外食");
  await page.waits(1);
  for (const list of ["waiting", "days-list", "preview"]) assert.match(await page.text(list), /看雪/);
  await page.tap("#active-event");
  assert.equal(await page.isVisible("active-event"), false);
  gateway.heal();
  await page.open();
  await page.listed("¥325");
  await page.make("110", "交通");
  const id = app.sql("SELECT id FROM life_event")[0].id;
  assert.deepEqual(app.entries().map((row) => [row.amount, row.event_id]), [[110, null], [325, id]]);
});

test("skipping one entry doesn't end automatic linking, and a refund keeps its original link", async (t) => {
  const { app, page } = await start(t);
  await addEvent(page, "出游", app.today);
  await page.tap("#toggle-event");
  await page.type("88");
  await page.tap("#active-event", "这笔不关联");
  await page.pick("其他");
  await page.submit();
  await page.listed("¥88");
  await page.make("293", "外食");
  await page.tap("#active-event", "停止关联");
  await page.look();
  await page.tap("#month-events button", "出游");
  await page.tap("#event-entries .item", "¥293");
  await page.tap("#editor-return");
  await page.shows("active-event", "出游");
  await page.submit();
  await page.listed("−¥293");
  const id = app.sql("SELECT id FROM life_event")[0].id;
  assert.deepEqual(app.entries().map((row) => [row.amount, row.event_id]), [[-293, id], [293, id], [88, null]]);
  await page.look();
  await page.tap("#month-events button", "出游");
  await page.shows("event-total", "¥0");
  await page.tap("#edit-event");
  await page.tap("#remove-event");
  await page.tap("#proceed");
  await page.shows("memory-status", "还有账目关联这个事件");
  await page.shows("memory-status", "已删除的账目要先恢复，解除关联后可以再删除");
});

test("erasing and retyping the amount keeps the event skipped for just that entry", async (t) => {
  const { app, page } = await start(t);
  await addEvent(page, "出游", app.today);
  await page.tap("#toggle-event");
  await page.type("12");
  await page.tap("#active-event", "这笔不关联");
  await page.erase(2);
  assert.equal(await page.isVisible("active-event"), false);
  await page.make("15", "其他");
  await page.shows("active-event", "出游");
  await page.make("20", "交通");
  const id = app.sql("SELECT id FROM life_event")[0].id;
  assert.deepEqual(app.entries().map((row) => [row.amount, row.event_id]), [[20, id], [15, null]]);
});

test("automatic linking survives a reload, skips out-of-range dates and expires after the event", async (t) => {
  const { app, page } = await start(t);
  await addEvent(page, "生日", app.today);
  await page.tap("#toggle-event");
  await page.open();
  await page.shows("active-event", "生日");
  await page.type("60");
  await page.setDate(`${app.lastMonth}-18`);
  assert.equal(await page.isVisible("active-event"), false);
  await page.pick("其他");
  await page.submit();
  await page.recorded("60");
  assert.equal(app.entries()[0].event_id, null);
  await page.shows("active-event", "生日");
  await page.passDay();
  await page.type("70");
  assert.equal(await page.isVisible("active-event"), false);
});

test("a lost event reply can be retried, but its open editor cannot follow a restored ledger", async (t) => {
  const { app, gateway, page } = await start(t);
  await page.tap("#show-menu");
  await page.tap("#menu-events");
  await page.tap("#new-event");
  await fill(page, { "event-name": "新家" });
  gateway.loseAnswer(({ method, url }) => method === "PUT" && url.startsWith("/api/events/"));
  await page.tap("#memory-save");
  await page.shows("memory-status", "无法确认");
  gateway.heal();
  await page.tap("#memory-save");
  await page.tap("#all-events button", "新家");
  await page.tap("#edit-event");
  await fill(page, { "event-name": "新家二号" });
  app.replaceLedger();
  await page.tap("#memory-save");
  await page.shows("memory-status", "账本恢复或重建过。请先复制要保留的内容");
  assert.equal(await page.value("event-name"), "新家二号");
  assert.deepEqual(app.sql("SELECT title FROM life_event").map((row) => row.title), ["新家"]);
  assert.equal(app.sql("SELECT count(*) AS n FROM audit_log WHERE command = 'event.put'")[0].n, 1);
});

test("recaps count live purchases, net refunds and open the right month across years", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  const old = shiftMonth(app.thisMonth, -12);
  app.moveStartTo(old);
  app.record(300, { day: `${old}-01` });
  app.record(730, { merchant: "Cafe" });
  app.record(100, { merchant: "cafe" });
  app.record(-200, { merchant: "商场" });
  app.record(999);
  app.changeElsewhere(999, "deleted_at = created_at");
  await page.open();
  await page.look();
  await page.tap("#show-recap");
  await page.shows("recap-content", "¥630");
  await page.shows("recap-content", "1 家商家");
  await page.shows("recap-content", "记了 2 笔");
  await page.shows("recap-content", "¥730");
  await page.tap("#recap-year");
  await page.shows("year-summary", "¥630");
  await page.tap("#earlier-year");
  await page.shows("year-summary", "¥300");
  await page.tap("#year-months button", "¥300");
  await page.listed("¥300");
});

test("On this day skips routine entries and can be switched off on this device", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  const past = `${Number(app.today.slice(0, 4)) - 4}${app.today.slice(4)}`;
  app.moveStartTo(past.slice(0, 7));
  app.record(987, { day: past });
  app.changeElsewhere(987, "note = '第一次看海'");
  app.record(321, { day: past });
  await page.open();
  await page.tap("#show-journal");
  await page.shows("anniversary", "第一次看海");
  await page.tap("#anniversary");
  await page.listed("¥987");
  await page.tap("#show-journal");
  await page.tap("#show-menu");
  await page.tap("#menu-year");
  await page.tap("#show-anniversary");
  await page.pressEscape();
  await page.open();
  assert.equal(await page.isVisible("journal"), true);
  assert.equal(await page.isVisible("anniversary"), false);
});
