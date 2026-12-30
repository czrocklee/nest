// Rules of the page that need no DOM or network; see doc/design.md §8.5, §10.1
// and §10.2.

import { setTimeZone, shortMonth, t } from "./text.js";
export { ledgerDay } from "./text.js";

const kMaxAmount = 10_000_000;
const kMaxForeignAmount = 50_000_000;
const kMaxBudget = 100_000_000;

const symbols = { USD: "$", EUR: "€", GBP: "£", JPY: "¥", CNY: t.yuanSign };
export const currencies = Object.keys(symbols);
export const currencySymbol = (currency) => symbols[currency];
export const hasDecimals = (currency) => currency !== "JPY";
const scale = (currency) => hasDecimals(currency) ? 100 : 1;
export let baseCurrency = "JPY";

export function configureLedger({ baseCurrency: currency = "JPY", timeZone }) {
  if (!currencies.includes(currency)) throw new RangeError("Unknown ledger currency");
  setTimeZone(timeZone);
  baseCurrency = currency;
}

// The date this many days earlier.
export function daysBefore(date, count) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day - count)).toISOString().slice(0, 10);
}

export const monthOf = (date) => date.slice(0, 7);

export function shiftMonth(month, delta) {
  const [year, number] = month.split("-").map(Number);
  const index = year * 12 + number - 1 + delta;
  return `${String(Math.floor(index / 12)).padStart(4, "0")}-${String((index % 12) + 1).padStart(2, "0")}`;
}

// Replace only the control characters refused by the server, not ordinary spaces.
// A shared memory keeps its line breaks.
export const singleLine = (text) => text.replace(/\p{Cc}/gu, " ");
export const multiLine = (text) => text.replace(/[^\P{Cc}\n]/gu, " ");

// A name or a reason, in which two spaces say no more than one.
export const lineOf = (text) => text.replace(/[\s\p{Cc}]+/gu, " ").trim();

// Compares merchant names as the server does, with SQLite's NOCASE: only A to Z
// fold.
export const merchantKey = (name) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
export const isSameMerchant = (a, b) => merchantKey(a) === merchantKey(b);

// The category's spelling wins when another category has the same merchant.
export function findMerchants(merchants, { categoryId, typed }) {
  const prefix = merchantKey(typed.trim());
  const own = merchants.filter((it) => it.categoryId === categoryId);
  if (prefix === "") {
    return own.map(({ name }) => name); // already distinct within a category
  }

  const names = new Map();
  for (const { name } of [...own, ...merchants]) {
    const key = merchantKey(name);
    if (key.startsWith(prefix) && !names.has(key)) {
      names.set(key, name);
    }
  }
  return [...names.values()];
}

const grouped = new Intl.NumberFormat("en-US").format;

export function money(amount, currency = baseCurrency) {
  const value = Math.abs(amount);
  const whole = grouped(Math.floor(value / scale(currency)));
  const cents = hasDecimals(currency) ? `.${String(value % 100).padStart(2, "0")}` : "";
  const display = currency === "CNY" ? t.yuan(whole, cents) : currencySymbol(currency) + whole + cents;
  return (amount < 0 ? "−" : "") + display;
}

export const requestOf = (entry) => JSON.parse(entry.body);
export const entered = ({ amount, currency }) => money(amount, currency);

// The intermediate product may exceed Number.MAX_SAFE_INTEGER (design §7.6).
export function toBase(amount, rateMicro, currency) {
  const numerator = BigInt(Math.abs(amount)) * BigInt(rateMicro) * BigInt(scale(baseCurrency));
  const divisor = 1_000_000n * BigInt(scale(currency));
  return Math.sign(amount) * Math.max(Number((numerator + divisor / 2n) / divisor), 1);
}

export const isWithinLimit = (amount) => Math.abs(amount) <= kMaxAmount;
export const signedMoney = (amount, currency) => `${amount > 0 ? "+" : ""}${money(amount, currency)}`;
export const maxEnteredAmount = (currency, base = baseCurrency) =>
  currency === base || !hasDecimals(currency) ? kMaxAmount : kMaxForeignAmount;

// The key labelled "00" becomes the decimal point on a fractional keypad.
export function pressKey(digits, key, currency = baseCurrency) {
  if (key === "back") {
    return digits.slice(0, -1);
  }

  if (hasDecimals(currency)) {
    const next = key === "00" ? `${digits || "0"}.` : digits === "0" ? key : digits + key;
    return /^(0|[1-9]\d*)(\.\d{0,2})?$/.test(next) && Number(next) <= maxEnteredAmount(currency) / 100 ? next : digits;
  }

  const next = digits + key;
  return /^[1-9]\d*$/.test(next) && Number(next) <= kMaxAmount ? next : digits;
}

// The digits typed so far when the currency changes: what does not fit goes.
export const convertDigits = (digits, currency) => hasDecimals(currency)
  ? (Number(digits) <= maxEnteredAmount(currency) / 100 ? digits : "")
  : digits.replace(/^0(\..*)?$|\..*/, "");

export const amountOf = ({ digits, isRefund, currency = baseCurrency }) =>
  (isRefund ? -1 : 1) * Math.round(Number(digits) * scale(currency));
export const digitsOf = (amount, currency = baseCurrency) => String(Math.abs(amount) / scale(currency));

export function groupDigits(digits) {
  const [whole, ...fraction] = digits.split(".");
  return [grouped(Number(whole)), ...fraction].join(".");
}

// Reposition a field's existing separators after a digit edit, keeping the
// cursor after the same digit. Never pass newly inserted commas here.
export function regroup(text, cursor) {
  const drop = (part) => part.normalize("NFKC").replaceAll(",", "");
  const match = /^(0|[1-9]\d*)(\.\d*)?$/.exec(drop(text));

  if (match === null) {
    return null;
  }

  const grouped = match[1].replace(/\B(?=(\d{3})+$)/g, ",") + (match[2] ?? "");
  let place = 0;

  for (let left = drop(text.slice(0, cursor)).length; left > 0; ++place) {
    left -= grouped[place] === "," ? 0 : 1;
  }

  return { text: grouped, cursor: place };
}

// Everything a send depends on, fixed once: a retry repeats exactly this, so
// after midnight it is still a replay and never acts for another member.
export function freezeRequest(draft, { member, epoch, requestId }) {
  const { currency = baseCurrency, categoryId, merchant, spentOn } = draft;
  const body = { requestId, amount: amountOf(draft), currency, categoryId, spentOn };

  if (draft.billId !== undefined) {
    body.billId = draft.billId;
  } else if (draft.eventId) {
    body.eventId = draft.eventId;
  }

  const name = merchant.trim();
  if (name) body.merchant = name;

  return { requestId, member, epoch, baseCurrency, body: JSON.stringify(body) };
}
export const enteredAmount = ({ amount, originalAmount }) => originalAmount ?? amount;

const isObject = (body) => body !== null && typeof body === "object";
const isTextOrNull = (value) => value === null || typeof value === "string";

// Whether this is a whole entry under the requestId. Anything less proves
// nothing about the request and could not be shown either.
const isEntry = (expense, requestId, base) =>
  isObject(expense) &&
  expense.requestId === requestId &&
  Number.isInteger(expense.id) &&
  Number.isInteger(expense.version) &&
  Number.isInteger(expense.amount) &&
  currencies.includes(expense.currency) &&
  (expense.currency === base ? expense.originalAmount === null : Number.isInteger(expense.originalAmount)) &&
  Number.isInteger(expense.categoryId) &&
  typeof expense.spentOn === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(expense.spentOn) &&
  typeof expense.modified === "boolean" &&
  typeof expense.createdByName === "string" &&
  isTextOrNull(expense.eventId) &&
  isTextOrNull(expense.merchant) &&
  isTextOrNull(expense.deletedAt);

// What a 409 says about a request, whichever call it answers. A conflict must
// name the entry stored under the requestId, or null when there is none.
function classifyConflict({ error, expense }, requestId, base) {
  switch (error?.code) {
    case "member_mismatch":
      return "member";
    case "ledger_restored":
      return "restored";
    case "request_abandoned":
      return "abandoned";
    case "request_id_conflict":
      return expense === null || isEntry(expense, requestId, base) ? "conflict" : "unknown";
    default:
      return "unknown";
  }
}

const kRejections = new Set([
  "400 invalid_input",
  "403 forbidden",
  "403 origin_mismatch",
  "409 ledger_not_initialized",
  "409 ledger_not_started",
  "409 bill_not_due",
]);

// What one response proves about the send it answers. Only the exact answers of
// design §9 prove anything:
//   confirmed  the entry is stored
//   rejected   this send wrote nothing, and sending it again will not help
//   unwritten  this send wrote nothing; it can be sent again
//   member     another member is signed in; this send wrote nothing
//   restored   the ledger was replaced; this request can never be stored again
//   conflict   the requestId stands for something else
//   abandoned  the request was given up; it can never be stored
//   signin     the Access session is over; the outcome counts as unknown
//   unknown    the entry may or may not be stored
export function classifyReply({ status, body }, requestId, base = baseCurrency) {
  if (status === 401) {
    return "signin";
  }

  if (!isObject(body)) {
    return "unknown";
  }

  if (status === 200 || status === 201) {
    return isEntry(body, requestId, base) ? "confirmed" : "unknown";
  }

  const code = body.error?.code;

  if (typeof code === "string" && kRejections.has(`${status} ${code}`)) {
    return "rejected";
  }

  if (status === 409) {
    return classifyConflict(body, requestId, base);
  }

  return status === 503 && code === "unavailable" ? "unwritten" : "unknown";
}

// The server finds an entry by its requestId alone, so one stored for another
// request would look like this one. Text is left out, since the server
// normalizes it, and so is an entry edited since.
function classifyStored(expense, request, base) {
  if (!isEntry(expense, request.requestId, base)) {
    return "unknown";
  }

  const isOther =
    expense.currency !== request.currency ||
    enteredAmount(expense) !== request.amount ||
    expense.eventId !== (request.eventId ?? null) ||
    ["categoryId", "spentOn"].some((field) => expense[field] !== request[field]);
  return !expense.modified && isOther ? "conflict" : "confirmed";
}

// What the answer to giving up a request, given as its parsed body, proves: it is
// abandoned, or was stored before.
export function classifyAbandon({ status, body }, request, base = baseCurrency) {
  if (status === 401) {
    return "signin";
  }

  if (!isObject(body)) {
    return "unknown";
  }

  if (status === 200) {
    return body.status === "abandoned"
      ? "abandoned"
      : body.status === "stored"
        ? classifyStored(body.expense, request, base)
        : "unknown";
  }

  return status === 409 ? classifyConflict(body, request.requestId, base) : "unknown";
}

// A typed amount, or null when it is not one the ledger takes. Input methods
// may give full-width digits. Commas may only group thousands: dropping others
// would read 1,50 as 150.
export function parseAmount(text, max, currency = baseCurrency) {
  let value = text.normalize("NFKC").trim();
  if (currency === "CNY") value = value.replace(/^CN¥\s*/, "").replace(/\s*元?$/, "");
  else if (value.startsWith(currencySymbol(currency))) value = value.slice(1).trimStart();
  if (!/^(?:0|[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(value)) return null;
  if (!hasDecimals(currency) && value.includes(".")) return null;
  const amount = amountOf({ digits: value.replaceAll(",", ""), currency });
  return amount > 0 && amount <= (max ?? maxEnteredAmount(currency)) ? amount : null;
}

export function parseBudget(text, currency = baseCurrency) {
  const value = text.normalize("NFKC").trim();
  if (value === "0" || (hasDecimals(currency) && /^0\.00?$/.test(value))) return 0;
  return parseAmount(value, kMaxBudget, currency);
}

export const isSameContent = (expense, content) =>
  enteredAmount(expense) === enteredAmount(content) &&
  ["currency", "categoryId", "spentOn", "note"].every((field) => expense[field] === content[field]) &&
  (expense.eventId ?? null) === (content.eventId ?? null) &&
  (expense.merchant ?? "") === content.merchant;

// A conflict or a later read can settle an unanswered change. Only the very
// next version in the requested state counts as success.
export function classifyVersion(expense, before, kind, wanted, base = baseCurrency) {
  if (
    !isEntry(expense, before.requestId, base) ||
    expense.id !== before.id ||
    typeof expense.note !== "string"
  ) {
    return "unknown";
  }
  const done =
    expense.version === before.version + 1 &&
    (expense.deletedAt !== null) === (kind === "remove") &&
    (kind !== "save" || isSameContent(expense, wanted));
  return done ? "done" : "changed";
}

export function classifyChange(reply, before, kind, wanted, base = baseCurrency) {
  const { status, body } = reply;
  const code = body?.error?.code;

  if (status === 200) {
    return classifyVersion(body, before, kind, wanted, base) === "done" ? "done" : "unknown";
  }

  if (status === 404 && code === "not_found") {
    return "rejected";
  }

  if (status === 409 && code === "version_conflict") {
    return classifyVersion(body.expense, before, kind, wanted, base);
  }

  // A creation or an answer about a request ID never settles a versioned edit.
  const outcome = classifyReply(reply, before.requestId, base);
  return ["confirmed", "abandoned", "conflict"].includes(outcome) ? "unknown" : outcome;
}

export function describeBalance(summary) {
  const { available, spent, remaining } = summary;
  return {
    label: remaining < 0 ? t.overview.short : t.overview.left,
    amount: money(remaining),
    isShort: remaining < 0,
    progress: available > 0 && spent >= 0 ? Math.min(spent / available, 1) : null,
  };
}

// How the balance of a month comes about, as [name, amount] of each part, with
// every adjustment by its reason, and then of the result. What was left at the
// end of a past month is not there to spend any more, so it has another name.
export function describeSum({ month, carryover, base, spent, remaining }, adjustments, isCurrent) {
  const nameOf = (delta) => shortMonth(shiftMonth(month, delta));
  const isShort = remaining < 0;
  const names = isCurrent
    ? { before: t.overview.carryover, base: t.overview.budget, result: isShort ? t.overview.short : t.overview.left }
    : {
        before: t.overview.carryoverOf(nameOf(-1)),
        base: t.overview.budgetOf(nameOf(0)),
        result: t.overview[isShort ? "shortOf" : "leftOf"](nameOf(0), nameOf(1)),
      };
  return [
    [names.before, money(carryover)],
    [names.base, signedMoney(base)],
    ...adjustments.map(({ reason, amount }) => [t.overview.adjustment(reason), signedMoney(amount)]),
    [t.overview.spent, signedMoney(-spent)],
    [names.result, money(remaining)],
  ];
}

// How many entries count, and what they come to.
const active = ({ deletedAt }) => deletedAt === null;
const figures = (rows) => ({ count: rows.length, amount: rows.reduce((sum, row) => sum + row.amount, 0) });
export const total = (expenses) => figures(expenses.filter(active));

// The same of rows that each already stand for several entries.
export const combine = (rows) =>
  rows.reduce((sum, { count, amount }) => ({ count: sum.count + count, amount: sum.amount + amount }), { count: 0, amount: 0 });

// The rows with the same key and what they come to, the most first.
function group(rows, keyOf) {
  const groups = new Map();

  for (const row of rows) {
    const key = keyOf(row);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  return [...groups.values()]
    .map((rows) => ({ rows, ...figures(rows) }))
    .toSorted((a, b) => b.amount - a.amount);
}

// What the entries came to by category, and within it by merchant, whose name is
// null for those without one. Refunds are taken off, and deleted ones left out.
export const groupSpending = (expenses) =>
  group(expenses.filter(active), ({ categoryId }) => categoryId).map(({ rows, count, amount }) => ({
    categoryId: rows[0].categoryId,
    count,
    amount,
    merchants: group(rows, ({ merchant }) => merchant && merchantKey(merchant)).map(({ rows, count, amount }) => ({
      name: rows[0].merchant,
      count,
      amount,
    })),
  }));

// Whether an entry is one of those that a row of the spending stands for: of a
// category, or with a merchant only of that one, null being none.
export const isPartOf = ({ categoryId, merchant }, group) =>
  categoryId === group.categoryId &&
  (group.merchant === undefined ||
    merchant === group.merchant ||
    (merchant !== null && group.merchant !== null && isSameMerchant(merchant, group.merchant)));

const kMedianLimitSeconds = 3;

// Dropped entries rank after all successful ones. The verdict uses the
// exact median, not the rounded value on display (design §14).
export function summarizeSamples(samples) {
  const sorted = samples.map(({ seconds }) => seconds ?? Infinity).toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  const median = sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return {
    count: sorted.length,
    failures: sorted.filter((seconds) => seconds === Infinity).length,
    median,
    passes: median <= kMedianLimitSeconds,
  };
}

// The month delta away, or null when it lies outside the ledger.
export function monthWithin(month, delta, startMonth, currentMonth) {
  const target = shiftMonth(month, delta);
  return target >= startMonth && target <= currentMonth ? target : null;
}
