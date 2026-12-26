// Rules of the page that need no DOM or network; see doc/design.md §8.5, §10.1
// and §10.2.

import { shortMonth, t } from "./text.js";

const kMaxAmount = 10_000_000;
const kMaxYuan = 500_000;
const kMaxBudget = 100_000_000;

const tokyoDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export function todayInTokyo(now = new Date()) {
  const parts = Object.fromEntries(tokyoDate.formatToParts(now).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// The date this many days earlier.
export function daysBefore(date, count) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day - count)).toISOString().slice(0, 10);
}

export function shiftMonth(month, delta) {
  const [year, number] = month.split("-").map(Number);
  const index = year * 12 + number - 1 + delta;
  return `${String(Math.floor(index / 12)).padStart(4, "0")}-${String((index % 12) + 1).padStart(2, "0")}`;
}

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
const groupedYuan = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format;

export function yen(amount) {
  return `${amount < 0 ? "−" : ""}¥${grouped(Math.abs(amount))}`;
}

// A sum in fen. ¥ stands for yuan as well, so it alone does not tell it from yen.
export const yuan = (fen) =>
  `${fen < 0 ? "−" : ""}${t.yuan(groupedYuan(Math.abs(fen) / 100))}`;

// A request has the amount as it was entered, in yen or fen.
export const entered = ({ amount, currency }) => (currency === "CNY" ? yuan(amount) : yen(amount));

// What the server will make of a sum in fen (design §7.6).
export const toYen = (fen, rateMicro) =>
  Math.sign(fen) * Math.max(Math.floor((Math.abs(fen) * rateMicro + 5e7) / 1e8), 1);

// Whether the ledger takes this many yen.
export const isWithinLimit = (amount) => Math.abs(amount) <= kMaxAmount;

export const signedYen = (amount) => `${amount > 0 ? "+" : ""}${yen(amount)}`;

// The digits after a keypad key; a key that would exceed the limit or start
// the number with a zero does nothing. For yuan "00" is the decimal point.
export function pressKey(digits, key, isYuan = false) {
  if (key === "back") {
    return digits.slice(0, -1);
  }

  if (isYuan) {
    const next = key === "00" ? `${digits || "0"}.` : digits === "0" ? key : digits + key;
    return /^(0|[1-9]\d*)(\.\d{0,2})?$/.test(next) && Number(next) <= kMaxYuan ? next : digits;
  }

  const next = digits + key;
  return /^[1-9]\d*$/.test(next) && Number(next) <= kMaxAmount ? next : digits;
}

// The digits typed so far when the currency changes: what does not fit goes.
export const convertDigits = (digits, isYuan) =>
  isYuan ? (Number(digits) <= kMaxYuan ? digits : "") : digits.replace(/^0(\..*)?$|\..*/, "");

// The amount that was typed, in yen or fen, and back.
export const amountOf = ({ digits, isRefund, isYuan }) =>
  (isRefund ? -1 : 1) * Math.round(Number(digits) * (isYuan ? 100 : 1));
export const digitsOf = (amount, isYuan) => String(Math.abs(amount) / (isYuan ? 100 : 1));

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
  const { isYuan, categoryId, merchant, spentOn } = draft;
  const body = { requestId, amount: amountOf(draft), ...(isYuan && { currency: "CNY" }), categoryId, spentOn };

  if (draft.billId !== undefined) {
    body.billId = draft.billId;
  } else if (draft.eventId) {
    body.eventId = draft.eventId;
  }

  const name = merchant.trim();
  if (name) body.merchant = name;

  return { requestId, member, epoch, body: JSON.stringify(body) };
}

// An entry in yuan has the fen beside the yen they came to.
export const enteredAmount = ({ amount, originalAmount }) => originalAmount ?? amount;

const isObject = (body) => body !== null && typeof body === "object";
const isTextOrNull = (value) => value === null || typeof value === "string";

const isYen = ({ currency, originalAmount }) => currency === "JPY" && originalAmount === null;

// Whether this is a whole entry under the requestId. Anything less proves
// nothing about the request and could not be shown either.
const isEntry = (expense, requestId) =>
  isObject(expense) &&
  expense.requestId === requestId &&
  Number.isInteger(expense.amount) &&
  (expense.currency === "CNY" ? Number.isInteger(expense.originalAmount) : isYen(expense)) &&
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
function classifyConflict({ error, expense }, requestId) {
  switch (error?.code) {
    case "member_mismatch":
      return "member";
    case "ledger_restored":
      return "restored";
    case "request_abandoned":
      return "abandoned";
    case "request_id_conflict":
      return expense === null || isEntry(expense, requestId) ? "conflict" : "unknown";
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
export function classifyReply({ status, body }, requestId) {
  if (status === 401) {
    return "signin";
  }

  if (!isObject(body)) {
    return "unknown";
  }

  if (status === 200 || status === 201) {
    return isEntry(body, requestId) ? "confirmed" : "unknown";
  }

  const code = body.error?.code;

  if (typeof code === "string" && kRejections.has(`${status} ${code}`)) {
    return "rejected";
  }

  if (status === 409) {
    return classifyConflict(body, requestId);
  }

  return status === 503 && code === "unavailable" ? "unwritten" : "unknown";
}

// The server finds an entry by its requestId alone, so one stored for another
// request would look like this one. Text is left out, since the server
// normalizes it, and so is an entry edited since.
function classifyStored(expense, request) {
  if (!isEntry(expense, request.requestId)) {
    return "unknown";
  }

  const isOther =
    expense.currency !== (request.currency ?? "JPY") ||
    enteredAmount(expense) !== request.amount ||
    expense.eventId !== (request.eventId ?? null) ||
    ["categoryId", "spentOn"].some((field) => expense[field] !== request[field]);
  return !expense.modified && isOther ? "conflict" : "confirmed";
}

// What the answer to giving up a request, given as its parsed body, proves: it is
// abandoned, or was stored before.
export function classifyAbandon({ status, body }, request) {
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
        ? classifyStored(body.expense, request)
        : "unknown";
  }

  return status === 409 ? classifyConflict(body, request.requestId) : "unknown";
}

// A typed amount, or null when it is not one the ledger takes. Input methods
// may give full-width digits. Commas may only group thousands: dropping others
// would read 1,50 as 150.
export function parseAmount(text, max = kMaxAmount) {
  const match = /^¥?\s*([1-9]\d*|[1-9]\d{0,2}(,\d{3})+)$/.exec(text.normalize("NFKC").trim());
  const amount = match === null ? NaN : Number(match[1].replaceAll(",", ""));
  return amount <= max ? amount : null;
}

export const parseBudget = (text) => (text.normalize("NFKC").trim() === "0" ? 0 : parseAmount(text, kMaxBudget));

// A sum of yuan like that, in fen.
export function parseFen(text) {
  const match = /^¥?\s*((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?)\s*元?$/.exec(text.normalize("NFKC").trim());
  const fen = match === null ? NaN : Math.round(Number(match[1].replaceAll(",", "")) * 100);
  return fen > 0 && fen <= kMaxYuan * 100 ? fen : null;
}

export const isSameContent = (expense, content) =>
  enteredAmount(expense) === enteredAmount(content) &&
  ["currency", "categoryId", "spentOn", "note"].every((field) => expense[field] === content[field]) &&
  (expense.eventId ?? null) === (content.eventId ?? null) &&
  (expense.merchant ?? "") === content.merchant;

// A conflict or a later read can settle an unanswered change. Only the very
// next version in the requested state counts as success.
export function classifyVersion(expense, before, kind, wanted) {
  if (
    !isEntry(expense, before.requestId) ||
    expense.id !== before.id ||
    !Number.isInteger(expense.version) ||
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

export function classifyChange(reply, before, kind, wanted) {
  const { status, body } = reply;
  const code = body?.error?.code;

  if (status === 200) {
    return classifyVersion(body, before, kind, wanted) === "done" ? "done" : "unknown";
  }

  if (status === 404 && code === "not_found") {
    return "rejected";
  }

  if (status === 409 && code === "version_conflict") {
    return classifyVersion(body.expense, before, kind, wanted);
  }

  // A creation or an answer about a request ID never settles a versioned edit.
  const outcome = classifyReply(reply, before.requestId);
  return ["confirmed", "abandoned", "conflict"].includes(outcome) ? "unknown" : outcome;
}

export function describeBalance(summary) {
  const { available, spent, remaining } = summary;
  return {
    label: remaining < 0 ? t.overview.short : t.overview.left,
    amount: yen(remaining),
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
    [names.before, yen(carryover)],
    [names.base, signedYen(base)],
    ...adjustments.map(({ reason, amount }) => [t.overview.adjustment(reason), signedYen(amount)]),
    [t.overview.spent, signedYen(-spent)],
    [names.result, yen(remaining)],
  ];
}

// How many entries count, and what they come to.
const active = ({ deletedAt }) => deletedAt === null;
const figures = (rows) => ({ count: rows.length, amount: rows.reduce((sum, row) => sum + row.amount, 0) });
export const total = (expenses) => figures(expenses.filter(active));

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
