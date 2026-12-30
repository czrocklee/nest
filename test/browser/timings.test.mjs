// The temporary measurement for the phone trial (design §14, M4); goes when it goes.

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { get, send } from "./gateway.mjs";
import { start, startWithUnsent } from "./harness.mjs";

const summary = (page) => page.text("timings-summary");
const clear = (page) => page.run(() => document.getElementById("timings-clear").click());
const setClock = (page, now) => page.run((now) => { performance.now = () => now; }, now);
const seconds = async (page) => Number(/([0-9.]+) 秒/.exec(await page.text("timings-list"))[1]);

async function giveBack(page, gateway, amount) {
  gateway.lose(send);
  await page.submit();
  await page.waits(1);
  await page.openWaiting(amount);
  await page.choose("改一下");
  await page.offers(amount);
  gateway.heal();
}

test("an entry counts from the first tap until the device has it, however long sending takes", async (t) => {
  const { page, gateway } = await start(t);
  gateway.lose(send);
  await page.type("5");
  await sleep(1000);
  await page.pick("其他");
  await page.submit();
  await page.waits(1);
  const time = await seconds(page);
  assert.ok(time >= 1);
  await sleep(1000);
  gateway.heal();
  await page.reconnect();
  await page.says("已补上");
  await page.make("6");
  const before = await summary(page);
  assert.match(before, /计时 2 笔，失败 0 笔/);
  await page.open();
  assert.equal(await summary(page), before);
  assert.equal(await seconds(page), time);
});

test("typing a merchant first starts the clock and clears the previous receipt", async (t) => {
  const { page } = await start(t);
  await page.record("5");
  await page.shows("notice-actions", "撤销");
  await setClock(page, 1000);
  await page.setMerchant("Tea");
  assert.equal(await page.notice(), "");
  await setClock(page, 5000);
  await page.record("8", "外食");
  await page.listed("¥8");
  assert.match(await page.text("timings-list"), /4\.00 秒 · 今天 外食 Tea ¥8/);
});

test("the timing list follows the language and does not call yesterday today", async (t) => {
  const { page } = await start(t);
  await page.make("485");
  assert.match(await page.text("timings-list"), /今天 其他 ¥485/);
  await page.tap("#show-menu");
  await page.tap("#languages button", "English");
  await page.until(() => document.documentElement.lang === "en" && !document.getElementById("entry").disabled);
  assert.match(await page.text("timings-list"), /Today 其他 ¥485/);
  await page.passDay();
  await page.comeBack();
  await page.until(() => document.getElementById("timings-list").textContent.includes("Yesterday"));
});

test("a malformed timing sample cannot block the ledger or the entries waiting to be sent", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "7");
  await page.run(() => {
    const key = "nest-samples:a@example.test";
    const [sample] = JSON.parse(sessionStorage.getItem(key));
    sessionStorage.setItem(key, JSON.stringify([{ ...sample, seconds: "bad" }, sample]));
  });
  gateway.heal();
  await page.open();
  await page.listed("¥7");
  await page.waits(0);
  assert.equal(app.count(7), 1);
  assert.match(await summary(page), /计时 1 笔，失败 0 笔/);
});

test("an entry that was given up is a failure", async (t) => {
  const { page } = await startWithUnsent(t, "7");
  await page.openWaiting("¥7");
  await page.choose("不要了");
  await page.says("已放弃");
  assert.match(await summary(page), /计时 1 笔，失败 1 笔/);
});

test("an original that was recorded after all keeps its time beside a separate entry", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.loseAnswer(send);
  await setClock(page, 1000);
  await page.type("7");
  await setClock(page, 5000);
  await page.type("3");
  await page.pick("其他");
  await page.submit();
  await page.waits(1);
  const [original] = await page.waiting();
  gateway.heal();
  app.replaceLedger();
  await page.comeBack();
  await page.says("恢复或重建过");
  await page.choose("重新记一笔");
  await page.type("5");
  app.sql("UPDATE ledger SET epoch = ?", original.epoch);
  await page.comeBack();
  await page.hasRead(original.epoch);
  await page.submit();
  await page.says("改过的内容没有记上");
  await page.unlocked();
  await setClock(page, 20_000);
  await page.choose("另记一笔");
  await setClock(page, 22_000);
  await page.submit();
  await page.recorded("735");
  assert.match(await summary(page), /计时 2 笔，失败 0 笔/);
  const [recorded, separate] = await page.run(() =>
    [...document.querySelectorAll("#timings-list li")].map((row) => row.textContent));
  assert.match(recorded, /^4\.00 秒 .*¥73$/);
  assert.match(separate, /^2\.00 秒 .*¥735$/);
});

test("a correction stays on the clock, also after a reload", async (t) => {
  const { page, gateway } = await start(t);
  await page.type("9");
  await sleep(3000); // longer than what follows takes
  await page.erase(1);
  await page.type("6");
  await page.pick("其他");
  gateway.lose(send);
  await page.submit();
  await page.waits(1);
  const ledger = gateway.hold(get("/api/ledger"));
  await page.load();
  await ledger.arrived;
  await page.waits(1);
  await page.openWaiting("¥6");
  assert.doesNotMatch(await page.choices(), /改一下/);
  await ledger.release();
  await page.choose("改一下");
  await page.offers("¥6");
  gateway.heal();
  assert.ok(await page.run(() => document.getElementById("timings").hidden), "neither a success nor a failure yet");
  await page.submit();
  await page.recorded("6");
  assert.match(await summary(page), /计时 1 笔，失败 0 笔/);
  assert.ok((await seconds(page)) >= 3);
});

test("clearing needs no confirmation once the amount is erased and the form is blank", async (t) => {
  const { page } = await start(t);
  await page.make("1");
  await page.type("2");
  await page.erase(1);
  await clear(page);
  assert.ok(await page.run(() => document.getElementById("timings").hidden));
});

test("clearing empties an unsent entry, and the next one has its own clock", async (t) => {
  const { page } = await start(t);
  await page.make("1");
  await page.pick("外食");
  await sleep(2000);
  await page.goJournal();
  assert.match(await page.text("show-entry"), /继续记/);
  const before = await summary(page);
  await page.tap("#show-menu");
  await page.tap("#timings-summary");
  await page.tap("#timings-clear");
  assert.match(await page.text("decision-title"), /没记完/);
  await page.tap("#decision form button");
  assert.equal(await summary(page), before);
  assert.equal(await page.button(), "输入金额");
  await page.tap("#timings-clear");
  await page.tap("#proceed", "计时清零");
  const cleared = Date.now();
  await page.tap("#menu form button");
  assert.equal(await page.text("show-entry"), "＋ 记一笔");
  await page.goRecord();
  assert.equal(await page.button(), "输入金额，选分类");
  await page.record("3");
  await page.recorded("3");
  // Not counted from the cleared draft, two seconds earlier, however slow this is.
  assert.ok((await seconds(page)) < (Date.now() - cleared) / 1000 + 1);
  assert.match(await summary(page), /计时 1 笔/, "the earlier one is gone");
});

test("clearing keeps an entry that is being corrected and drops a draft set aside", async (t) => {
  const { page, gateway } = await start(t);
  await page.type("123");
  await page.pick("其他");
  await giveBack(page, gateway, "¥123");
  await page.addElsewhere(456);
  gateway.lose(send);
  await page.comeBack();
  await page.waits(1);
  await page.openWaiting("¥456");
  await page.choose("改一下");
  await page.offers("¥456");
  await clear(page);
  await page.tap("#proceed", "计时清零");
  assert.equal(await page.amount(), "¥123", "the one with a clock of its own comes back");
  assert.equal(await page.text("unsent"), "1 笔没记上");
  assert.match(await page.text("waiting"), /¥456/);
  await clear(page);
  assert.equal(await page.run(() => document.getElementById("decision").open), false);
  assert.equal(await page.amount(), "¥123");
});

test("clearing asks even when only the draft set aside would be lost", async (t) => {
  const { page, gateway } = await start(t);
  await page.make("1");
  gateway.lose(send);
  await page.record("51");
  await page.waits(1);
  await page.type("52");
  await page.openWaiting("¥51");
  await page.choose("改一下");
  await page.offers("¥51");
  gateway.heal();
  await page.tap("#show-menu");
  await page.tap("#timings-summary");
  await page.tap("#timings-clear");
  await page.tap("#proceed", "计时清零");
  await page.tap("#menu form button");
  await page.submit();
  await page.recorded("51");
  assert.equal(await page.button(), "输入金额，选分类");
  assert.match(await summary(page), /计时 1 笔/);
});

test("a draft set aside keeps its clock", async (t) => {
  const { page, gateway } = await start(t);
  gateway.lose(send);
  await page.addElsewhere(51);
  await page.comeBack();
  await page.waits(1);
  await page.type("52");
  await page.pick("其他");
  await sleep(2000);
  await page.openWaiting("¥51");
  await page.choose("改一下");
  await page.offers("¥51");
  gateway.heal();
  await page.submit();
  await page.recorded("51");
  await page.offers("¥52");
  await page.submit();
  await page.recorded("52");
  const times = [...(await page.text("timings-list")).matchAll(/([0-9.]+) 秒 · [^¥]*¥52/g)];
  assert.ok(Number(times[0][1]) >= 2);
});
