import assert from "node:assert/strict";
import { test } from "node:test";

import "./chinese.mjs";
import {
  amountOf,
  classifyAbandon,
  classifyChange,
  classifyReply,
  configureLedger,
  convertDigits,
  daysBefore,
  describeBalance,
  describeSum,
  digitsOf,
  entered,
  findMerchants,
  freezeRequest,
  groupDigits,
  groupSpending,
  isPartOf,
  isSameContent,
  isSameMerchant,
  monthWithin,
  multiLine,
  parseAmount,
  parseBudget,
  pressKey,
  regroup,
  shiftMonth,
  summarizeSamples,
  ledgerDay,
  total,
  toBase,
  money,
} from "../../web/entry.js";
import { weekdayOf } from "../../web/text.js";

const kRequestId = "6f1d0c1e-7f0a-4c6e-9d55-0123456789ab";
const kEventId = "62a92b01-aca3-452a-ac75-000000000001";
const request = { requestId: kRequestId, amount: 1280, currency: "JPY", categoryId: 1, spentOn: "2027-01-31", merchant: "a" };
const stored = {
  ...request,
  id: 1,
  version: 1,
  merchant: "A",
  eventId: null,
  currency: "JPY",
  originalAmount: null,
  modified: false,
  createdByName: "A",
  deletedAt: null,
};
const inYuan = { currency: "CNY", amount: 2084, originalAmount: 1280 };
const type = (keys, currency) => keys.reduce((digits, key) => pressKey(digits, key, currency), "");
const json = (status, body) => ({ status, body });
const error = (status, code) => json(status, { error: { code, message: "" } });

test("the server's time zone defines midnight independently of the base currency", (t) => {
  t.after(() => configureLedger({}));
  configureLedger({ baseCurrency: "USD", timeZone: "UTC" });
  assert.equal(ledgerDay(new Date("2027-01-31T15:00:00Z")), "2027-01-31");
  configureLedger({ baseCurrency: "USD", timeZone: "Asia/Tokyo" });
  assert.equal(ledgerDay(new Date("2027-01-31T14:59:59Z")), "2027-01-31");
  assert.equal(ledgerDay(new Date("2027-01-31T15:00:00Z")), "2027-02-01");
});

test("months shift across years", () => {
  assert.equal(shiftMonth("2027-01", -1), "2026-12");
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.equal(shiftMonth("2026-10", 0), "2026-10");
});

test("days are counted back across months and leap years", () => {
  assert.equal(daysBefore("2027-01-01", 1), "2026-12-31");
  assert.equal(daysBefore("2028-03-01", 2), "2028-02-28");
  assert.equal(daysBefore("2027-01-31", 0), "2027-01-31");
  assert.equal(weekdayOf("2027-01-31"), "周日");
  assert.equal(weekdayOf("2027-02-01"), "周一");
});

test("keypad digits stay a positive amount within the limit", () => {
  assert.equal(type(["0", "00", "1", "2", "00", "back", "8"]), "1208");
  assert.equal(type(["back"]), "");
  assert.equal(type(["1", "00", "00", "00", "0"]), "10000000");
  assert.equal(type(["1", "00", "00", "00", "1"]), "1000000");
});

test("for yuan 00 is the point, with two digits after it and a limit of its own", () => {
  assert.equal(type(["8", "6", "00", "5", "00", "0", "9"], "CNY"), "86.50");
  assert.equal(type(["00", "5"], "CNY"), "0.5");
  assert.equal(type(["0", "0", "7", "00", "back"], "CNY"), "7", "a zero before it does not count");
  assert.equal(type(["0", "0"], "CNY"), "0");
  assert.equal(type(["5", "0", "0", "0", "0", "0", "1", "00", "1"], "CNY"), "500000.");
  assert.equal(amountOf({ digits: "86.55", isRefund: false, currency: "CNY" }), 8655);
  assert.equal(amountOf({ digits: "1.1", isRefund: true, currency: "CNY" }), -110);
  assert.equal(amountOf({ digits: "0.", isRefund: false, currency: "CNY" }), 0);
  assert.equal(amountOf({ digits: "300", isRefund: true, currency: "JPY" }), -300);
  assert.equal(digitsOf(-8655, "CNY"), "86.55");
  assert.equal(digitsOf(8600, "CNY"), "86");
  assert.equal(digitsOf(-300, "JPY"), "300");
  assert.deepEqual(["", "1234", "1234.", "1234.50", "0.05"].map(groupDigits), ["0", "1,234", "1,234.", "1,234.50", "0.05"]);
});

test("a typed amount is grouped with the cursor after the same digit", () => {
  const type = (marked) => {
    const grouped = regroup(marked.replace("|", ""), marked.indexOf("|"));
    return grouped && `${grouped.text.slice(0, grouped.cursor)}|${grouped.text.slice(grouped.cursor)}`;
  };
  const kCases = {
    "|": null,
    "300|": "300|",
    "3000|": "3,000|",
    "300,0000|": "3,000,000|",
    "12|,345": "12|,345",
    "129|,345": "129|,345",
    "1299|,345": "1,299|,345",
    "9|1,234": "9|1,234",
    "1,|34": "1|34",
    "1|280": "1|,280",
    "1,28|": "128|",
    "1234.|": "1,234.|",
    "1234.5|0": "1,234.5|0",
    "0.05|": "0.05|",
    "１２８０|": "1,280|",
    "12345678901234567890|": "12,345,678,901,234,567,890|",
    "¥1280|": null,
    "0300|": null,
    "30万|": null,
    "-1280|": null,
  };

  for (const [before, after] of Object.entries(kCases)) {
    assert.equal(type(before), after, before);
  }
});

test("digits typed before the currency was changed stay as far as they fit", () => {
  const cases = [
    ["300", "CNY", "300"],
    ["500001", "CNY", ""],
    ["86.5", "JPY", "86"],
    ["0.5", "JPY", ""],
    ["0", "JPY", ""],
    ["", "JPY", ""],
  ];
  assert.deepEqual(cases.map(([digits, currency]) => convertDigits(digits, currency)), cases.map(([, , after]) => after));
});

test("yuan are converted as the server does", () => {
  const cases = [
    [8650, 24_091_000, 2084],
    [-8650, 24_091_000, -2084],
    [1000, 20_050_000, 201],
    [-1000, 20_050_000, -201],
    [1000, 20_049_900, 200],
    [1, 24_091_000, 1],
    [-1, 24_091_000, -1],
    [50_000_000, 999_999_999, 500_000_000],
  ];
  assert.deepEqual(cases.map(([fen, rate]) => toBase(fen, rate, "CNY")), cases.map(([, , amount]) => amount));
  assert.equal(entered({ amount: -865_005, currency: "CNY" }), "−8,650.05元");
  assert.equal(entered({ amount: 8650, currency: "CNY" }), "86.5元");
  assert.equal(entered({ amount: 8650 }), "¥8,650");
});

test("a decimal ledger uses minor units for limits, conversion, display and waiting entries", (t) => {
  t.after(() => configureLedger({}));
  configureLedger({ baseCurrency: "USD" });
  assert.equal(parseBudget("1,234.50"), 123450);
  assert.equal(parseBudget("0.00"), 0);
  assert.equal(parseAmount("100000.01"), null);
  assert.equal(parseAmount("€12.50"), null);
  assert.equal(parseAmount("£12.50", undefined, "GBP"), 1250);
  assert.equal(money(123450), "$1,234.50");
  assert.equal(money(-25, "GBP"), "−£0.25");
  assert.equal(money(Number.MAX_SAFE_INTEGER, "EUR"), "€90,071,992,547,409.91");
  assert.equal(toBase(-1, 15_000, "JPY"), -2);
  assert.equal(toBase(5, 900_000, "EUR"), 5);
  assert.equal(toBase(1, 1, "GBP"), 1);
  const frozen = freezeRequest({ digits: "9.90", merchant: "", categoryId: 1 }, { requestId: kRequestId });
  configureLedger({ baseCurrency: "EUR" });
  assert.equal(entered(JSON.parse(frozen.body)), "$9.90");
  const saved = { ...stored, amount: 990, currency: "USD" };
  assert.equal(classifyReply(json(201, saved), kRequestId, frozen.baseCurrency), "confirmed");
  assert.equal(classifyReply(json(201, saved), kRequestId), "unknown");
});

test("a frozen request holds the signed amount, the date and no empty merchant", () => {
  const context = { member: "a@example.test", epoch: "e", requestId: kRequestId };
  const draft = { digits: "480", isRefund: true, categoryId: 1, merchant: "  ", spentOn: "2027-01-31" };
  const request = freezeRequest(draft, context);
  assert.deepEqual(JSON.parse(request.body), {
    requestId: kRequestId,
    amount: -480,
    currency: "JPY",
    categoryId: 1,
    spentOn: "2027-01-31",
  });
  assert.equal(JSON.parse(freezeRequest({ ...draft, merchant: " 711 " }, context).body).merchant, "711");
  const { amount, currency } = JSON.parse(freezeRequest({ ...draft, digits: "4.8", currency: "CNY" }, context).body);
  assert.deepEqual([amount, currency], [-480, "CNY"]);
});

test("a waiting entry freezes its link, while bills and unlinked entries omit it", () => {
  const context = { member: "a@example.test", epoch: "e", requestId: kRequestId };
  const draft = { digits: "480", categoryId: 1, merchant: "", spentOn: "2027-01-31", eventId: kEventId };
  const frozen = freezeRequest(draft, context);
  const payment = freezeRequest({ ...draft, billId: 3 }, context);
  draft.eventId = null;
  assert.equal(JSON.parse(frozen.body).eventId, kEventId);
  assert.ok(!("eventId" in JSON.parse(payment.body)));
  assert.ok(!("eventId" in JSON.parse(freezeRequest(draft, context).body)));
});

test("only a matching JSON 200 or 201 confirms an entry", () => {
  const classify = (reply) => classifyReply(reply, kRequestId);
  assert.equal(classify(json(201, stored)), "confirmed");
  assert.equal(classify(json(200, stored)), "confirmed");
  assert.equal(classify(json(200, { ...stored, requestId: "other" })), "unknown");
  assert.equal(classify({ status: 200, body: null }), "unknown");
  assert.equal(classify(json(200, null)), "unknown");
});

test("only a definite answer from Nest counts as not written", () => {
  const classify = (reply) => classifyReply(reply, kRequestId);
  assert.equal(classify(error(400, "invalid_input")), "rejected");
  assert.equal(classify(error(403, "forbidden")), "rejected");
  assert.equal(classify(error(409, "ledger_not_started")), "rejected");
  assert.equal(classify(error(409, "member_mismatch")), "member");
  assert.equal(classify(error(409, "ledger_restored")), "restored");
  assert.equal(classify(error(409, "request_abandoned")), "abandoned");
  assert.equal(classify(error(503, "unavailable")), "unwritten");
  assert.equal(classify({ status: 401, body: null }), "signin");

  for (const reply of [
    { status: 0, body: null },
    { status: 403, body: null },
    { status: 502, body: null },
    error(500, "storage"),
    error(503, "busy"),
    error(409, "something_new"),
    error(403, "proxy"),
    error(400, ["invalid_input"]),
    error(400, "bad_gateway_setting"),
    json(400, {}),
  ]) {
    assert.equal(classify(reply), "unknown", JSON.stringify(reply));
  }
});

test("an abandon settles a request only on its own answers", () => {
  const classify = (reply) => classifyAbandon(reply, request);
  assert.equal(classify(json(200, { status: "abandoned" })), "abandoned");
  assert.equal(classify(json(200, { status: "stored", expense: stored })), "confirmed");
  assert.equal(classify(json(200, { status: "stored", expense: { ...stored, amount: 1 } })), "conflict");
  assert.equal(classify(error(409, "ledger_restored")), "restored");
  assert.equal(classify(error(409, "member_mismatch")), "member");
  assert.equal(classify({ status: 401, body: null }), "signin");

  for (const reply of [
    { status: 0, body: null },
    json(200, null),
    error(400, "invalid_input"),
    error(409, "ledger_not_initialized"),
    error(503, "unavailable"),
    json(200, stored),
    json(200, { status: "stored" }),
    json(200, { status: "other", expense: stored }),
    error(404, "not_found"),
  ]) {
    assert.equal(classify(reply), "unknown", JSON.stringify(reply));
  }
});

test("an entry stored for another request is a conflict, an edited one is not", () => {
  const classify = (expense) => classifyAbandon(json(200, { status: "stored", expense }), request);

  for (const change of [{ amount: 900 }, { categoryId: 2 }, { spentOn: "2027-01-30" }, { eventId: kEventId }]) {
    assert.equal(classify({ ...stored, ...change }), "conflict");
    assert.equal(classify({ ...stored, ...change, modified: true }), "confirmed");
  }

  const linked = { ...request, eventId: kEventId };
  assert.equal(classifyAbandon(json(200, { status: "stored", expense: stored }), linked), "conflict");
  assert.equal(classifyAbandon(json(200, { status: "stored", expense: { ...stored, eventId: kEventId } }), linked), "confirmed");

  const inFen = (expense) => classifyAbandon(json(200, { status: "stored", expense }), { ...request, currency: "CNY" });
  assert.equal(classify({ ...stored, ...inYuan }), "conflict");
  assert.equal(inFen(stored), "conflict");
  assert.equal(inFen({ ...stored, modified: true }), "confirmed");
  assert.equal(inFen({ ...stored, ...inYuan }), "confirmed");
  assert.equal(inFen({ ...stored, ...inYuan, amount: 1280, originalAmount: 2084 }), "conflict");
});

test("an entry with a field missing or malformed proves nothing", () => {
  for (const whole of [stored, { ...stored, ...inYuan }]) {
    for (const field of Object.keys(whole)) {
      const { [field]: _, ...partial } = whole;

      for (const expense of [partial, { ...whole, [field]: [] }, { ...whole, [field]: [whole[field]] }]) {
        assert.equal(classifyReply(json(201, expense), kRequestId), "unknown", field);
        assert.equal(classifyAbandon(json(200, { status: "stored", expense }), request), "unknown", field);
      }
    }
  }
});

test("a conflict must say what holds the requestId", () => {
  const conflict = (fields) => json(409, { error: { code: "request_id_conflict", message: "" }, ...fields });

  for (const classify of [(reply) => classifyReply(reply, kRequestId), (reply) => classifyAbandon(reply, request)]) {
    assert.equal(classify(conflict({ expense: null })), "conflict");
    assert.equal(classify(conflict({ expense: stored })), "conflict");
    assert.equal(classify(conflict({})), "unknown");
    assert.equal(classify(conflict({ expense: { ...stored, requestId: "other" } })), "unknown");
    assert.equal(classify(conflict({ expense: { requestId: kRequestId } })), "unknown");
  }
});

test("the balance follows the display rules of design 8.5", () => {
  const summary = (fields) => ({
    available: 100000,
    spent: 40000,
    remaining: 60000,
    ...fields,
  });
  assert.deepEqual(describeBalance(summary({})), {
    label: "剩余",
    amount: "¥60,000",
    isShort: false,
    progress: 0.4,
  });
  const short = describeBalance(summary({ remaining: -30000, spent: 130000 }));
  assert.deepEqual([short.label, short.amount, short.isShort], ["超支", "−¥30,000", true]);
  assert.equal(describeBalance(summary({ spent: 130000 })).progress, 1);
  assert.equal(describeBalance(summary({ available: -5000, spent: -8000, remaining: 3000 })).progress, null);
  assert.equal(money(-1280), "−¥1,280");
});

test("the median ranks failures last and is judged unrounded", () => {
  const samples = (...seconds) => seconds.map((value) => ({ label: "", seconds: value }));
  const ten = summarizeSamples(samples(2.9, 2.9, 2.9, 2.9, 2.9, 3.3, 3.3, 3.3, 3.3, null));
  assert.equal(ten.count, 10);
  assert.equal(ten.failures, 1);
  assert.ok(Math.abs(ten.median - 3.1) < 1e-9);
  assert.equal(ten.passes, false);

  assert.equal(summarizeSamples(samples(3)).passes, true);
  assert.equal(summarizeSamples(samples(3.004)).passes, false);
  assert.equal(summarizeSamples(samples(1, null)).median, Infinity);
  assert.equal(summarizeSamples(samples(null, null)).passes, false);
});

test("a month outside the ledger is never selected", () => {
  assert.equal(monthWithin("2026-12", -1, "2026-11", "2026-12"), "2026-11");
  assert.equal(monthWithin("2026-11", -1, "2026-11", "2026-12"), null);
  assert.equal(monthWithin("2026-12", 1, "2026-11", "2026-12"), null);
});

test("merchant names fold case only as SQLite NOCASE does", () => {
  assert.ok(isSameMerchant("Summit", "sUMMIT"));
  assert.ok(!isSameMerchant("Ａ店", "ａ店"));
  assert.ok(!isSameMerchant("É", "é"));
});

test("a merchant's prefix ignores the case of A to Z only", () => {
  const merchants = ["SUMMIT", "Sum", "面包店", "École", "Summit"].map((name, categoryId) => ({ name, categoryId }));
  const matches = (typed) => findMerchants(merchants, { categoryId: 4, typed });
  assert.deepEqual(matches("sUm"), ["Summit", "Sum"]);
  assert.deepEqual(matches("面"), ["面包店"]);
  assert.deepEqual(matches("é"), []);
  assert.deepEqual(matches("Summit"), ["Summit"]);
});

test("a story keeps its line breaks but no other control character", () => {
  assert.equal(multiLine("a\tb\r\n\u0085\u007f c\n"), "a b \n   c\n");
});

test("a typed amount may be full-width or grouped, never zero, signed or fractional", () => {
  assert.equal(parseAmount(" 1,280 "), 1280);
  assert.equal(parseAmount("¥４５６"), 456);
  assert.equal(parseAmount("10,000,000"), 10_000_000);
  assert.equal(parseAmount("￥ 1280"), 1280);

  for (const text of "|0|012|-5|1.5|1e3|10000001|abc|1,50|1,2,3|12 34|1¥20|1,2800|01,280|¥".split("|")) {
    assert.equal(parseAmount(text), null, text);
  }
});

test("a bare yen sign belongs to JPY even when pasted into a yuan field", () => {
  for (const text of ["¥1,280", "￥１，２８０"]) {
    assert.equal(parseAmount(text, undefined, "JPY"), 1280);
    assert.equal(parseAmount(text, undefined, "CNY"), null);
    assert.equal(parseBudget(text, "CNY"), null);
  }
  assert.equal(parseAmount("CN¥1,280", undefined, "CNY"), 128_000);
});

test("a typed sum of yuan may have two decimals", () => {
  const parseFen = (text) => parseAmount(text, undefined, "CNY");
  for (const [text, fen] of [
    ["86.5", 8650],
    [" 1,280.05元 ", 128_005],
    ["８６．５", 8650],
    ["0.5", 50],
    ["500000", 50_000_000],
  ]) {
    assert.equal(parseFen(text), fen, text);
  }

  for (const text of "|0|0.00|-5|1.555|1e3|500000.01|abc|1,50|.5|5.|元".split("|")) {
    assert.equal(parseFen(text), null, text);
  }
});

test("a budget may be larger than one entry", () => {
  assert.equal(parseAmount("100,000,000"), null);
  assert.equal(parseBudget("100,000,000"), 100_000_000);
  assert.equal(parseBudget("100,000,001"), null);
});

const before = { ...stored, id: 7, version: 3, note: "" };
const wanted = { amount: 200, currency: "JPY", categoryId: 2, merchant: "", note: "n", spentOn: "2027-01-30" };
const after = { ...before, ...wanted, merchant: null, version: 4, modified: true };
const conflict = (expense) => json(409, { error: { code: "version_conflict", message: "" }, expense });

test("unchanged content is recognized, a missing merchant being an empty one", () => {
  assert.ok(isSameContent(after, wanted));

  for (const field of Object.keys(wanted)) {
    assert.ok(!isSameContent({ ...after, [field]: "x" }, wanted), field);
  }

  // Of an entry in yuan the sum in fen counts, whatever it comes to.
  const sum = { ...wanted, amount: 1280, currency: "CNY" };
  assert.ok(isSameContent({ ...after, ...inYuan }, sum));
  assert.ok(!isSameContent({ ...after, ...inYuan, originalAmount: 2084, amount: 1280 }, sum));
});

test("a change is done when the answer or a conflict shows the wanted state", () => {
  const deleted = { ...before, version: 4, deletedAt: "2027-01-31T00:00:00Z" };
  assert.equal(classifyChange(json(200, after), before, "save", wanted), "done");
  assert.equal(classifyChange(conflict(after), before, "save", wanted), "done");
  assert.equal(classifyChange(conflict(deleted), before, "remove", null), "done");
  assert.equal(classifyChange(conflict({ ...before, version: 5 }), { ...deleted }, "restore", null), "done");
});

test("a conflict must prove the edit in the receipt's ledger currency", () => {
  const usd = { ...before, currency: "USD" };
  const edit = { ...wanted, currency: "USD" };
  const saved = { ...after, currency: "USD" };
  assert.equal(classifyChange(conflict(saved), usd, "save", edit, "USD"), "done");
  const wrong = { ...saved, originalAmount: edit.amount };
  assert.equal(classifyChange(conflict(wrong), usd, "save", edit, "USD"), "unknown");
});

test("any other state in a conflict is someone else's change", () => {
  const deleted = { ...after, deletedAt: "2027-01-31T00:00:00Z" };
  assert.equal(classifyChange(conflict({ ...after, amount: 201 }), before, "save", wanted), "changed");
  assert.equal(classifyChange(conflict({ ...after, version: 5 }), before, "save", wanted), "changed");
  assert.equal(classifyChange(conflict(deleted), before, "save", wanted), "changed");
  assert.equal(classifyChange(conflict(after), before, "remove", null), "changed");
});

test("only exact answers about this entry prove anything about a change", () => {
  const classify = (reply) => classifyChange(reply, before, "save", wanted);
  assert.equal(classify(error(400, "invalid_input")), "rejected");
  assert.equal(classify(error(404, "not_found")), "rejected");
  assert.equal(classify(error(409, "member_mismatch")), "member");
  assert.equal(classify(error(409, "ledger_restored")), "restored");
  assert.equal(classify(error(503, "unavailable")), "unwritten");
  assert.equal(classify({ status: 401, body: null }), "signin");

  for (const reply of [
    { status: 0, body: null },
    { status: 200, body: null },
    json(200, {}),
    json(200, { ...after, id: 8 }),
    json(200, before),
    json(200, { ...after, amount: 201 }),
    json(200, { ...after, deletedAt: "2027-01-31T00:00:00Z" }),
    json(200, { ...after, version: "4" }),
    json(200, { ...after, note: null }),
    json(200, { ...after, requestId: "other" }),
    conflict(null),
    conflict({ ...after, id: 8 }),
    error(500, "internal"),
    error(400, ["invalid_input"]),
    error(409, "request_abandoned"),
    json(409, { error: { code: "request_id_conflict", message: "" }, expense: null }),
  ]) {
    assert.equal(classify(reply), "unknown", JSON.stringify(reply));
  }
});

test("the sum of a past month names its months and not what is left to spend", () => {
  const january = { month: "2027-01", carryover: 200, base: 1000, spent: 1500, remaining: -300 };
  assert.deepEqual(describeSum(january, [], false), [
    ["12月结转", "¥200"],
    ["1月预算", "+¥1,000"],
    ["已花", "−¥1,500"],
    ["1月末超支（已转入2月）", "−¥300"],
  ]);
  const adjustments = [
    { reason: "a", amount: 900 },
    { reason: "b", amount: -200 },
  ];
  assert.deepEqual(describeSum({ ...january, remaining: 400 }, adjustments, false).slice(2), [
    ["调整（a）", "+¥900"],
    ["调整（b）", "−¥200"],
    ["已花", "−¥1,500"],
    ["1月末结余（已转入2月）", "¥400"],
  ]);
  assert.deepEqual(
    describeSum(january, [], true).map(([name]) => name),
    ["上月结转", "本月预算", "已花", "超支"],
  );
});

test("spending is grouped by category and merchant, the most first, with refunds taken off", () => {
  const entry = (categoryId, merchant, amount, deletedAt = null) => ({ categoryId, merchant, amount, deletedAt });
  assert.deepEqual(
    groupSpending([
      entry(1, "Life", 300),
      entry(2, null, 500),
      entry(1, "life", 100),
      entry(2, "A", 900),
      entry(2, "A", -600),
      entry(1, "Life", 9000, "2027-01-31T00:00:00Z"),
      entry(3, "B", -50),
    ]),
    [
      {
        categoryId: 2,
        count: 3,
        amount: 800,
        merchants: [
          { name: null, count: 1, amount: 500 },
          { name: "A", count: 2, amount: 300 },
        ],
      },
      { categoryId: 1, count: 2, amount: 400, merchants: [{ name: "Life", count: 2, amount: 400 }] },
      { categoryId: 3, count: 1, amount: -50, merchants: [{ name: "B", count: 1, amount: -50 }] },
    ],
  );
});

test("a row of the spending stands for a category or for one merchant of it", () => {
  const entries = [
    { categoryId: 1, merchant: "Life", amount: 300, deletedAt: null },
    { categoryId: 1, merchant: "LIFE", amount: 20, deletedAt: null },
    { categoryId: 1, merchant: "Life", amount: 4000, deletedAt: "2027-01-31T00:00:00Z" },
    { categoryId: 1, merchant: null, amount: -5, deletedAt: null },
    { categoryId: 2, merchant: "Life", amount: 60000, deletedAt: null },
  ];
  const totalOf = (group) => total(entries.filter((entry) => isPartOf(entry, group)));
  assert.deepEqual(totalOf({ categoryId: 1 }), { count: 3, amount: 315 });
  assert.deepEqual(totalOf({ categoryId: 1, merchant: "life" }), { count: 2, amount: 320 });
  assert.deepEqual(totalOf({ categoryId: 1, merchant: null }), { count: 1, amount: -5 });
  assert.deepEqual(total([]), { count: 0, amount: 0 });
});
