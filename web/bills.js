// The monthly bills that are still due, above the entries (design §7.8, §10.2).

import { createBill } from "./bill.js";
import { createSettings } from "./dialogs.js";
import { $, action, askBefore, element, hold, holdPage, makeWhat, redraw } from "./dom.js";
import { baseCurrency, digitsOf, ledgerDay, merchantKey, money, requestOf } from "./entry.js";
import { fillForm } from "./form.js";
import { clearDone, clearNews, dismissAction, notify } from "./messages.js";
import { app, categoryOf, isForeign, nameOfDay, nameOrId, page } from "./page.js";
import { isUnsettled } from "./pending.js";
import { keep, recorded, sendNow, settling, waiting } from "./sending.js";
import { t } from "./text.js";

const keyOf = ({ categoryId, merchant }) => `${categoryId} ${merchantKey(merchant)}`;

function payments(entries, month) {
  const paid = new Set();
  for (const entry of entries) {
    if (entry.merchant && entry.amount > 0 && !entry.deletedAt && entry.spentOn.startsWith(month)) {
      paid.add(keyOf(entry));
    }
  }
  return paid;
}

export function billsAgree({ bills, month }, expenses) {
  const paid = payments(expenses, month);
  return bills.every((bill) => bill.isRecorded === paid.has(keyOf(bill)));
}

function inFlight(entries, epoch) {
  return entries.filter((held) => held.epoch === epoch && isUnsettled(held)).map(requestOf);
}

// Those of this month that are neither recorded nor on their way to be.
function dueBills() {
  const { month, bills } = page.bills;

  if (page.ledger?.status !== "active" || !ledgerDay().startsWith(month)) {
    return [];
  }

  const paid = payments([...inFlight(waiting, page.ledger.epoch), ...recorded], month);
  return bills.filter((bill) => !bill.isRecorded && bill.skippedMonth !== month && !paid.has(keyOf(bill)));
}

export function renderBills() {
  const due = dueBills();
  $("show-bills").hidden = due.length === 0;
  $("show-bills").textContent = t.bill.due(due.length);
  redraw("bills", [due, page.categories, page.ledger?.epoch, page.bills.month], () => due.map(makeBill));
}

// A receipt can fade, or a warning can wrap to another line above a one-tap payment.
const shifted = new ResizeObserver(() => {
  if (!$("bills").hidden) hold($("bills"));
});
shifted.observe($("messages"));
shifted.observe($("status").querySelector(".badges"));
shifted.observe($("waiting"));

const isCurrent = (epoch, month) => epoch === page.ledger?.epoch && ledgerDay().startsWith(month);

function makeBill(bill) {
  const { categoryId, merchant, amount } = bill;
  const category = categoryOf(categoryId);
  const epoch = page.ledger.epoch;
  const month = page.bills.month;
  const whenCurrent = (act) => (event) => {
    if (event.currentTarget.isConnected && isCurrent(epoch, month)) act(bill);
    else app.refresh();
  };
  const item = action("", whenCurrent(openBill));
  item.className = "item";
  item.append(makeWhat(category?.icon ?? "", merchant, category?.name));
  const record =
    amount === null
      ? action(t.bill.enterAmount, whenCurrent(startBill))
      : action(t.form.record(money(amount)), whenCurrent(recordBill));
  record.setAttribute("aria-label", t.bill.action(merchant, record.textContent));
  const row = element("li", "bill");
  row.append(item, record);
  return row;
}

function recordBill(bill, confirmed = false) {
  const { id, categoryId, merchant, amount } = bill;
  const { epoch } = page.ledger;
  const { month } = page.bills;
  const matches = (entry) =>
    !entry.deletedAt && !entry.merchant && entry.categoryId === categoryId &&
    entry.amount === amount && entry.spentOn.startsWith(month);
  // Foreign amounts in the outbox have not yet been converted.
  const pendingMatch = (entry) => !isForeign(entry) && matches(entry);

  function ask(possible, verify) {
    const price = money(amount);
    const question = verify(nameOrId(categoryId), price, nameOfDay(possible.spentOn), merchant);
    askBefore(question, t.form.record(price), () => {
      if (isCurrent(epoch, month)) recordBill(bill, true);
    });
  }

  if (!confirmed) {
    const booked = [...page.currentExpenses, ...recorded].find(matches);
    if (booked) return ask(booked, t.bill.verify);
    const pending = inFlight(waiting, epoch).find(pendingMatch);
    if (pending) return ask(pending, t.bill.verifyWaiting);
  }

  // Another tab may have queued a payment since this page read the outbox.
  let possible;
  function canAdd(entries) {
    const pending = inFlight(entries, epoch);
    if (payments(pending, month).has(keyOf(bill))) return false;
    if (!confirmed) possible = pending.find(pendingMatch);
    return !possible;
  }

  function onBlocked() {
    if (!isCurrent(epoch, month)) return;
    if (possible) return ask(possible, t.bill.verifyWaiting);
    notify(t.bill.waiting, { isProblem: true, actions: [dismissAction()] });
  }

  return settling(async () => {
    holdPage(); // what moves up now must not take the second half of a double tap
    const entry = await keep(
      { billId: id, digits: digitsOf(amount), currency: baseCurrency, categoryId, merchant, spentOn: ledgerDay() },
      { canAdd, onBlocked },
    );
    if (entry !== null) {
      clearDone();
      sendNow(entry);
    }
  });
}

function startBill({ id, categoryId, merchant }) {
  if (!page.isBusy && !page.isStuck && page.ledger !== null) {
    clearNews();
    fillForm(t.form.bill, { sourceId: id, currency: baseCurrency, merchant, categoryId });
  }
}

export const billDialog = createSettings(createBill);

// The reminder of what this entry pays, or that it could have.
export function openBill(expense) {
  const { month, bills } = page.bills;
  const { categoryId, merchant, amount } = expense;
  const key = keyOf(expense);
  const known = bills.find((bill) => keyOf(bill) === key);
  const name = `${nameOrId(categoryId)} ${merchant}`;
  billDialog.open({ bill: known ?? { categoryId, merchant, amount, skippedMonth: null }, month, name });
}
