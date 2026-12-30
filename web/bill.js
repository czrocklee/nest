// Monthly reminders, including unanswered changes after the dialog closes (§7.8).

import { createDialog, outcomeOf } from "./dialog.js";
import { $ } from "./dom.js";
import { digitsOf, groupDigits, ledgerDay, maxEnteredAmount, merchantKey, money, monthOf, parseAmount } from "./entry.js";
import { longMonth, t } from "./text.js";

export const billKey = ({ categoryId, merchant }) => `${categoryId} ${merchantKey(merchant)}`;

function outcomeFor(reply, bill, change) {
  const { status, body } = reply;
  if (status !== 200 || !Array.isArray(body?.bills) || typeof body.month !== "string") return outcomeOf(reply);
  const key = billKey(bill);
  const row = body.bills.find((it) => typeof it?.merchant === "string" && billKey(it) === key);
  const matches = change === null ? !row : row?.amount === change.amount && row.skippedMonth === change.skippedMonth;
  return matches ? "saved" : "unknown";
}

// Only a full refresh publishes a list: a write reply can predate a newer
// change, a payment, or even a replacement ledger.
export function createBill(host) {
  const { call, onResult, onStale, page } = host;
  const pending = new Map();
  const isCurrent = (month) => month === page.bills.month && month === monthOf(ledgerDay());
  const dialog = createDialog("bill", host, {
    describe,
    // One left out this month is due again.
    submit: () => write({ amount: typed(), skippedMonth: null }),
  });

  // An amount that differs each month is null, and one that is none undefined.
  function typed() {
    const text = $("bill-amount").value;
    if (text.trim() === "") return null;
    // By the ledger of the dialog, which may have been replaced since.
    const { baseCurrency } = dialog.session.context;
    return parseAmount(text, maxEnteredAmount(baseCurrency, baseCurrency), baseCurrency) ?? undefined;
  }

  function describe() {
    const { bill, name, month, isBusy, isOver, isSettling } = dialog.session;
    const isKnown = bill.id !== undefined;
    const isHeld = isBusy || isOver || isSettling || page.isStuck;
    const isSkipped = bill.skippedMonth === month;
    $("bill-remove").hidden = !isKnown;
    $("bill-remove").disabled = isHeld;
    $("bill-skip").hidden = !isKnown || bill.isRecorded || isSkipped;
    $("bill-skip").disabled = isHeld;
    const isPending = pending.has(dialog.session.key);
    if (isSkipped && !isCurrent(month)) {
      $("bill-name").textContent = t.join(t.bill.skippedIn(name, longMonth(month)), t.bill.newMonth);
      return { isReady: false, isPending, label: t.save };
    }
    $("bill-name").textContent = isSkipped ? t.bill.nameSkipped(name) : name;
    return { isReady: typed() !== undefined, isPending, label: isSkipped ? t.bill.unskip : isKnown ? t.save : t.bill.title };
  }

  const put = ({ categoryId, merchant }, { amount, skippedMonth }) => ({
    method: "PUT",
    body: JSON.stringify({ categoryId, merchant, amount, skippedMonth }),
  });

  function begin({ key, context, name }, change) {
    const attempts = pending.get(key) ?? [];
    const ticket = { key, name, epoch: context.epoch, previous: attempts.at(-1)?.previous };
    if (change === null) ticket.news = t.bill.removed(name);
    else if (change.skippedMonth) ticket.news = t.bill.skippedIn(name, longMonth(change.skippedMonth));
    else ticket.news = t.bill.saved(name, change.amount === null ? null : money(change.amount, context.baseCurrency));
    attempts.push(ticket);
    pending.set(key, attempts);
    return ticket;
  }

  // A success supersedes earlier attempts at this reminder. A refusal rules
  // out only its own send, even when the earlier answer is still on the way.
  function finish(ticket, outcome) {
    const attempts = pending.get(ticket.key);
    const index = attempts?.indexOf(ticket) ?? -1;
    if (index < 0) return false;
    const latest = index === attempts.length - 1;
    if (outcome === "saved") {
      attempts.splice(0, index + 1);
      // A retry still in flight may be refused. Keep the confirmed amount,
      // which need not be what the retry asked for.
      for (const later of attempts) later.previous = ticket.news;
    } else if (outcome !== "unknown") {
      attempts.splice(index, 1);
    }
    if (!attempts.length) pending.delete(ticket.key);
    return latest && ticket.epoch === page.ledger?.epoch;
  }

  function tellUnanswered({ key, name, isStale }) {
    onResult(key, t.bill.unanswered(name), true);
    if (!isStale) onStale();
  }

  // From the message about it, when the dialog is gone.
  async function undoSkip({ bill, name, context, key, month }) {
    if (page.isStuck || context.epoch !== page.ledger?.epoch) return;
    if (!isCurrent(month)) {
      onResult(key, t.bill.newMonth, true);
      onStale();
      return;
    }

    const change = { amount: bill.amount, skippedMonth: null };
    const ticket = begin({ name, context, key }, change);
    const reply = await call("/api/bills", context, put(bill, change));
    const outcome = outcomeFor(reply, bill, change);
    if (!finish(ticket, outcome) || outcome === "saved") {
      onStale();
    } else {
      tellUnanswered(ticket);
    }
  }

  // A null change deletes the bill.
  async function write(change) {
    const { bill, name, context, key, month } = dialog.session;
    if (change && (change.skippedMonth || bill.skippedMonth === month) && !isCurrent(month)) {
      dialog.end(t.bill.newMonth);
      return;
    }
    dialog.session.status = "";
    const ticket = begin(dialog.session, change);
    const { reply, isShown } = change === null
      ? await dialog.ask(`/api/bills/${bill.id}`, { method: "DELETE" })
      : await dialog.ask("/api/bills", put(bill, change));
    const outcome = outcomeFor(reply, bill, change);
    if (!finish(ticket, outcome)) {
      if (isShown) {
        dialog.end(t.dialog.checkLast, "restored");
      }
      onStale();
      return;
    }

    if (outcome === "saved") {
      onStale();

      let undo;
      if (change?.skippedMonth && reply.body.month === month && isCurrent(month)) {
        const kept = { ...bill, amount: change.amount };
        undo = () => undoSkip({ bill: kept, name, context, key, month });
      }
      onResult(key, ticket.news, false, undo);
      if (isShown) {
        dialog.close();
      }
      return;
    }

    const inDoubt = pending.has(key);
    const reason = outcome === "rejected" ? t.rejections[reply.body.error.code] : t.dialog.refusals[outcome];
    let status = t.bill.again;
    if (reason && !inDoubt && ticket.previous) {
      status = t.bill.refusedAfterSave(reason, ticket.previous);
      onResult(key, status, true);
    } else if (!isShown) {
      tellUnanswered(ticket);
      return;
    } else if (reason && inDoubt) {
      status = t.dialog.refusedInDoubt(reason);
    } else if (reason) {
      status = outcome === "rejected" ? reason : t.dialog.refused(reason);
    }

    if (!isShown) {
      onStale();
    } else if (t.dialog.refusals[outcome] !== undefined) {
      dialog.end(status, outcome);
    } else {
      dialog.session.status = status;
      dialog.render();
    }
  }

  $("bill-amount").addEventListener("input", dialog.render);
  $("bill-remove").addEventListener("click", () => write(null));
  $("bill-skip").addEventListener("click", () => {
    const { bill, month } = dialog.session;
    const amount = typed();
    write({ amount: amount === undefined ? bill.amount : amount, skippedMonth: month });
  });
  return {
    render: dialog.render,
    // Of a bill in the list for this month, or a new one, which has no ID yet.
    open({ bill, month, name }) {
      const key = `${page.ledger.epoch} ${billKey(bill)}`;
      onResult(key, "", false);
      dialog.open({ bill, month, name, key, isLoaded: true });
      const mine = dialog.session;
      $("bill").addEventListener("close", () => {
        if (!mine.isBusy && pending.has(key)) tellUnanswered(mine);
      }, { once: true });
      const { baseCurrency } = dialog.session.context;
      $("bill-amount").value = bill.amount === null ? "" : groupDigits(digitsOf(bill.amount, baseCurrency));
      dialog.markClean();
      dialog.rest();
      dialog.render();
    },
  };
}
