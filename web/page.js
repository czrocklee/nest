// What the page knows, how it asks the server, and how it names what it has.

import { baseCurrency, daysBefore, entered, money, ledgerDay, requestOf } from "./entry.js";
import { longDay, shortDay, t } from "./text.js";

export const kNoBills = { month: "", bills: [] };
export const kNoMemories = { notes: [], events: new Map(), months: [], anniversary: null };

export function indexMemories({ events, totals, ...rest }) {
  const byId = new Map(events.map((event) => [event.id, event]));
  for (const total of totals) byId.get(total.eventId).total = total;
  return { ...rest, events: byId };
}

export const page = {
  me: null, // fixed when the page loads; another member means a new page
  ledger: null,
  categories: [],
  merchants: [], // {name, categoryId}, latest first
  bills: kNoBills, // those that come monthly, and the month they are recorded in or not
  memories: kNoMemories,
  month: null, // the month in the overview; null follows the current one
  requestedMonth: null, // what to read, including on retry
  currentExpenses: [], // for bill checks, even when looking at a past month
  showsDeleted: false,
  isSending: false, // what is waiting, to the server
  // An entry is on its way out of the form or back into it, which is locked
  // meanwhile.
  isBusy: false,
  // An entry could not be kept, or not in time, so it is unknown whether it was.
  // Nothing may be recorded until the page has loaded again.
  isStuck: false,
};

// Whether there is nothing to record in yet: no ledger, or one of a later month.
export const isWaitingToStart = () => page.ledger !== null && page.ledger.status !== "active";

// What app.js, which puts the page together, gives to the modules it imports.
export const app = {};

// ---------------------------------------------------------------- the server

const kSendTimeoutMs = 10_000;

export class SignedOut extends Error {}
export class LedgerChanged extends Error {}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    redirect: "error", // never an answer from Nest
    headers: { "X-Requested-With": "XMLHttpRequest", ...options.headers },
    signal: AbortSignal.timeout(kSendTimeoutMs),
  });
  const isJson = (response.headers.get("Content-Type") ?? "").startsWith("application/json");
  return { status: response.status, body: isJson ? await response.json() : null };
}

export async function read(path, expectedEpoch) {
  const reply = await api(path);

  if (reply.status === 401) {
    throw new SignedOut();
  }

  if (reply.status !== 200 || reply.body === null) {
    throw new Error(reply.body?.error?.message ?? `HTTP ${reply.status}`);
  }

  if (expectedEpoch !== undefined && reply.body.epoch !== expectedEpoch) {
    if (reply.body.epoch === undefined) throw new Error("Missing ledger epoch");
    throw new LedgerChanged();
  }
  return reply.body;
}

// Only the caller knows whether this was still the latest request.
export function refreshIfReplaced(error, isAgain = false) {
  if (isAgain || !(error instanceof LedgerChanged)) return false;
  app.ledgerReplaced();
  app.refresh({ isAgain: true });
  return true;
}

// Calls the server for an entry, or for what comes before every epoch; no usable
// answer is a reply without status.
export async function call(path, entry, options = {}) {
  const headers = { "X-Nest-Member": entry.member, ...(entry.epoch !== undefined && { "X-Nest-Epoch": entry.epoch }) };

  if (options.method !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  try {
    return await api(path, { ...options, headers });
  } catch {
    return { status: 0, body: null };
  }
}

// Like the last view, recording into an event is a choice on this device only.
// An old choice must never tag an entry after a restore or a change of member.
const activeKey = () => `nest-event:${page.me.email}:${page.ledger.epoch}`;
let choice = {};
export function forgetActiveChoice() {
  choice = {};
}

export function setActiveEvent(id) {
  const key = activeKey();
  choice = { key, id };
  try {
    if (id) localStorage.setItem(key, id);
    else localStorage.removeItem(key);
  } catch {}
}

export function activeEvent(spentOn = ledgerDay()) {
  if (page.ledger?.status !== "active" || !page.me) return;
  const key = activeKey();
  if (choice.key !== key) {
    choice = { key };
    try { choice.id = localStorage.getItem(key); } catch {}
  }
  const event = page.memories.events.get(choice.id);
  if (!event) return;
  const today = ledgerDay();
  if (today > event.endsOn) setActiveEvent(null);
  else if (today >= event.startsOn && spentOn >= event.startsOn && spentOn <= event.endsOn) return event;
}

export const eventTitle = (id) => page.memories.events.get(id)?.title;

// ---------------------------------------------------------------- names

export const categoryOf = (id) => page.categories.find((category) => category.id === id);
export const nameOfCategory = (id) => categoryOf(id)?.name;
export const nameOrId = (id) => nameOfCategory(id) ?? t.unknownCategory(id);

export const recorderOf = ({ createdBy, createdByName }) => (createdBy === page.me.email ? t.me : createdByName);

export function nameOfDay(date, today = ledgerDay()) {
  return t.days.find((_, i) => date === daysBefore(today, i)) ?? shortDay(date);
}

// With its year unless that is the current one, for a list of more than a month.
export function nameOfAnyDay(date, today = ledgerDay()) {
  return date.slice(0, 4) === today.slice(0, 4) ? nameOfDay(date, today) : longDay(date);
}

export function dayLabel(date, entry) {
  const { timeZone } = page.ledger?.epoch === entry.epoch ? page.ledger : entry;
  return timeZone && date === ledgerDay(new Date(), timeZone) ? t.days[0] : shortDay(date);
}

export const labelFor = ({ spentOn, merchant, eventId }, categoryName, amount, entry) =>
  [dayLabel(spentOn, entry), categoryName, merchant, eventTitle(eventId), amount].filter(Boolean).join(" ");

export const isForeign = ({ currency }, base = baseCurrency) => currency !== base;

export const amountsOf = (expense, base = baseCurrency) =>
  money(expense.amount, base) + (isForeign(expense, base) ? t.aside(money(expense.originalAmount, expense.currency)) : "");

export function labelOf(entry) {
  const request = requestOf(entry);
  return labelFor(request, entry.categoryName, entered(request), entry);
}

// With the year, since the dialog may be about any.
export const nameOf = (expense, { baseCurrency }) =>
  [
    expense.spentOn,
    nameOrId(expense.categoryId),
    expense.merchant,
    amountsOf(expense, baseCurrency),
    eventTitle(expense.eventId),
    expense.note,
  ].filter(Boolean).join(" ");
