import { createDialog, versionOutcome } from "./dialog.js";
import { $, kConflictMs, textLimit } from "./dom.js";
import { digitsOf, groupDigits, lineOf, parseAmount, signedMoney, ledgerDay } from "./entry.js";
import { t } from "./text.js";

const kMaxAdjustment = 100_000_000;

const isAdjustment = (body) =>
  Number.isInteger(body?.id) &&
  typeof body.requestId === "string" &&
  Number.isInteger(body.amount) &&
  typeof body.reason === "string" &&
  typeof body.madeOn === "string" &&
  Number.isInteger(body.version) &&
  (body.deletedAt === null || typeof body.deletedAt === "string");

const labelOf = ({ reason, amount }, currency) => `${reason} ${signedMoney(amount, currency)}`;
const isSame = (adjustment, content) =>
  ["amount", "reason", "madeOn"].every((field) => adjustment[field] === content[field]);

// A null target adds an adjustment; null content deletes one.
export function matchEdit(now, { before, content, requestId }) {
  if (now.requestId !== requestId) return null;
  const matches = content === null ? now.deletedAt !== null : now.deletedAt === null && isSame(now, content);
  return versionOutcome(before === null ? null : before.version, now.version, matches);
}

// The date is told only of what someone else may have changed.
const stateOf = (adjustment, currency) => `${adjustment.madeOn} ${labelOf(adjustment, currency)}`;

export function createAdjustment(host) {
  const { page } = host;
  const dialog = createDialog("adjustment", host, { describe, submit: () => save(typed()), tellAdded });

  function fill({ amount, reason, madeOn }) {
    $("adjustment-amount").value = amount === 0 ? "" : groupDigits(digitsOf(amount, dialog.session.context.baseCurrency));
    $("adjustment-in").checked = amount >= 0;
    $("adjustment-out").checked = amount < 0;
    $("adjustment-reason").value = reason;
    $("adjustment-date").value = madeOn;
    dialog.markClean();
  }

  const typed = () => ({
    amount: ($("adjustment-out").checked ? -1 : 1) *
      parseAmount($("adjustment-amount").value, kMaxAdjustment, dialog.session.context.baseCurrency),
    reason: lineOf($("adjustment-reason").value),
    madeOn: $("adjustment-date").value,
  });

  const reasonLimit = textLimit("adjustment-reason", t.reason);
  const isValid = ({ amount, reason }) =>
    amount !== 0 && reason !== "" && !reasonLimit(reason) && $("adjustment-date").validity.valid;

  function describe() {
    const { target, isBusy, isOver, isSettling } = dialog.session;
    $("adjustment-title").textContent = target === null ? t.adjustment.add : t.adjustment.change;
    $("adjustment-remove").hidden = target === null;
    $("adjustment-remove").disabled = isBusy || isOver || isSettling;
    return dialog.describeEdit(typed(), isValid, isSame);
  }

  function tellAdded(content, now, currency = "JPY") {
    const label = labelOf(content, currency);
    if (now === null) {
      return [t.join(t.about(t.dialog.refusals.restored, label), t.adjustment.check), true];
    }
    if (now.createdBy !== page.me.email) {
      return [t.about(t.adjustment.taken, label), true];
    }
    const deleted = typeof now.deletedAt === "string";
    if (isSame(now, content)) {
      return [t.about(deleted ? t.adjustment.addedThenDeleted : t.adjustment.added, label), deleted];
    }
    const state = stateOf(now, currency);
    const reason = deleted ? t.adjustment.wasOther(state) : t.dialog.now(state);
    return [t.join(t.about(t.adjustment.other, label), reason), true];
  }

  async function save(content) {
    const { target: before, requestId, context: { baseCurrency } } = dialog.session;
    const isNew = before === null;
    const refusalOf = (now) => now.deletedAt !== null
      ? t.adjustment.gone
      : t.adjustment[isNew ? "alreadyAdded" : "changed"](stateOf(now, baseCurrency));
    const edit = { before, content, requestId };
    const answer = await dialog.sendEdit("/api/adjustments", content, {
      label: labelOf(content ?? before, baseCurrency),
      read({ status, body }) {
        const now = status === 200 ? body : body?.adjustment;
        const isConflict = status === 409 && body?.error?.code === (isNew ? "request_id_conflict" : "version_conflict");
        return (status === 200 || isConflict) && isAdjustment(now) ? { state: now } : null;
      },
      match(now) {
        const outcome = matchEdit(now, edit);
        return outcome === "done" && isNew && now.createdBy !== page.me.email ? "changed" : outcome;
      },
    });
    const { outcome, state: now, isKept, isShown } = answer;
    if (outcome === "done" || !isShown) {
      if (isShown) dialog.close();
      dialog.report(answer, {
        done: content === null ? t.adjustment.removed : t.adjustment.saved,
        possible: isNew ? t.adjustment.maybeAdded : t.adjustment.maybeChanged,
        refused: isNew ? t.adjustment.notAdded : t.adjustment.notChanged,
        check: isKept ? t.adjustment.reopen : t.adjustment.check,
        reason: !isNew && outcome === "changed" && refusalOf(now),
      });
      return;
    }

    if (outcome !== "changed") return dialog.fail(answer, t.adjustment.again);
    if (isNew && now.createdBy !== page.me.email) return dialog.end(t.adjustment.taken, outcome);
    if (now.deletedAt !== null) return dialog.end(t.adjustment.gone, "deleted");

    // Keep what was typed for a separate overwrite decision. A deletion
    // has no draft to keep.
    dialog.session.isStale = true;
    dialog.session.target = now;
    if (content === null) fill(now);
    const say = content === null
      ? t.adjustment.removeAgain
      : isSame(now, content) ? t.dialog.asTyped : t.dialog.saveAgain;
    dialog.session.status = say(refusalOf(now));
    dialog.rest(kConflictMs);
    dialog.render();
  }

  $("adjustment-fields").addEventListener("input", () => {
    dialog.session.status = reasonLimit(typed().reason);
    dialog.render();
  });
  $("adjustment-remove").addEventListener("click", () => save(null));

  return {
    render: dialog.render,
    // Without a target it adds a new one. context is the member and epoch the
    // target was read under.
    async open(target = null, context) {
      const { startMonth } = page.ledger;
      dialog.open({ target }, context);
      const next = target === null ? await dialog.nextAddition() : { requestId: target.requestId, content: target };
      if (next === undefined) {
        return;
      }

      const blank = { amount: 0, reason: "", madeOn: ledgerDay() };
      if (next === null) {
        fill(blank);
        dialog.end(t.adjustment.unreadable, "storage");
        return;
      }

      const { requestId, content, addedId } = next;
      const status = target === null && content !== null
        ? t.adjustment.lastUnknown
        : addedId ? t.adjustment.lastAdded : "";
      Object.assign(dialog.session, { requestId, isLoaded: true, status });

      $("adjustment-date").min = `${startMonth}-01`;
      $("adjustment-date").max = blank.madeOn;
      fill(content ?? blank);
      dialog.rest();
      dialog.render();
    },
    pending: dialog.pending,
    observe: (adjustments, read) => dialog.observeAdditions(adjustments, (item) => item, read),
  };
}
