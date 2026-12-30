// Monthly reminders, including unanswered changes after the dialog closes (§7.8).

import { $ } from "./dom.js";
import { digitsOf, groupDigits, maxEnteredAmount, merchantKey, money, parseAmount } from "./entry.js";
import { createDialog, kRefusals, outcomeOf } from "./settings.js";
import { t } from "./text.js";

const isSaved = ({ status, body }) => status === 200 && Array.isArray(body?.bills) && typeof body.month === "string";

// Only a full refresh publishes a list: a write reply can predate a newer
// change, a payment, or even a replacement ledger.
export function createBill(host) {
  const { call, onResult, onStale, page } = host;
  const latest = new Map();
  let unanswered = null;
  const dialog = createDialog("bill", host, {
    describe,
    // One left out this month is due again.
    submit: () => write({ amount: typed(), skippedMonth: null }),
  });

  // An amount that differs each month is null, and one that is none undefined.
  function typed() {
    const text = $("bill-amount").value;
    if (text.trim() === "") return null;
    const { baseCurrency } = dialog.session.context;
    const max = maxEnteredAmount(baseCurrency, baseCurrency);
    return parseAmount(text, max, baseCurrency) ?? undefined;
  }

  function describe() {
    const { bill, month, isBusy, isOver, isSettling } = dialog.session;
    const isKnown = bill.id !== undefined;
    const isHeld = isBusy || isOver || isSettling || host.isStuck();
    const isSkipped = bill.skippedMonth === month;
    $("bill-remove").hidden = !isKnown;
    $("bill-remove").disabled = isHeld;
    $("bill-skip").hidden = !isKnown || bill.isRecorded || isSkipped;
    $("bill-skip").disabled = isHeld;
    return { isReady: typed() !== undefined, label: isSkipped ? t.bill.unskip : isKnown ? t.save : t.bill.title };
  }

  const put = ({ categoryId, merchant }, { amount, skippedMonth }) => ({
    method: "PUT",
    body: JSON.stringify({ categoryId, merchant, amount, skippedMonth }),
  });

  // A later change supersedes only this reminder, even when it has no ID yet.
  function begin({ bill, context, name }) {
    const key = `${context.epoch} ${bill.categoryId} ${merchantKey(bill.merchant)}`;
    const ticket = { key, name, epoch: context.epoch };
    latest.set(key, ticket);
    return ticket;
  }

  function finish(ticket) {
    if (latest.get(ticket.key) !== ticket) {
      return false;
    }
    latest.delete(ticket.key);
    return ticket.epoch === page.ledger?.epoch;
  }

  function tellUnanswered({ key, name }) {
    onResult(key, t.bill.unanswered(name), true);
    onStale();
  }

  // From the message about it, when the dialog is gone.
  async function undoSkip({ bill, name, context }) {
    if (host.isStuck() || context.epoch !== page.ledger?.epoch) return;

    const ticket = begin({ bill, name, context });
    const reply = await call("/api/bills", context, put(bill, { amount: bill.amount, skippedMonth: null }));

    if (!finish(ticket) || isSaved(reply)) {
      onStale();
    } else {
      tellUnanswered(ticket);
    }
  }

  // A null change deletes the bill.
  async function write(change) {
    const { bill, name, context } = dialog.session;
    dialog.session.status = "";
    const ticket = begin(dialog.session);
    const { reply, isShown } = change === null
      ? await dialog.ask(`/api/bills/${bill.id}`, { method: "DELETE" })
      : await dialog.ask("/api/bills", put(bill, change));
    if (!finish(ticket)) {
      if (isShown) {
        dialog.end(t.dialog.checkLast, "restored");
      }
      onStale();
      return;
    }
    if (isShown) {
      unanswered = null;
    }

    if (isSaved(reply)) {
      onStale();

      if (change?.skippedMonth) {
        const kept = { ...bill, amount: change.amount };
        onResult(ticket.key, t.bill.skipped(name), false, () => undoSkip({ bill: kept, name, context }));
      } else {
        const amount = change?.amount ?? null;
        const news = change === null
          ? t.bill.removed(name)
          : t.bill.saved(name, amount === null ? null : money(amount, context.baseCurrency));
        onResult(ticket.key, news, false);
      }
      if (isShown) {
        dialog.close();
      }
      return;
    }

    if (!isShown) {
      tellUnanswered(ticket);
      return;
    }

    const outcome = outcomeOf(reply);

    if (kRefusals[outcome] !== undefined) {
      dialog.end(t.dialog.refused(kRefusals[outcome]), outcome);
      return;
    }

    unanswered = outcome === "rejected" ? null : ticket;
    dialog.session.status = outcome === "rejected" ? t.rejections[reply.body.error.code] : t.bill.again;
    dialog.render();
  }

  $("bill-amount").addEventListener("input", dialog.render);
  $("bill-remove").addEventListener("click", () => write(null));
  $("bill-skip").addEventListener("click", () => {
    const { bill, month } = dialog.session;
    const amount = typed();
    write({ amount: amount === undefined ? bill.amount : amount, skippedMonth: month });
  });
  // The list still has the bill as it was before the change that got no answer.
  $("bill").addEventListener("close", () => {
    if (unanswered !== null) {
      tellUnanswered(unanswered);
      unanswered = null;
    }
  });
  return {
    render: dialog.render,
    // Of a bill in the list for this month, or a new one, which has no ID yet.
    open({ bill, month, name }) {
      dialog.open({ bill, month, name, isLoaded: true });
      $("bill-name").textContent = bill.skippedMonth === month ? t.bill.nameSkipped(name) : name;
      const { baseCurrency } = dialog.session.context;
      $("bill-amount").value = bill.amount === null ? "" : groupDigits(digitsOf(bill.amount, baseCurrency));
      dialog.markClean();
      dialog.rest();
      dialog.render();
    },
  };
}
