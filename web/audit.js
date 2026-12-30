// What a command in the audit log did, in words (design §7.4, §10.2).

import { signedMoney, ledgerDay, money } from "./entry.js";
import { amountsOf, categoryOf, eventTitle, nameOrId } from "./page.js";
import { longDay, longMonth, shortDay, t } from "./text.js";

// No "yesterday" here: that would be read as the day of the change.
const dateOf = (date) => (date.startsWith(ledgerDay().slice(0, 5)) ? shortDay(date) : longDay(date));

const iconOf = (categoryId) => categoryOf(categoryId)?.icon ?? "";

// How each kind of record is named, what it comes to, and the fields that a change
// of it compares, as [name, value, optional formatter]. What a record does not have is left out of it.
const kKinds = {
  expense: {
    name: ({ categoryId, merchant }) =>
      merchant === undefined
        ? [iconOf(categoryId), nameOrId(categoryId)]
        : [iconOf(categoryId), merchant, nameOrId(categoryId)],
    sum: (expense) => [amountsOf(expense), dateOf(expense.spentOn), expense.note, eventTitle(expense.eventId)].filter(Boolean).join(" "),
    fields: (expense) => [
      [t.amount, amountsOf(expense)],
      [t.date, expense.spentOn, dateOf],
      [t.category, expense.categoryId, nameOrId],
      [t.merchant, expense.merchant, describeText],
      [t.note, expense.note, describeText],
      [t.memory.event, expense.eventId, (id) => eventTitle(id) ?? id ?? t.history.none],
    ],
  },
  memory: {
    name: ({ month }) => ["✎", longMonth(month), t.memory.title],
    sum: ({ text }) => text,
    fields: ({ text }) => [[t.note, text, describeText]],
  },
  event: {
    name: ({ title }) => ["✦", title, t.memory.event],
    sum: ({ startsOn, endsOn, note }) => `${dateOf(startsOn)} – ${dateOf(endsOn)} ${note}`,
    fields: ({ title, startsOn, endsOn, note }) => [
      [t.memory.name, title],
      [t.memory.start, startsOn, dateOf],
      [t.memory.end, endsOn, dateOf],
      [t.note, note, describeText],
    ],
  },
  adjustment: {
    name: ({ reason }) => ["⚖️", reason, t.list.adjustment],
    sum: ({ amount, madeOn }) => `${signedMoney(amount)} ${dateOf(madeOn)}`,
    fields: ({ amount, reason, madeOn }) => [
      [t.amount, signedMoney(amount)],
      [t.reason, reason],
      [t.date, dateOf(madeOn)],
    ],
  },
  category: {
    name: ({ icon, name }) => [icon, name, t.category],
    sum: () => "",
    fields: ({ icon, name }) => [
      [t.catalog.name, name],
      [t.catalog.icon, icon],
    ],
  },
  budget: {
    name: () => ["💰", t.budget.title],
    sum: ({ effectiveMonth, amount }) => t.budget.change(longMonth(effectiveMonth), money(amount)),
    fields: ({ effectiveMonth, amount }) => [[t.budget.since(longMonth(effectiveMonth)), money(amount)]],
  },
  bill: {
    name: ({ categoryId, merchant }) => [iconOf(categoryId), merchant, t.bill.title],
    sum: ({ amount }) => (amount === undefined ? "" : money(amount)),
    fields: ({ amount, merchant }) => [
      [t.amount, amount === undefined ? t.history.anyAmount : money(amount)],
      [t.merchant, merchant],
    ],
  },
};

// Whether a bill is left out in the month of the change. An earlier month that it
// forgets on the way is no news.
function describeSkip(before, after, month) {
  const [was, is] = [before, after].map((bill) => bill?.skippedMonth === month);
  return was === is ? [] : [is ? t.history.skipped(longMonth(month)) : t.history.unskipped(longMonth(month))];
}

function describeText(value) {
  return value === t.history.none ? JSON.stringify(value) : value || t.history.none;
}

function describeChange(verb, { sum, fields }, before, after) {
  switch (verb) {
    case "delete":
      return [t.history.removed(sum(before))];
    case "restore":
      return [t.history.restored(sum(after))];
  }

  if (before === null) {
    return [t.history.added(sum(after))];
  }

  const old = fields(before);
  return fields(after).flatMap(([name, value, format = (text) => text], i) =>
    value === old[i][1] ? [] : [t.history.changed(name, format(old[i][1]), format(value))],
  );
}

// {icon, name, kind, lines}
export function describeAudit({ at, command, before, after }) {
  const [thing, verb] = command.split(".");

  if (command === "ledger.setup") {
    const text = t.history.setup(longMonth(after.startMonth), money(after.initialBudget));
    return { icon: "📒", name: t.history.ledger, lines: [text] };
  }

  if (command === "event.assign") {
    return {
      icon: "✦", name: eventTitle(after.eventId) ?? after.eventId, kind: t.memory.event,
      lines: [t.memory.assigned(after.expenses.length)],
    };
  }

  if (command === "expense.abandon") {
    return { icon: "✕", name: t.history.abandoned, lines: [] };
  }

  const kind = kKinds[thing];

  if (kind === undefined) {
    return { icon: "", name: command, lines: [] };
  }

  const [icon, name, kindName] = kind.name(after ?? before);
  const month = ledgerDay(new Date(at)).slice(0, 7);
  const lines = [
    ...describeChange(verb, kind, before, after),
    ...(command === "bill.put" ? describeSkip(before, after, month) : []),
  ];
  return { icon, name, kind: kindName, lines: lines.length > 0 ? lines.map((line) => line.trim()) : [t.history.same] };
}
