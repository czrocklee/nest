// The page in another language than the one the other tests compare.

import assert from "node:assert/strict";
import { test } from "node:test";

import { shiftMonth } from "../../web/entry.js";
import { send } from "./gateway.mjs";
import { start } from "./harness.mjs";

// The names in the ledger stay as they are, so these are none of its words.
async function startIn(t, languages, { hasLedger = true } = {}) {
  const started = await start(t, { isOpen: false, hasLedger });
  started.app.sql("UPDATE category SET name = 'Kind ' || id");
  await started.page.speaks(...languages);
  await (hasLedger ? started.page.open() : started.page.load());
  return started;
}

// All that is in the document, on show or not, for the eye or the ear.
const readAll = (page) =>
  page.run(() =>
    [...document.body.querySelectorAll("*")]
      .filter((e) => e.closest("#languages") === null)
      .flatMap((e) => [
        ...[...e.childNodes].filter(({ nodeType }) => nodeType === Node.TEXT_NODE).map(({ data }) => data),
        e.getAttribute("aria-label"),
        e.placeholder,
      ])
      .filter((text) => text?.trim())
      .join("\n"),
  );

// What stands out of the screen, or out of its button.
const findClipped = (page) =>
  page.run(() => {
    const within = document.querySelector("dialog[open]") ?? document.body;
    return [...within.querySelectorAll("button, h2, p, label, input, dt, dd, strong")]
      .filter(isShown)
      .filter((e) => e.closest("#recent, #categories") === null) // which may cut names off
      .filter((e) => {
        const { left, right } = e.getBoundingClientRect();
        return left < 0 || right > innerWidth || (!e.matches("input") && e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0);
      })
      .map((e) => `${e.id || e.tagName} ${e.textContent}`);
  });

async function check(page, where) {
  assert.doesNotMatch(await readAll(page), /\p{Script=Han}|[，。：（）]|undefined|NaN/u, where);
  assert.deepEqual(await findClipped(page), [], where);
}

test("a device in English gets all of the page in English, and it fits a small phone", async (t) => {
  const { app, page, gateway } = await startIn(t, ["en-US", "zh-CN"]);
  await page.resize(360, 640);
  assert.equal(await page.run(() => document.documentElement.lang), "en");
  assert.equal(await page.button(), "Enter an amount · Pick a category");
  await check(page, "the empty form");

  await page.type("1280");
  await page.pick("Kind 1");
  await page.setMerchant("711");
  assert.equal(await page.button(), "Record 🛒 Kind 1 711 ¥1,280");
  await page.submit();
  await page.until(() => /^Recorded: Today Kind 1 711 ¥1,280 · [\d.]+ s$/.test(document.getElementById("notice-text").textContent));
  await check(page, "a recorded entry");

  app.record(860, { category: "Kind 3", merchant: "Saizeriya", minutes: 4 });
  app.sql("INSERT INTO bill (category_id, merchant, amount) VALUES (6, 'Swimming', 11000), (9, 'Power', NULL)");
  await page.type("860");
  await page.pick("Kind 3");
  await page.submit();
  await page.tap("#checks button", "Check 1 pair · ¥860");
  await page.shows("compare", "B recorded ¥860 4 min before you. Both count towards the balance.");
  await page.shows("compare", "Saizeriya");
  await check(page, "the same amount twice");
  await page.tap("#compare button", "Keep both");
  await page.tap("#show-days");
  await check(page, "the days");
  await page.tap("#days button", "Today");
  await page.tap("#categories button", "More");
  await check(page, "the other categories");
  await page.tap("#categories button", "Manage");
  await page.until(() => document.querySelectorAll("#catalog-list button").length > 0);
  await page.setCategory("Cats", "🐈🐈");
  await check(page, "the categories");
  await page.tapCatalog("Close");
  await page.tap("#proceed", "Discard");

  await page.tapBill("Record ¥11,000");
  await page.listed("Swimming");
  await page.tapBill("Enter amount");
  await check(page, "a started bill");
  await page.tap("#mark");
  await page.tapBill("Power");
  await check(page, "a bill");
  await page.tapReminder("Not this month");
  const month = new Date(app.today).toLocaleDateString("en", { month: "short", year: "numeric", timeZone: "UTC" });
  await page.toastSays(`Skipped for ${month}: Kind 9 Power`);
  await page.openEntry("Saizeriya");
  await check(page, "an entry");
  await page.tapEditor("Record a refund");
  await page.closed();
  await check(page, "a refund");
  await page.tap("#mark");

  await page.look();
  await page.tap("#spending summary");
  await check(page, "the overview");
  await page.tap("#spending .part");
  await check(page, "the entries of a merchant");
  await page.openSearch();
  await page.shows("search-status", "entry notes, monthly notes and events");
  await check(page, "the empty search");
  await page.searchFor("nowhere");
  await page.shows("search-status", "Nothing found");
  await check(page, "a search without a result");
  await page.searchFor("kind");
  await page.until(() => document.querySelectorAll("#found .item").length > 0);
  await check(page, "a search");
  await page.tap("#close-search");
  await page.openHistory();
  await page.until(() => document.querySelectorAll("#changes .change").length > 0);
  await page.tap("#history-recording");
  await page.until(() => document.querySelectorAll("#changes .change").length > 3);
  await check(page, "the changes");
  await page.tap("#close-history");
  await page.tap("#show-budget");
  await page.until(() => document.querySelectorAll("#budget-changes button").length > 0);
  await page.tap("#budget-changes button");
  await page.setBudget(app.startMonth, "120000");
  await page.tap("#budget-submit");
  await page.until(() => document.getElementById("budget-submit").textContent === "Change to ¥120,000");
  await page.shows("budget-preview", "monthly budget change: +¥20,000");
  await page.shows("budget-preview", "Balance change as of");
  await check(page, "the budget");
  await page.tap("#budget-close");
  await check(page, "discarding a budget preview");
  await page.tap("#proceed", "Discard");
  await page.openAdjustment();
  await check(page, "an adjustment");
  await page.tapAdjustment("Close");
  await page.tap("#previous-month");
  await page.until(() => !document.getElementById("this-month").hidden);
  await check(page, "a past month");

  gateway.refuse(send, 400, "invalid_input");
  await page.record("77", "Kind 2");
  await page.says(
    "Not recorded: Today Kind 2 ¥77. The server didn’t accept this entry. Check the amount, date, category and event",
  );
  await check(page, "a refused entry");
  await page.choose("Leave it");
  gateway.heal();
  gateway.lose(send);
  await page.record("78", "Kind 2");
  await page.until(() => document.getElementById("unsent").textContent === "1 not recorded");
  await page.openWaiting("¥78");
  await page.says("Nest will retry while the page is open without recording it twice");
  await check(page, "a waiting entry");
});

test("the first question is in English too", async (t) => {
  const { app, page } = await startIn(t, ["en"], { hasLedger: false });
  await page.resize(360, 640);
  await page.until(() => isShown(document.getElementById("setup")));
  await check(page, "the setup");
  await page.chooseStart(shiftMonth(app.thisMonth, 1));
  await page.chooseBase("GBP");
  await page.setFirstBudget("1500.75");
  assert.match(await page.text("setup-submit"), /^Start [A-Z][a-z]{2} \d{4}, £1,500\.75 a month$/);
  await check(page, "the setup of a later month");
});

test("switching languages warns before discarding a draft and can be cancelled", async (t) => {
  const { page } = await startIn(t, ["en"]);
  await page.resize(320, 640);
  await page.type("840");
  await page.tap("#show-menu");
  await page.tap("#languages button", "中文");
  await page.shows("decision-title", "You’ll lose unfinished entries");
  assert.deepEqual(await findClipped(page), []);
  await page.tap("#decline", "Keep editing");
  await page.pressEscape();
  assert.equal(await page.amount(), "¥840");
  await page.tap("#show-menu");
  await page.tap("#languages button", "中文");
  await page.tap("#proceed", "中文");
  await page.until(() => document.documentElement.lang === "zh-CN" && !document.getElementById("entry").disabled);
  assert.equal(await page.amount(), "¥0");
});

test("a failed language save does not reload away the draft", async (t) => {
  const { page } = await startIn(t, ["en"]);
  await page.type("840");
  await page.run(() => {
    const put = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "nest-language") throw new DOMException("Full", "QuotaExceededError");
      put.call(this, key, value);
    };
  });
  await page.tap("#show-menu");
  await page.tap("#languages button", "中文");
  await page.tap("#proceed", "中文");
  await page.toastSays("Couldn’t save the language");
  assert.equal(await page.amount(), "¥840");
});

test("the language can be changed on the device, and stays", async (t) => {
  const { page } = await startIn(t, ["zh-CN", "en"]);
  assert.equal(await page.button(), "输入金额，选分类");
  await page.tap("#show-menu");
  await page.tap("#languages button", "English");
  await page.until(() => document.documentElement.lang === "en" && !document.getElementById("entry").disabled);
  assert.equal(await page.button(), "Enter an amount · Pick a category");
  await page.open();
  assert.equal(await page.run(() => document.documentElement.lang), "en");
  await page.tap("#show-menu");
  await page.tap("#languages button", "中文");
  await page.until(() => document.documentElement.lang === "zh-CN" && !document.getElementById("entry").disabled);
  assert.equal(await page.button(), "输入金额，选分类");
});
