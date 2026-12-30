// What the page knows, how it asks the server, and how it names what it has.

import { baseCurrency, daysBefore, entered, money, monthOf, ledgerDay, requestOf } from "./entry.js";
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
  // The ledger those are of. While its replacement is read they stay on the locked form, without page.ledger.
  categoriesEpoch: undefined,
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

// The month the lists call current. Near midnight the device can be in another.
export const currentMonth = () => page.ledger && monthOf(page.ledger.serverLedgerDay);

// What an entry or a write belongs to: the same ID can name another one elsewhere.
export const currentContext = () => ({ member: page.me.email, epoch: page.ledger.epoch });

// What app.js, which puts the page together, gives to the modules it imports.
export const app = {};

// ---------------------------------------------------------------- the server

const kSendTimeoutMs = 10_000;

export class SignedOut extends Error {}
export class Forbidden extends Error {}
export class LedgerChanged extends Error {
  constructor(previous, current) {
    super("Ledger changed");
    this.previous = previous;
    this.current = current;
  }
}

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
  const reply = await api(path, { cache: "no-store" });

  if (reply.status === 401) {
    throw new SignedOut();
  }

  if (reply.status === 403 && reply.body?.error?.code === "forbidden") throw new Forbidden();

  if (reply.status !== 200 || reply.body === null) {
    throw new Error(reply.body?.error?.message ?? `HTTP ${reply.status}`);
  }

  if (expectedEpoch !== undefined && reply.body.epoch !== expectedEpoch) {
    if (typeof reply.body.epoch !== "string" || !reply.body.epoch) throw new Error("Missing ledger epoch");
    throw new LedgerChanged(expectedEpoch, reply.body.epoch);
  }
  return reply.body;
}

// Only the caller knows whether this was still the latest request.
export function refreshIfReplaced(error, isAgain = false) {
  if (!(error instanceof LedgerChanged)) return false;
  app.readReplacement(error.previous, error.current, isAgain);
  return !isAgain; // after the one retry the caller must also show its failure
}

// Calls the server for an entry, or for what comes before every epoch; no usable
// answer is a reply without status.
export async function call(path, entry, options = {}) {
  const headers = { "X-Nest-Member": entry.member, ...(entry.epoch !== undefined && { "X-Nest-Epoch": entry.epoch }) };

  if (options.method !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  let reply;
  try {
    reply = await api(path, { ...options, headers });
  } catch {
    return { status: 0, body: null };
  }
  // A dialog may stay open long after its write has proved the ledger changed.
  if (entry.epoch && entry.epoch === page.ledger?.epoch &&
      reply.status === 409 && reply.body?.error?.code === "ledger_restored") {
    app.readReplacement(entry.epoch, reply.body.epoch);
  }
  return reply;
}

// Like the last view, recording into an event is a choice on this device only.
// An old choice must never tag an entry after a restore or a change of member.
const kChoicePrefix = "nest-event:";
const activeKey = () => `${kChoicePrefix}${page.me.email}:${page.ledger.epoch}`;
let choice = {};

// Another tab has changed this key, or all of them. Returns whether it was a choice.
export function forgetActiveChoice(key) {
  if (key !== null && !key.startsWith(kChoicePrefix)) return false;
  choice = {};
  return true;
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
export const iconOf = (id) => categoryOf(id)?.icon ?? "";
export const nameOrId = (id) => nameOfCategory(id) ?? t.unknownCategory(id);

export const nameOfMember = (email, name) => (email === page.me.email ? t.me : name);
export const recorderOf = ({ createdBy, createdByName }) => nameOfMember(createdBy, createdByName);

const nameOfRecentDay = (date, today) => t.days.find((_, i) => date === daysBefore(today, i));

export function nameOfDay(date, today = ledgerDay()) {
  return nameOfRecentDay(date, today) ?? shortDay(date);
}

// With its year unless that is the current one, for a list of more than a month.
export const dayWithYear = (date, today = ledgerDay()) =>
  (date.slice(0, 4) === today.slice(0, 4) ? shortDay : longDay)(date);
export const nameOfAnyDay = (date, today = ledgerDay()) => nameOfRecentDay(date, today) ?? dayWithYear(date, today);

// In another ledger the same ID can stand for another event or category.
export const isOfThisLedger = ({ epoch }) => epoch === page.ledger?.epoch;
export const eventIn = (id, entry) => (isOfThisLedger(entry) ? eventTitle(id) : undefined);
export const categoryIn = (id, entry) => (isOfThisLedger(entry) ? nameOrId(id) : t.unknownCategory(id));

export function dayLabel(date, entry) {
  const { timeZone } = isOfThisLedger(entry) ? page.ledger : entry;
  return timeZone && date === ledgerDay(new Date(), timeZone) ? t.days[0] : shortDay(date);
}

export const labelFor = ({ spentOn, merchant, eventId }, categoryName, amount, entry) =>
  [dayLabel(spentOn, entry), categoryName, merchant, eventIn(eventId, entry), amount].filter(Boolean).join(" ");

export const isForeign = ({ currency }, base = baseCurrency) => currency !== base;

export const amountsOf = (expense, base = baseCurrency) =>
  money(expense.amount, base) + (isForeign(expense, base) ? t.aside(money(expense.originalAmount, expense.currency)) : "");

export function labelOf(entry) {
  const request = requestOf(entry);
  return labelFor(request, entry.categoryName, entered(request), entry);
}

// With the year, since the dialog may be about any.
export const nameOf = (expense, context) =>
  [
    expense.spentOn,
    categoryIn(expense.categoryId, context),
    expense.merchant,
    amountsOf(expense, context.baseCurrency),
    eventIn(expense.eventId, context),
    expense.note,
  ].filter(Boolean).join(" ");
