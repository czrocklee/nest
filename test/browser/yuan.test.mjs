// Recording in the ledger's currency and in other currencies.

import assert from "node:assert/strict";
import { test } from "node:test";

import { abandon, get, send } from "./gateway.mjs";
import { start } from "./harness.mjs";
import { daysBefore } from "../../web/entry.js";

const isRate = get("/api/exchange-rate");
const conversion = ({ amount, currency, original_amount, rate_micro }) => [amount, currency, original_amount, rate_micro];

async function openInEnglish(page) {
  await page.speaks("en");
  await page.open();
}

for (const balance of ["3,000元", "CN¥3,000.00"]) {
  test(`the entire unit, not a digit, is smaller in the month balance ${balance}`, async (t) => {
    const { app, page } = await start(t, { isOpen: false, baseCurrency: "CNY" });
    if (balance.startsWith("CN")) await openInEnglish(page);
    else await page.open();
    await page.look();
    async function checkBalance(expected) {
      await page.shows("hero-amount", expected);
      assert.equal(await page.text("hero-amount"), expected);
      const heights = await page.run(() => {
        const nodes = document.createTreeWalker(document.getElementById("hero-amount"), NodeFilter.SHOW_TEXT);
        const range = new Range();
        const heights = [];
        while (nodes.nextNode()) {
          const text = nodes.currentNode;
          for (let i = 0; i < text.length; ++i) {
            range.setStart(text, i);
            range.setEnd(text, i + 1);
            heights.push(range.getBoundingClientRect().height);
          }
        }
        return heights;
      });
      const digits = heights.filter((_, i) => /\d/.test(expected[i]));
      const unit = heights.filter((_, i) => /[CN¥元]/.test(expected[i]));
      assert.equal(new Set(digits).size, 1, `${expected}: digits ${digits}`);
      assert.ok(Math.max(...unit) < digits[0], `${expected}: ${heights}`);
    }
    await checkBalance(balance);
    app.record(600_000);
    await page.comeBack();
    await checkBalance(`−${balance}`);
  });
}

test("the shortcut changes yen to yuan, and the entry is recorded in yen", async (t) => {
  const { app, page, gateway } = await start(t);
  assert.equal(gateway.sent(isRate).length, 0);
  await page.shows("amount-unit", "¥");
  await page.tap("#currency");
  await page.type("86");
  await page.tap("#keypad button", ".");
  await page.type("5");
  await page.shows("amount-unit", "元");
  assert.equal(await page.amount(), "86.5元");
  await page.setMerchant("海底捞");
  await page.pick("外食");
  await page.offers("记 🍜 外食 海底捞 86.5元 ≈ ¥2,084");
  await page.submit();
  await page.says("已记：今天 外食 海底捞 86.5元（¥2,084）");
  await page.listed("¥2,084");
  assert.deepEqual(await page.list(), ["🍜 海底捞 外食 86.5元|我|¥2,084"]);
  assert.deepEqual(app.entries().map(conversion), [[2084, "CNY", 8650, 24_091_000]]);
  assert.equal(await page.text("spent"), `${Number(app.thisMonth.slice(5))}月花了 ¥2,084`);
});

test("the picker changes the quote and the shortcut back from yen", async (t) => {
  const { app, page } = await start(t);
  await page.resize(360, 640);
  assert.ok(await page.isVisible("currency-code"));
  assert.equal(await page.isDisabled("currency-code"), false);
  assert.deepEqual(
    await page.run(() => [...document.querySelectorAll("#currency-code option")].map((option) => option.value).sort()),
    ["CNY", "EUR", "GBP", "JPY", "USD"],
  );
  app.setRate("150");
  await page.chooseCurrency("USD");
  await page.type("1.25");
  await page.pick("外食");
  await page.offers("$1.25 ≈ ¥188");
  app.setRate("200");
  await page.chooseCurrency("GBP");
  await page.offers("£1.25 ≈ ¥250");
  await page.submit();
  await page.says("£1.25（¥250）");
  assert.deepEqual(app.entries().map(conversion), [[250, "GBP", 125, 200_000_000]]);
  await page.tap("#currency");
  assert.equal(await page.value("currency-code"), "JPY");
  await page.open();
  assert.equal(await page.amount(), "¥0");
  await page.tap("#currency");
  assert.equal(await page.amount(), "£0");
});

test("a burst of currency changes asks only for the final quote and keeps the cents", async (t) => {
  const { app, page, gateway } = await start(t, { baseCurrency: "USD" });
  app.setRate("0.14");
  await page.type("12.34");
  await page.pick("外食");
  const burst = (...codes) => page.run(async (codes) => {
    const picker = document.getElementById("currency-code");
    for (const code of codes) {
      picker.value = code;
      picker.dispatchEvent(new Event("change", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }, codes);
  await burst("EUR", "GBP", "JPY", "CNY");
  await page.offers("12.34元 ≈ $1.73");
  const currencies = gateway.sent(isRate).map(({ url }) => new URL(url, gateway.origin).searchParams.get("currency"));
  assert.deepEqual(currencies, ["CNY"]);

  await burst("JPY", "GBP", "EUR", "USD");
  await page.offers("$12.34");
  await gateway.idle();
  assert.equal(gateway.sent(isRate).length, 1);
});

test("changing the date while picking a currency asks for the new day's quote immediately", async (t) => {
  const { app, page } = await start(t);
  await page.type("10");
  const past = `${app.startMonth}-05`;
  const quotes = await page.run((past) => {
    const picker = document.getElementById("currency-code");
    picker.value = "CNY";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    const send = window.fetch;
    const quotes = [];
    window.fetch = (path, options) => {
      const url = new URL(path, location.href);
      if (url.pathname === "/api/exchange-rate") quotes.push(Object.fromEntries(url.searchParams));
      return send(path, options);
    };
    const date = document.getElementById("date");
    date.value = past;
    date.dispatchEvent(new Event("change", { bubbles: true }));
    window.fetch = send;
    return quotes;
  }, past);
  assert.deepEqual(quotes, [{ date: past, currency: "CNY" }]);
});

test("a late quote is kept without rebuilding the button for another currency", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.type("10");
  await page.pick("外食");
  app.setRate("150");
  const old = gateway.hold(isRate, { at: "answer" });
  await page.chooseCurrency("USD");
  await old.arrived;
  app.setRate("20");
  await page.chooseCurrency("CNY");
  await page.offers("10元 ≈ ¥200");
  await page.run(() => {
    window.amountShown = document.getElementById("submit").lastChild;
  });
  await old.release();
  await gateway.idle();
  assert.ok(await page.run(() => window.amountShown.isConnected), "the late USD quote rebuilt the CNY button");
  await page.chooseCurrency("USD");
  assert.match(await page.button(), /\$10\.00 ≈ ¥1,500/);
  await gateway.idle();
  assert.equal(gateway.sent(isRate).length, 2);
});

test("a euro ledger takes cents without a quote and converts whole yen to cents", async (t) => {
  const { app, page, gateway } = await start(t, { baseCurrency: "EUR" });
  assert.equal(await page.value("currency-code"), "EUR");
  await page.record("1.25");
  await page.says("€1.25");
  assert.equal(gateway.sent(isRate).length, 0);
  app.setRate("0.0061");
  await page.chooseCurrency("JPY");
  await page.type("2");
  await page.tap("#keypad button", "00");
  await page.pick("外食");
  await page.offers("¥200 ≈ €1.22");
  await page.submit();
  await page.says("¥200（€1.22）");
  assert.deepEqual(app.entries().map(conversion), [[122, "JPY", 200, 6100], [125, "EUR", null, null]]);
  await page.tap("#currency");
  assert.equal(await page.amount(), "€0");
  await page.tap("#currency");
  assert.equal(await page.amount(), "¥0");
});

test("the chosen currency belongs to this member and this ledger", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.chooseCurrency("USD");
  gateway.member = "b";
  await page.open();
  assert.equal(await page.amount(), "¥0");
  gateway.member = "a";
  await page.open();
  assert.equal(await page.amount(), "$0");
  app.replaceLedger();
  await page.comeBack();
  await page.until(() => document.getElementById("currency-code").value === "JPY");
  await page.tap("#currency");
  assert.equal(await page.amount(), "0元");
});

async function chooseInOtherTab(page, other, currency) {
  await page.run(() => {
    window.currencyReceived = false;
    window.addEventListener("storage", ({ key }) => {
      if (key?.startsWith("nest-currency:")) window.currencyReceived = true;
    });
  });
  await other.chooseCurrency(currency);
  await page.until(() => window.currencyReceived);
}

test("erasing the last digit shows the other tab's currency before typing again", async (t) => {
  const { page } = await start(t);
  const other = await page.secondTab();
  await other.open();
  await page.activate();
  await page.type("8");
  await chooseInOtherTab(page, other, "USD");
  assert.equal(await page.amount(), "¥8");
  await page.pressBackspace();
  assert.equal(await page.amount(), "$0");
  assert.equal(await page.value("currency-code"), "USD");
  await page.type("6");
  assert.equal(await page.amount(), "$6");
});

test("another tab changes the currency of an empty form, not an entry started with a category", async (t) => {
  const { page } = await start(t);
  const other = await page.secondTab();
  await other.open();
  await other.chooseCurrency("USD");
  await page.until(() => document.getElementById("currency-code").value === "USD");
  await other.run(() => localStorage.clear());
  await page.until(() => document.getElementById("currency-code").value === "JPY");

  await page.activate();
  await page.pick("外食");
  await chooseInOtherTab(page, other, "CNY");
  assert.equal(await page.amount(), "¥0");
  await page.type("12");
  await page.submit();
  await page.says("外食 ¥12");
  assert.equal(await page.amount(), "0元");
});

test("a failed currency write still remembers the local choice for the next entry", async (t) => {
  const { page } = await start(t);
  await page.run(() => {
    Storage.prototype.setItem = () => { throw new Error("no storage"); };
  });
  await page.chooseCurrency("CNY");
  await page.recordAndWait("1", "1元");
  assert.equal(await page.amount(), "0元");
});

test("a replacement ledger with a different base needs its own quote for the same day", async (t) => {
  const { app, page } = await start(t);
  app.setRate("150");
  await page.chooseCurrency("USD");
  await page.type("1.25");
  await page.pick("外食");
  await page.offers("$1.25 ≈ ¥188");
  app.replaceLedger("EUR");
  app.setRate("0.9");
  await page.comeBack();
  await page.offers("$1.25 ≈ €1.13");
  assert.equal(await page.value("currency-code"), "USD");
});

test("the next entry starts in yuan too, until one in yen or the next day", async (t) => {
  const { page } = await start(t);
  await page.tap("#currency");
  await page.recordAndWait("1", "1元");
  assert.equal(await page.amount(), "0元");
  await page.load();
  await page.unlocked();
  assert.equal(await page.amount(), "0元", "also after a reload");
  await page.tap("#currency");
  await page.recordAndWait("5", "¥5");
  assert.equal(await page.amount(), "¥0");
  await page.load();
  await page.unlocked();
  assert.equal(await page.amount(), "¥0");

  await page.tap("#currency");
  await page.recordAndWait("2", "2元");
  await page.loadTomorrow();
  await page.unlocked();
  assert.equal(await page.amount(), "¥0");
});

test("changing the currency keeps what was typed, and a double tap counts once", async (t) => {
  const { page } = await start(t);
  await page.type("300");
  await page.tap("#currency", null, 120);
  assert.equal(await page.amount(), "300元");
  await page.tap("#keypad button", ".");
  await page.type("5");
  await page.tap("#currency");
  assert.equal(await page.amount(), "¥300");
  await page.tap("#keypad button", "00");
  assert.equal(await page.amount(), "¥30,000");
});

test("while no rate can be had the entry waits, and is converted once there is one", async (t) => {
  const { app, page } = await start(t);
  app.setRate(null);
  await page.tap("#currency");
  await page.type("10");
  await page.pick("外食");
  assert.equal(await page.button(), "记 🍜 外食 10元");
  await page.submit();
  await page.waits(1);
  assert.match(await page.text("waiting"), /外食.*10元/);
  await page.says("页面打开时会自动重试");
  assert.doesNotMatch(await page.notice(), /连上后|断网/);
  await page.record("5");
  await page.waits(2);
  assert.equal(app.entries().length, 0);
  app.setRate("20");
  await page.reconnect();
  await page.waits(0);
  assert.deepEqual(app.entries().map(conversion).toSorted(), [
    [100, "CNY", 500, 20_000_000],
    [200, "CNY", 1000, 20_000_000],
  ]);
});

test("an out-of-range date stays editable without a quote or queued payment until it is valid", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.setToday(daysBefore(app.today, 1));
  await page.tap("#currency");
  await page.setDate(daysBefore(`${app.startMonth}-01`, 1));
  await page.type("5");
  await page.pick("其他");
  assert.ok(await page.isDisabled("submit"));
  assert.equal(await page.button(), "重新选日期");
  await page.setDate("");
  assert.ok(await page.isDisabled("submit"));
  await page.setDate(app.today);
  assert.ok(await page.isDisabled("submit"));
  assert.equal(await page.value("date"), app.today);
  await page.run(() => document.getElementById("submit").dispatchEvent(new Event("click")));
  await page.unlocked();
  assert.equal(gateway.sent(isRate).length, 0);
  assert.deepEqual(await page.waiting(), []);

  await page.setToday(app.today);
  await page.type("0");
  await page.offers("50元 ≈ ¥1,205");
  await page.submit();
  await page.listed("¥1,205");
  assert.equal(app.entries()[0].spent_on, app.today);
  assert.equal(gateway.sent(isRate).length, 1);
  assert.equal(gateway.sent(send).length, 1);
});

test("another day has a rate of its own", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.tap("#currency");
  await page.type("100");
  await page.pick("外食");
  await page.offers("≈ ¥2,409");
  app.setRate("20");
  const past = `${app.startMonth}-05`;
  await page.setDate(past);
  await page.offers("≈ ¥2,000");
  assert.deepEqual(
    gateway.sent(isRate).map(({ url }) => Object.fromEntries(new URL(url, gateway.origin).searchParams)),
    [{ date: app.today, currency: "CNY" }, { date: past, currency: "CNY" }],
  );
  await page.submit();
  await page.says("¥2,000");
  assert.deepEqual(app.entries().map(conversion), [[2000, "CNY", 10_000, 20_000_000]]);
});

test("editing a note across a currency conflict never turns typed yen into yuan", async (t) => {
  const { app, page } = await start(t);
  await page.make("120");
  await page.openEntry("¥120");
  await page.fill({ note: "note" });
  app.changeElsewhere(120, "amount=2409, currency='CNY', original_amount=10000, rate_date=spent_on, rate_micro=24091000");
  await page.tapEditor("保存");
  await page.statusSays("刚被改过");
  await page.tapEditor("用我填的覆盖 · ¥120");
  await page.closed();
  assert.deepEqual(app.entries().map(conversion), [[120, "JPY", null, null]]);
});

test("a refund entered over a conflicting expense retains its sign", async (t) => {
  const { app, page } = await start(t);
  app.record(-125);
  await page.comeBack();
  await page.openEntry("−¥125");
  await page.fill({ amount: "90" });
  app.changeElsewhere(-125, "amount=125");
  await page.tapEditor("保存");
  await page.statusSays("刚被改过");
  await page.tapEditor("用我填的覆盖 · −¥90");
  await page.closed();
  assert.equal(app.count(-90), 1);
});

async function arrowThroughCurrencies(page, from, ...targets) {
  const codes = await page.run(() => {
    const picker = document.getElementById("currency-code");
    picker.focus();
    return [...picker.options].map((option) => option.value);
  });
  assert.equal(await page.value("currency-code"), from);
  for (const target of targets) {
    const moves = codes.indexOf(target) - codes.indexOf(from);
    const arrow = moves < 0 ? "\uE013" : "\uE015";
    await page.pressKeys(arrow.repeat(Math.abs(moves)));
    assert.equal(await page.value("currency-code"), target);
    from = target;
  }
}

test("the physical keyboard can select currencies and type an amount without a tap", async (t) => {
  const { page } = await start(t);
  await arrowThroughCurrencies(page, "JPY", "EUR");
  await page.pressKeys("1.23");
  await page.pressBackspace();
  await page.pressKeys("5");
  assert.equal(await page.amount(), "€1.25");
  await page.tap("#merchant");
  await page.pressKeys("711");
  assert.equal(await page.value("merchant"), "711");
  assert.equal(await page.amount(), "€1.25");
});

test("passing through yen with the arrow keys keeps the cents", async (t) => {
  const { app, page } = await start(t, { baseCurrency: "USD" });
  app.setRate("0.14");
  await page.type("12.34");
  assert.equal(await page.amount(), "$12.34");
  await arrowThroughCurrencies(page, "USD", "JPY", "CNY");
  assert.equal(await page.amount(), "12.34元");
  await page.pick("外食");
  await page.offers("12.34元 ≈ $1.73");
  await page.submit();
  await page.says("已记");
  assert.deepEqual(app.entries().map(conversion), [[173, "CNY", 1234, 140_000]]);
});

test("the physical keyboard cannot silently skip punctuation on the main keypad", async (t) => {
  const { app, page, gateway } = await start(t);
  await page.tap("#currency");
  await page.pick("其他");
  await page.pressKeys("1,50");
  assert.equal(await page.amount(), "1,元");
  assert.equal(await page.button(), "请按 ⌫ 删掉分隔符");
  assert.ok(await page.isDisabled("submit"));
  assert.equal(gateway.sent(send).length, 0);
  await page.pressBackspace();
  await page.pressKeys(".50");
  await page.submit();
  await page.listed("¥36");
  assert.deepEqual(app.entries().map(conversion), [[36, "CNY", 150, 24_091_000]]);

  await page.tap("#currency");
  await page.pick("其他");
  await page.pressKeys("1.50");
  assert.equal(await page.amount(), "¥1.");
  assert.ok(await page.isDisabled("submit"));
});

test("a decimal comma typed or inserted is never dropped from the amount", async (t) => {
  const { app, page } = await start(t);
  await page.tap("#currency");
  await page.record("3");
  await page.listed("3元");
  await page.openEntry("3元");
  await page.tap("#editor-amount");
  await page.run(() => document.getElementById("editor-amount").select());
  await page.pressKeys("1,50");
  const invalid = () => page.run(() => [document.getElementById("editor-amount").value, document.getElementById("editor-save").disabled]);
  assert.deepEqual(await invalid(), ["1,50", true]);
  for (const type of ["insertFromPaste", "insertFromDrop", "insertReplacementText", "insertCompositionText"]) {
    await page.run((inputType) => {
      const field = document.getElementById("editor-amount");
      field.value = "１，５０";
      field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
    }, type);
    assert.deepEqual(await invalid(), ["１，５０", true], type);
  }
  await page.run(() => document.getElementById("editor-amount").select());
  await page.pressKeys("1.50");
  await page.tapEditor("保存");
  await page.closed();
  assert.deepEqual(app.entries().map(conversion), [[36, "CNY", 150, 24_091_000]]);
});

test("the dialog changes the sum in yuan, and other changes keep the rate", async (t) => {
  const { app, page } = await start(t);
  await page.tap("#currency");
  await page.record("100", "外食");
  await page.listed("¥2,409");
  app.sql("UPDATE expense SET rate_micro = 20000000, amount = 2000");
  await page.comeBack();
  await page.openEntry("¥2,000");
  assert.match(await page.text("editor-summary"), /¥2,000（100元）/);
  assert.equal(await page.text("editor-unit"), "人民币");
  assert.equal(await page.value("editor-amount"), "100");
  await page.fill({ note: "n" });
  await page.tapEditor("保存");
  await page.closed();
  await page.listed("外食 100元 n");
  assert.deepEqual(app.entries().map(conversion), [[2000, "CNY", 10_000, 20_000_000]]);

  await page.openEntry("¥2,000");
  await page.fill({ amount: "50.5" });
  await page.tapEditor("保存");
  await page.closed();
  await page.toastSays("已改：");
  await page.toastSays("¥1,217（50.5元）");
  assert.deepEqual(app.entries().map(conversion), [[1217, "CNY", 5050, 24_091_000]]);

  // A refund is in the currency of the entry.
  await page.tap("#currency"); // whatever the form was in
  await page.refund("¥1,217");
  await page.offers("记 🍜 外食 −50.5元 ≈ −¥1,217");
  assert.equal(await page.amount(), "−50.5元");
});

test("a waiting entry in yuan comes back in yuan", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.lose(send);
  await page.tap("#currency");
  await page.record("7", "外食");
  await page.waits(1);
  await page.tap("#currency"); // and in yen from now on
  const held = gateway.hold(abandon);
  await page.openWaiting("7元");
  await page.choose("改一下");
  await held.release();
  await page.offers("7元");
  gateway.heal();
  await page.submit();
  await page.says("已记：今天 外食 7元（¥169）");
  assert.equal(app.count(169), 1);
});

for (const [width, height] of [[390, 844], [320, 568]]) {
  const name = `a back-dated refund stays legible in English at ${width}px`;
  test(name, checkRefund);
  test(`${name} with a wide font`, (t) => checkRefund(t, true));

  async function checkRefund(t, wide = false) {
    const { app, page, gateway } = await start(t, { isOpen: false });
    app.record(1280);
    await page.resize(width, height);
    await openInEnglish(page);
    if (wide) {
      // Narrow system fonts such as Inter can hide how much space the date and refund label take.
      await page.run(() => {
        document.getElementById("figures").style.fontFamily = '"DejaVu Sans", Verdana, sans-serif';
      });
    }
    const keypad = () => page.run(() => document.getElementById("keypad").getBoundingClientRect().top + scrollY);
    const top = await keypad();
    await page.refund("¥1,280");
    await page.tap("#show-days");
    await page.tap("#days button", "2 days ago");
    assert.equal(await page.mark(), "Refund ✕");
    assert.equal(await page.text("show-days"), "2 days ago ▾");

    async function checkAmount(expected, minimum) {
      assert.equal(await page.amount(), expected);
      assert.equal(await keypad(), top);
      const { size, clipped } = await page.run(() => ({
        size: parseFloat(getComputedStyle(document.getElementById("digits")).fontSize),
        clipped: ["figures", "show-days", "mark", "currency-code", "currency", "amount"].filter((id) => {
          const e = document.getElementById(id);
          return !isShown(e) || e.scrollWidth > e.clientWidth || e.scrollHeight > e.clientHeight;
        }),
      }));
      assert.ok(size >= minimum, `${expected} at ${size}px`);
      assert.deepEqual(clipped, [], expected);
    }
    const common = width === 390 ? 26 : 21;
    await checkAmount("−¥1,280", 28);
    await page.tap("#key-00");
    await checkAmount("−¥128,000", common);
    await page.erase(4);
    await page.chooseCurrency("USD");
    await page.type("34.50");
    await checkAmount("−$1,234.50", common);
    await page.erase(7);
    app.setRate("20");
    await page.chooseCurrency("CNY");
    await page.type("499999.99");
    await page.shows("amount-unit", "CN¥");
    await checkAmount("−CN¥499,999.99", 16);
    if (width === 320) {
      gateway.refuse(send, 400, "invalid_input");
      await page.submit();
      await page.says("Not recorded:");
      await page.choose("Correct");
      await page.shows("mark", "Unrecorded ✕");
      await checkAmount("−CN¥499,999.99", 16);
    }
    await page.tap("#currency");
    assert.equal(await page.amount(), "−¥499,999");
  }
}

test("the longest amounts fit on a narrow phone and move no button", async (t) => {
  const { page } = await start(t);
  await page.resize(320, 568);
  const places = () =>
    page.run(() =>
      [...document.querySelectorAll("#keypad button, #submit, #show-days")].map((e) => {
        const { x, y, width, height } = e.getBoundingClientRect();
        return [x, y, width, height].map(Math.round).join();
      }),
    );
  const before = await places();
  await page.tap("#currency");
  await page.type("499999"); // more yen than the ledger takes
  await page.until(() => document.getElementById("submit").textContent === "金额太大，选分类");
  await page.erase(6);
  await page.type("414999");
  await page.tap("#keypad button", ".");
  await page.type("99");
  await page.pick("超市日用");
  await page.offers("414,999.99元 ≈ ¥9,997,765");
  assert.equal(await page.amount(), "414,999.99元");
  assert.deepEqual(await places(), before);
  assert.deepEqual(
    await page.run(() =>
      ["amount", "submit"].filter((id) => {
        const element = document.getElementById(id);
        return element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight;
      }),
    ),
    [],
  );
});

test("a page left open overnight goes back to yen, but not in the middle of an amount", async (t) => {
  for (const act of [(page) => page.comeBack(), (page) => page.type("8")]) {
    const { page } = await start(t);
    await page.tap("#currency");
    await page.passDay();
    await act(page);
    await page.shows("amount-unit", "¥");
  }

  const { page } = await start(t);
  await page.tap("#currency");
  await page.type("8");
  await page.passDay();
  await page.comeBack();
  await page.type("6");
  assert.equal(await page.amount(), "86元");
});

test("a blank form forgets yesterday's yuan before a category, merchant or date starts an entry", async (t) => {
  const { app, page } = await start(t);
  for (const begin of [() => page.pick("外食"), () => page.setMerchant("Tea"), () => page.setDate(`${app.lastMonth}-20`)]) {
    await page.setToday(daysBefore(app.today, 1));
    await page.chooseCurrency("CNY");
    assert.equal(await page.amount(), "0元");
    await page.setToday(app.today);
    await begin();
    assert.equal(await page.amount(), "¥0");
    await page.open();
  }
});

test("a category alone keeps yesterday's yen until the next entry", async (t) => {
  const { app, page } = await start(t, { baseCurrency: "USD" });
  app.setRate("0.0065");
  const yesterday = daysBefore(app.today, 1);
  await page.setToday(yesterday);
  await page.chooseCurrency("JPY");
  await page.pick("外食");
  await page.setToday(app.today);
  await page.type("1280");
  assert.equal(await page.amount(), "¥1,280");
  await page.submit();
  await page.says("已记");
  const [entry] = app.entries();
  assert.equal(entry.spent_on, yesterday);
  assert.deepEqual(conversion(entry), [832, "JPY", 1280, 6500]);
  assert.equal(await page.amount(), "$0");
});

test("only the member changes the currency of the next entries, not a refund", async (t) => {
  const { page } = await start(t);
  await page.tap("#currency");
  await page.record("10", "外食");
  await page.listed("¥241");
  await page.tap("#currency");
  await page.refund("¥241");
  assert.equal(await page.amount(), "−10元");
  await page.submit();
  await page.says("已记");
  assert.equal(await page.amount(), "¥0");
});

async function startWithProvisionalQuote(t) {
  const { app, page, gateway } = await start(t);
  app.record(2000);
  app.sql("UPDATE expense SET currency='CNY', original_amount=10000, rate_micro=20000000, rate_date=date(spent_on,'-1 day')");
  app.setRate(null);
  await page.tap("#currency");
  await page.type("100");
  await page.pick("其他");
  await page.offers("≈ ¥2,000");
  return { app, page, gateway };
}

test("a provisional quote stays visible during a refresh and after a failed one", async (t) => {
  const { app, page, gateway } = await startWithProvisionalQuote(t);
  const held = gateway.hold(isRate);
  await page.run(() => {
    const now = Date.now;
    Date.now = () => now() + 61_000;
  });
  await page.type("0");
  await held.arrived;
  assert.match(await page.button(), /≈ ¥20,000/);
  await held.release();
  await gateway.idle();
  gateway.lose(isRate);
  await gateway.asks(isRate, () => page.comeBack());
  await gateway.idle();
  await page.erase(1);
  assert.match(await page.button(), /≈ ¥2,000/);
  gateway.heal();
  app.setRate("24.091");
  await page.reconnect();
  await page.offers("≈ ¥2,409");
});

test("a return to the page replaces a provisional quote once today's is available", async (t) => {
  const { app, page, gateway } = await startWithProvisionalQuote(t);
  app.setRate("24.091");
  await page.comeBack();
  await page.offers("≈ ¥2,409");
  assert.equal(gateway.sent(isRate).length, 2);
  await page.submit();
  await page.listed("¥2,409");
  assert.equal(app.count(2409), 1);
});

test("while the rate service is away the latest rate of an entry will do", async (t) => {
  const { app, page } = await start(t);
  const yesterday = daysBefore(app.today, 1);
  await page.tap("#currency");
  await page.setDate(yesterday);
  await page.record("100", "外食");
  await page.says("（¥2,409）");
  app.setRate(null);
  await page.setDate(app.today);
  await page.record("10", "外食");
  await page.says("已记：今天 外食 10元（¥241）");
  assert.equal(app.entries()[0].rate_date, yesterday);
});
