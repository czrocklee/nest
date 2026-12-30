// The dialog that shows and changes the monthly budget. A change is previewed
// first and then confirmed (design §8.1). It names the revision of the budget it
// was previewed against, so sending it again can never apply it twice.

import { createDialog, outcomeOf, versionOutcome } from "./dialog.js";
import { $, action, element, listItem } from "./dom.js";
import { digitsOf, groupDigits, money, monthOf, parseBudget, shiftMonth, signedMoney, ledgerDay } from "./entry.js";
import { longMonth, t } from "./text.js";

// The button that confirms stands where the one for the preview was, so it does
// nothing for this long: the second of a double tap must not save.
const kPreviewMs = 600;

const isMonth = (text) => /^\d{4}-(0[1-9]|1[0-2])$/.test(text);

const isBudget = (body) =>
  Number.isInteger(body?.revision) &&
  Array.isArray(body.changes) &&
  body.changes.length > 0 &&
  body.changes.every(({ effectiveMonth, amount }) => isMonth(effectiveMonth) && Number.isInteger(amount));

const isPreview = (body) =>
  isMonth(body?.asOfMonth) &&
  isMonth(body.affectedFrom) &&
  (body.affectedUntil === null || isMonth(body.affectedUntil)) &&
  Number.isInteger(body.deltaBase) &&
  Number.isInteger(body.deltaRemainingAsOf);

// With absolute months, so it stays true however long it is on show.
export function describePreview({ asOfMonth, affectedFrom, affectedUntil, deltaBase, deltaRemainingAsOf }, currency) {
  const difference = (amount) => (amount === 0 ? t.budget.unchanged : signedMoney(amount, currency));
  const last = affectedUntil === null ? null : shiftMonth(affectedUntil, -1);
  const range =
    last === null
      ? t.budget.since(longMonth(affectedFrom))
      : last === affectedFrom
        ? t.budget.only(longMonth(affectedFrom))
        : t.budget.between(longMonth(affectedFrom), longMonth(last));
  return t.budget.effect(range, difference(deltaBase), longMonth(asOfMonth), difference(deltaRemainingAsOf));
}

const nameOf = ({ month, amount }, currency) =>
  amount === null ? t.budget.removal(longMonth(month)) : t.budget.change(longMonth(month), money(amount, currency));

const changeAt = (budget, month) => budget?.changes.find(({ effectiveMonth }) => effectiveMonth === month);

// Whether the budget is as this edit wants it.
function holds(budget, { month, amount }) {
  const change = changeAt(budget, month);
  return amount === null ? change === undefined : change?.amount === amount;
}

export function createBudget(host) {
  const { page, onStale } = host;
  // Only a preview of this revision can be confirmed. A null amount deletes the change.
  const dialog = createDialog("budget", host, {
    describe,
    submit: () => dialog.session.edit === null ? preview(typed()) : confirm(),
  });

  const typedMonth = () => $("budget-month").value.trim();

  function typed(month = typedMonth()) {
    const amount = parseBudget($("budget-amount").value, dialog.session.context.baseCurrency);
    return isMonth(month) && month >= dialog.session.startMonth && amount !== null ? { month, amount } : null;
  }

  function makeRow({ effectiveMonth, amount, setBy, setByName }) {
    const { baseCurrency } = dialog.session.context;
    const button = action("", () => {
      $("budget-month").value = effectiveMonth;
      $("budget-amount").value = groupDigits(digitsOf(amount, baseCurrency));
      dialog.markClean();
      drop();
    });
    button.append(
      element("span", "", t.budget.since(longMonth(effectiveMonth))),
      element("span", "", setBy === page.me.email ? t.me : setByName),
      element("span", "", money(amount, baseCurrency)),
    );
    return listItem(button);
  }

  function describe() {
    const { budget, context, isBusy, isOver } = dialog.session;
    const edit = isOver ? null : dialog.session.edit;
    const month = typedMonth();
    const wanted = budget === null ? null : typed(month);
    const isPending = budget !== null && dialog.isPending(budget.revision);
    $("budget-preview").textContent = edit?.text ?? "";
    $("budget-remove").hidden = changeAt(budget, month) === undefined || month === budget.changes[0].effectiveMonth;
    $("budget-remove").disabled = isBusy || isOver || edit?.amount === null;
    return edit === null
      ? { isPending, isReady: wanted !== null && (isPending || !holds(budget, wanted)), label: t.budget.preview }
      : {
          isPending,
          isReady: true,
          label: edit.amount === null ? t.budget.confirmRemoval : t.budget.confirm(money(edit.amount, context.baseCurrency)),
        };
  }

  function show(budget) {
    dialog.session.budget = budget;
    dialog.session.isLoaded = true;
    $("budget-changes").replaceChildren(...budget.changes.map(makeRow));
  }

  // What was previewed is no longer what the fields say.
  function drop() {
    dialog.session.edit = null;
    dialog.session.status = "";
    dialog.render();
  }

  // reason tells why the preview is made again, if it is.
  async function preview({ month, amount }, reason = "") {
    const { revision } = dialog.session.budget;
    dialog.session.edit = null;
    dialog.session.status = reason;
    const op = amount === null ? "delete" : "put";
    const { reply, isShown } = await dialog.ask("/api/budget-changes/preview", {
      method: "POST",
      body: JSON.stringify({ expectedRevision: revision, op, month, amount: amount ?? undefined }),
    });

    if (!isShown) {
      return;
    }

    if (reply.status === 200 && isPreview(reply.body)) {
      dialog.session.edit = {
        month,
        amount,
        asOfMonth: reply.body.asOfMonth,
        text: describePreview(reply.body, dialog.session.context.baseCurrency),
      };
      dialog.rest(kPreviewMs);
    } else if (reply.body?.error?.code === "budget_revision_conflict" && isBudget(reply.body)) {
      show(reply.body);
      dialog.session.status = t.budget.listChanged;
      onStale();
    } else {
      const outcome = outcomeOf(reply);

      if (t.dialog.refusals[outcome] !== undefined) {
        dialog.end(t.dialog.refusals[outcome], outcome);
        return;
      }

      dialog.session.status = t.budget.noPreview;
    }

    dialog.render();
  }

  async function confirm() {
    const { budget, context, edit } = dialog.session;
    const { month, amount, asOfMonth } = edit;
    const isDeletion = amount === null;
    const path = `/api/budget-changes/${month}`;
    const expected = { expectedRevision: budget.revision, expectedAsOfMonth: asOfMonth };
    const answer = await dialog.send({
      key: budget.revision,
      label: nameOf(edit, context.baseCurrency),
      content: { month, amount },
      path: isDeletion ? `${path}?${new URLSearchParams(expected)}` : path,
      options: isDeletion
        ? { method: "DELETE" }
        : { method: "PUT", body: JSON.stringify({ ...expected, amount }) },
      read({ status, body }) {
        const code = body?.error?.code;
        const isAnswer = status === 200 || (status === 409 && code === "budget_revision_conflict");
        if (code === "preview_stale") return { outcome: "stale" };
        return isAnswer && isBudget(body) ? { state: body } : null;
      },
      match: (now) => versionOutcome(budget.revision, now.revision, holds(now, edit)),
    });
    const { outcome, state, isShown } = answer;

    if (!isShown) {
      dialog.report(answer, {
        done: t.budget.done,
        possible: t.budget.possible,
        refused: t.budget.refused,
        check: t.budget.check,
        reason: t.budget.reopen,
      });
      return;
    }

    if (outcome === "stale") {
      await preview(edit, t.budget.newMonth);
      return;
    }

    if (outcome !== "done" && outcome !== "changed") {
      dialog.fail(answer, t.budget.again);
      return;
    }

    show(state);
    onStale();

    if (!holds(state, edit)) {
      await preview(edit, t.budget.changed);
      return;
    }

    dialog.session.edit = null;
    dialog.markClean();
    dialog.session.status =
      outcome === "changed" ? t.budget.isSoAlready : isDeletion ? t.budget.removed : t.budget.saved;
    dialog.render();
  }

  $("budget-fields").addEventListener("input", drop);
  $("budget-remove").addEventListener("click", () => preview({ month: typedMonth(), amount: null }));
  return {
    render: dialog.render,
    async open() {
      const month = monthOf(ledgerDay());
      const { startMonth } = page.ledger;
      dialog.open({ startMonth, budget: null, edit: null });
      $("budget-changes").replaceChildren();
      $("budget-month").min = startMonth;
      $("budget-month").value = month < startMonth ? startMonth : month;
      $("budget-amount").value = "";
      dialog.markClean();
      const budget = dialog.readList(await dialog.ask("/api/budget-changes"), isBudget, t.budget.unread);
      if (budget) {
        show(budget);
        dialog.render();
      }
    },
  };
}
