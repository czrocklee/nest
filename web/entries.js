// The list of a month, and the dialogs that its rows open.

import { createAdjustment } from "./adjustment.js";
import { openBill } from "./bills.js";
import { createSettings } from "./dialogs.js";
import { $, action, element, hold, holdPage, listItem, makeWhat } from "./dom.js";
import { createEditor } from "./editor.js";
import { isPartOf, money, signedMoney, ledgerDay, total } from "./entry.js";
import { startRefund } from "./form.js";
import { clearDone, clearReceipt, done, tellDone, toast } from "./messages.js";
import { app, call, categoryOf, eventTitle, isForeign, nameOf, nameOfDay, page, recorderOf } from "./page.js";
import { makeWaiting } from "./sending.js";
import { longMonth, t, weekdayOf } from "./text.js";
import { review, reviewing } from "./twins.js";

let lastToldOrder = 0; // of the news of a change, also of one that has ended

// Problems with a change, one for each entry. In another ledger the same expense ID
// names another entry.
const problems = new Map(); // {item, dismiss}
const toastId = (expense, { epoch }) => `${epoch} ${expense.id}`;

export const editor = createEditor({
  page,
  call,
  label: nameOf,
  onDone({ kind, expense, context, order }) {
    // Late news, of a ledger that has been replaced or of a change tapped
    // earlier, must not take away an undo.
    if (context.epoch === page.ledger?.epoch && order > lastToldOrder) {
      lastToldOrder = order;
      const undo = action(t.undo, () => {
        clearDone();
        editor.restore(expense, context);
      });
      const text = t.about(t.editor.done[kind], nameOf(expense, context));
      tellDone(toastId(expense, context), text, kind === "remove" ? [undo] : []);
    }

    app.refresh();
  },
  onOvertaken(expense, context) {
    clearReceipt({ id: expense.id, epoch: context.epoch });
    if (done?.id === toastId(expense, context)) {
      clearDone();
    }
  },
  onProblem(expense, context, text, dismiss) {
    const id = toastId(expense, context);
    const shown = problems.get(id);

    if (text === null) {
      shown?.item.remove();
      problems.delete(id);
    } else if (shown !== undefined) {
      // In place, so that no button moves under a finger.
      shown.item.querySelector("p").textContent = text;
      shown.dismiss = dismiss;
    } else {
      const item = toast(text, true, [action(t.readAgain, () => app.refresh())], () => problems.get(id).dismiss());
      problems.set(id, { item, dismiss });
    }
  },
  onStale: () => app.refresh(),
  onRefund: startRefund,
  onBill: openBill,
  isStuck: () => page.isStuck,
});

export const adjustments = createSettings(createAdjustment);

// context is the member and epoch the adjustment was read under: in another
// ledger the same id and version may name another adjustment.
function makeAdjustment(adjustment, context) {
  const item = action("", () => adjustments.open(adjustment, context));
  item.className = "item";
  item.append(
    makeWhat("⚖️", adjustment.reason, t.list.adjustment),
    element("span", "who", recorderOf(adjustment)),
    element("span", "money", signedMoney(adjustment.amount)),
  );
  return listItem(item);
}

export const emptyDay = () => ({ expenses: [], adjustments: [], waiting: [] });

// Lists arrive newest first, except the outbox, which sends oldest first.
export function groupDays(expenses, adjustments, { waiting = [], loaded, today } = {}) {
  const days = new Map();
  const day = (date) => {
    if (!days.has(date)) days.set(date, emptyDay());
    return days.get(date);
  };
  if (today) day(today);
  for (const expense of expenses) day(expense.spentOn).expenses.push(expense);
  for (const adjustment of adjustments) day(adjustment.madeOn).adjustments.push(adjustment);
  for (const row of waiting.toReversed()) {
    const { spentOn } = row.request;
    if (loaded.has(spentOn.slice(0, 7))) day(spentOn).waiting.push(row);
  }
  return new Map([...days].sort(([a], [b]) => b.localeCompare(a)));
}

// The Record preview stops after three rows, but still shows whole-day totals.
export function* rowsOf({ waiting, adjustments, expenses }, context) {
  for (const row of waiting) yield makeWaiting(row, true);
  for (const adjustment of adjustments) yield makeAdjustment(adjustment, context);
  for (const expense of expenses) yield makeExpense(expense, context);
}

// A new entry changes one day, not every button in every month loaded. Days
// stay in date order, so unchanged blocks never need to leave the document.
export function dayList(id, makeRows) {
  const list = $(id);
  let shown = new Map();
  let scope;
  return (days = [], context, today = ledgerDay()) => {
    // A button closes over the member and epoch as well as the entry.
    const nextScope = JSON.stringify([context, today, page.categories]);
    const next = new Map();
    for (const [date, group] of days) {
      const checks = group.expenses.map(({ id }) => id).filter(reviewing);
      const titles = group.expenses.map(({ eventId }) => eventTitle(eventId));
      const key = JSON.stringify([group, checks, titles]);
      const old = shown.get(date);
      const keep = scope === nextScope && old?.key === key;
      next.set(date, keep ? old : { key, nodes: makeRows(date, group, context, today) });
    }

    for (const [date, old] of shown) {
      if (next.get(date) !== old) old.nodes.forEach((node) => node.remove());
    }
    let before = list.firstChild;
    for (const { nodes } of next.values()) {
      if (before === nodes[0]) {
        before = nodes.at(-1).nextSibling;
      } else {
        for (const node of nodes) list.insertBefore(node, before);
      }
    }
    shown = next;
    scope = nextScope;
  };
}

export function datedList(id, nameOfDate) {
  return dayList(id, (date, group, context, today) => {
    const title = element("li", "day", `${nameOfDate(date, today)} ${weekdayOf(date)}`);
    title.dataset.date = date;
    return [title, ...rowsOf(group, context)];
  });
}

const drawMonth = datedList("entries", nameOfDay);
const emptyMonth = element("li", "day", t.list.empty);

function makeExpense(expense, context) {
  const category = categoryOf(expense.categoryId);
  const item = action("", () => {
    if (page.isStuck) return;
    if (reviewing(expense.id) && context.epoch === page.ledger?.epoch) {
      review(expense.id);
    } else {
      editor.open(expense, context);
    }
  });
  item.className = expense.deletedAt === null ? "item" : "item deleted";
  item.append(
    makeWhat(
      category?.icon ?? "",
      expense.merchant ?? category?.name,
      [expense.merchant !== null && category?.name, isForeign(expense) && money(expense.originalAmount, expense.currency)]
        .filter(Boolean)
        .join(" "),
      [eventTitle(expense.eventId), expense.note].filter(Boolean).join(" · "),
    ),
    reviewing(expense.id) ? element("span", "who warn", t.nav.check) : element("span", "who", recorderOf(expense)),
    element("span", expense.amount < 0 ? "money back" : "money", money(expense.amount)),
  );
  if (expense.deletedAt !== null) {
    item.setAttribute("aria-label", t.list.deleted([...item.children].map((part) => part.textContent).join(" ")));
  }
  return listItem(item);
}

let listed = null; // the lists read last, and the context they were read under

// The row of the spending whose entries alone are listed, with the month and the
// ledger it was picked in. In others the list is whole.
let filter = null; // {month, epoch, categoryId, merchant}, see isPartOf

function renderList() {
  const { month, expenses, adjustments, context } = listed;

  if (filter?.month !== month || filter.epoch !== context.epoch) {
    filter = null;
  }

  const shown = filter === null ? expenses : expenses.filter((expense) => isPartOf(expense, filter));
  const adjusted = filter === null ? adjustments : [];
  $("filter").hidden = filter === null;

  if (filter !== null) {
    const { icon, name } = categoryOf(filter.categoryId);
    const { count, amount } = total(shown);
    const merchant = filter.merchant === null ? t.overview.noMerchant : filter.merchant;
    $("filter-name").textContent = [icon, name, merchant].filter(Boolean).join(" ");
    $("filter-sum").textContent = t.list.sum(count, money(amount));
  }

  const days = groupDays(shown, adjusted);
  drawMonth(days, context);
  if (days.size) emptyMonth.remove();
  else if (!emptyMonth.isConnected) $("entries").append(emptyMonth);
}

// Lists only the entries of a row of the spending, and goes there.
export function showOnly(group) {
  holdPage();
  filter = { ...group, month: listed.month, epoch: listed.context.epoch };
  renderList();
  $("filter").scrollIntoView();
}

export function showAll() {
  if (filter !== null) {
    filter = null;
    renderList();
  }
}

$("show-all").addEventListener("click", () => {
  hold($("listed")); // the rows move up to where the button was
  showAll();
});

export function resetEntries() {
  listed = null;
  filter = null;
  $("filter").hidden = true;
  drawMonth();
  emptyMonth.remove();
}

export function renderEntries({ month, expenses, adjustments }, context) {
  $("month").textContent = longMonth(month);
  $("month-spent").textContent = t.list.spent(money(total(expenses).amount));
  $("previous-month").disabled = month <= page.ledger.startMonth;
  $("next-month").disabled = month >= ledgerDay().slice(0, 7);
  $("this-month").hidden = page.month === null;
  $("month-bar").hidden = false;
  $("show-deleted").hidden = false;
  $("show-history").hidden = false;
  listed = { month, expenses, adjustments, context };
  renderList();
}
