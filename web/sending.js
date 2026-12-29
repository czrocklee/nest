// Entries on their way from the form into the ledger, by way of the outbox on
// this device, and what a person has to settle (design §10.1).

import { $, action, askBefore, element, holdPage, listItem, makeWhat, redraw } from "./dom.js";
import {
  baseOf,
  classifyAbandon,
  classifyReply,
  digitsOf,
  entered,
  freezeRequest,
  isSameMerchant,
  money,
  ledgerDay,
  requestOf,
} from "./entry.js";
import { change, clock, draft, fillForm, isInForm, leaveDraft, readyDraft, renderDraft } from "./form.js";
import { clearComplaint, clearNotice, clearPending, clearReceipt, dismissAction, notify, toast } from "./messages.js";
import {
  amountsOf,
  app,
  call,
  categoryOf,
  dayLabel,
  eventTitle,
  labelFor,
  labelOf,
  nameOfCategory,
  nameOrId,
  page,
  read,
  SignedOut,
} from "./page.js";
import { isSame, isUnsettled, Outbox } from "./pending.js";
import { t } from "./text.js";
import { failSample, renderSamples, sampleOf, stopClock } from "./timings.js";
import { askAbout } from "./twins.js";

// The signed-in member's entries that are not known to be recorded: where they
// are kept, and what that held when last read.
export let outbox = null;
export let waiting = [];

export function startSending(opened) {
  outbox = opened;
  sendWaiting();
}

const reload = () => location.reload();
const reloadAction = () => action(t.reload, reload);
export const hasOnlyCopy = () => outbox?.isVolatile && (waiting.length > 0 || page.isBusy);
const inQueue = (entry) => waiting.find((held) => isSame(held, entry));

export function memberChanged(entry) {
  if (hasOnlyCopy()) {
    notify(t.session.switchBack(waiting.length), {
      isProblem: true,
      actions: [action(t.session.signIn, signIn), dismissAction()],
    });
  } else if (entry !== undefined) {
    notify(t.session.otherMember(labelOf(entry)), { isProblem: true, actions: [reloadAction()] });
  } else {
    reload();
  }
}

// Loading the page leads through the login and back to what is waiting. Without
// storage, another tab keeps this page and its entries alive.
export const signIn = () => (outbox?.isVolatile ? window.open("/", "_blank") : reload());

export function showSignedOut() {
  const count = outbox?.isVolatile ? waiting.length : waiting.filter(({ review }) => review === undefined).length;
  notify(t.session.signedOut(count, outbox?.isVolatile), {
    isProblem: true,
    actions: [action(t.session.signIn, signIn), dismissAction()],
  });
}

// Without its storage the page cannot tell whether earlier entries are waiting, so
// it asks before going on.
let isStorageWaived = false;

export async function openOutbox(member) {
  if (isStorageWaived) {
    return Outbox.inMemory(member);
  }

  try {
    return await Outbox.open(member);
  } catch (error) {
    console.error(error);
    notify(t.storage.unreadable, {
      isProblem: true,
      actions: [
        reloadAction(),
        action(t.storage.goOn, () => {
          isStorageWaived = true;
          readAgain();
        }),
      ],
    });
    return null;
  }
}

// ---------------------------------------------------------------- out of the form

function lock(error) {
  console.error(error);
  notify(t.storage.stuck, {
    isProblem: true,
    actions: [reloadAction()],
  });
  page.isStuck = true;
  renderDraft();
  // An open dialog keeps what was typed, but writes nothing more.
  app.dialogs.forEach((dialog) => dialog.render());
}

// Runs a step that takes an entry out of the form or back into it. Until it ends
// the form is locked and another tap does nothing.
export async function settling(step) {
  if (page.isBusy || page.isStuck) {
    return;
  }

  page.isBusy = true;
  renderDraft();

  const actions = $("notice-actions").querySelectorAll("button:enabled");
  for (const button of actions) button.disabled = true;

  try {
    await step();
  } catch (error) {
    lock(error);
  } finally {
    for (const button of actions) button.disabled = false;
    page.isBusy = false;
    renderDraft();
    renderSamples();
  }
}

// The one way to record an entry. It is done for the member once the device has
// it; sending goes on by itself. Returns null when it was not kept, and says why.
export async function keep(content, { canAdd, onBlocked } = {}) {
  const { epoch, startMonth, timeZone } = page.ledger;
  const context = { member: page.me.email, epoch, requestId: crypto.randomUUID() };
  const entry = {
    ...freezeRequest(content, context),
    startMonth,
    timeZone,
    categoryName: nameOfCategory(content.categoryId),
  };
  let kept;

  try {
    kept = await outbox.add(entry, content.corrects, canAdd);
  } catch (error) {
    if (!(error instanceof DOMException)) {
      throw error; // too late: it may have been kept
    }

    console.error(error);
    notify(t.storage.full, { isProblem: true, actions: [dismissAction()] });
    return null;
  }

  if (kept === null) {
    await readWaiting();
    holdPage();
    if (onBlocked !== undefined) {
      onBlocked();
      return null;
    }

    // The same tap must never change from a correction into an addition.
    const separate = action(t.entry.separate, () => {
      if (draft.corrects === content.corrects && !page.isBusy && !page.isStuck) {
        change({ corrects: null, mark: t.form.unfinished });
        holdPage();
      }
      clearNotice();
    });
    notify(t.entry.notReplaced, { isProblem: true, actions: [separate, dismissAction()] });
    return null;
  }

  waiting = kept;
  app.renderBills(); // it may be one of them
  return entry;
}

// The button is enabled only when the entry is whole, including its date.
const submit = (content) =>
  settling(async () => {
    // A draft offered in a replacement ledger may now be in its original one.
    const { corrects } = content;
    if (originalIsBack(corrects) && !(await abandon(corrects))) {
      return;
    }
    const entry = await keep(content);

    if (entry !== null) {
      stopClock(entry);
      leaveDraft();
      sendNow(entry);
    }
  });

// Entries on their first send. They show as waiting only when it fails or takes
// long, so that nothing flickers while all is well.
const fresh = new Map();
const kSlowMs = 2000;

export function sendNow(entry) {
  // A manual resend reuses the request ID, not the earlier attempt's deadline.
  const timer = setTimeout(() => {
    if (fresh.get(entry.requestId) === timer) showAsWaiting(entry);
  }, kSlowMs);
  fresh.set(entry.requestId, timer);
  notify(t.entry.recording(labelOf(entry)), { pending: entry });
  sendWaiting();
}

function showAsWaiting(entry) {
  if (!fresh.delete(entry.requestId)) return;
  renderWaiting();

  if (!inQueue(entry)) {
    notify(t.about(t.entry.settledElsewhere, labelOf(entry)));
    return;
  }

  // Firefox asks the member, so request persistence only when an entry actually waits.
  navigator.storage?.persist?.().catch(() => {});
  notify(t.entry.kept(labelOf(entry), outbox.isVolatile), {
    pending: entry,
    isProblem: outbox.isVolatile,
    actions: outbox.isVolatile ? [dismissAction()] : [],
  });
}

// Snapshot before the ledger request. An entry from a newer tab may arrive
// while it is in flight and must not be mistaken for one from an old ledger.
export function knownEpochs() {
  const epochs = outbox.pendingEpochs();
  if (page.ledger?.epoch) {
    epochs.add(page.ledger.epoch);
  }
  return epochs;
}

export async function reviewReplaced(epochs, current) {
  outbox.retire(epochs, current);
  if (epochs.size > 0) {
    await readWaiting(); // publish findings to other tabs before drawing the replacement
  }
}

async function readWaiting() {
  waiting = await outbox.read();
  renderWaiting();
}

// Returns false when another tab was faster, or the entry has got a finding that
// this page has not shown.
async function takeOut(entry) {
  const isTaken = await outbox.clear(entry);
  await readWaiting();
  return isTaken;
}

// ---------------------------------------------------------------- to the server

const kResendSeconds = [5, 15, 30, 60];
export let recorded = []; // what the lists do not have yet

// The first of them, which the lists have now.
export function forgetRecorded(count) {
  recorded = recorded.slice(count);
}

let resendRequested = false;
let failedRounds = 0;
let resendTimer = 0;

// Sending an entry again never records it twice, so every page may send all that
// is waiting at any time, and nobody has to look after a send that failed.
export async function sendWaiting() {
  resendRequested = true;

  if (page.isSending || outbox === null) {
    return;
  }

  clearTimeout(resendTimer);
  page.isSending = true;
  let isDone = true;

  while (resendRequested && !page.isStuck) {
    resendRequested = false;

    try {
      isDone = await sendRound();
    } catch (error) {
      console.error(error); // the storage: what it holds is only sent again
      isDone = false;
    }
  }

  page.isSending = false;
  failedRounds = isDone ? 0 : failedRounds + 1;

  if (!isDone) {
    const seconds = kResendSeconds[Math.min(failedRounds, kResendSeconds.length) - 1];
    // Coming back to the page sends too.
    resendTimer = setTimeout(() => document.hidden || sendWaiting(), seconds * 1000);
  }
}

function catchUp() {
  failedRounds = 0;
  app.refresh();
  sendWaiting();
}

function readAgain() {
  clearNotice();
  clearComplaint();
  catchUp();
}

export const readAgainAction = () => action(t.readAgain, readAgain);

// Sends each entry once, the oldest first. Returns whether trying again later is
// of no use.
async function sendRound() {
  const tried = new Set();
  const round = { recorded: 0, hasFinding: false };
  let settled = false;
  let isDone = true;

  for (;;) {
    await readWaiting();
    if (page.isStuck) {
      return true;
    }
    const entry = waiting.find(
      ({ requestId, review, epoch }) => review === undefined && !tried.has(requestId) && !outbox.isRetired(epoch),
    );

    if (entry === undefined) {
      break;
    }

    tried.add(entry.requestId);
    const reply = await call("/api/expenses", entry, { method: "POST", body: entry.body });

    if (page.isStuck) {
      break; // what became of it is asked again after loading
    }

    const outcome = classifyReply(reply, entry.requestId, baseOf(entry));

    if (outcome === "unknown" || outcome === "unwritten") {
      showAsWaiting(entry);
      isDone = false;

      if (reply.status === 0) {
        waiting.forEach(showAsWaiting); // not even an answer: the others would only wait as long
        break;
      }
    } else {
      if (!(await settle(outcome, entry, reply.body, round))) break;
      settled = true;
    }
  }

  if (settled) app.refresh();

  return isDone;
}

// A session problem stops the whole round. A finding needs a decision about
// one entry and must stay visible even if later entries are confirmed.
async function settle(outcome, entry, body, round) {
  if (outcome === "member" || outcome === "signin") {
    fresh.clear();
    renderWaiting();
    if (outcome === "member") memberChanged(entry);
    else showSignedOut();
    return false;
  }

  const isFirst = fresh.delete(entry.requestId);
  if (outcome === "confirmed") {
    await confirm(entry, round.fromAbandon ? body.expense : body, { isFirst, round });
    return true;
  }

  round.hasFinding = true;
  switch (outcome) {
    case "restored":
      if (page.ledger?.epoch === entry.epoch) app.ledgerReplaced();
      outbox.retire([entry.epoch]);
      break;
    case "abandoned":
      // The member may still want to correct it after a lost abandon reply.
      await outbox.setReview(entry, { kind: "abandoned" });
      break;
    case "conflict":
      console.error("request ID conflict", entry.requestId);
      await outbox.setReview(entry, { kind: "conflict", expense: body.expense });
      break;
    case "rejected":
      console.error("refused", entry.requestId, body.error.message);
      await outbox.setReview(entry, { kind: "refused", code: body.error.code });
      break;
  }
  await presentReview();
  return true;
}

async function confirm(entry, stored, { isFirst, round }) {
  const isTaken = await takeOut(entry);
  if (outbox.isRetired(entry.epoch)) {
    await presentReview();
    return;
  }
  // The page may have learnt of a later version meanwhile, or learn of one now.
  const { member, epoch, startMonth, timeZone } = entry;
  const baseCurrency = baseOf(entry);
  const context = { member, epoch, baseCurrency, startMonth, timeZone };
  const expense = app.editor.observe(stored, context);

  if (!isTaken) {
    if (round.fromAbandon) {
      notify(t.entry.alreadyRecorded(labelOf(entry)));
    } else {
      clearPending(entry); // the other tab has told the member
    }

    await presentReview();
    return;
  }

  const { deletedAt, modified } = expense;
  if (page.ledger?.epoch === entry.epoch) {
    if (deletedAt === null) {
      rememberMerchant(expense);
      recorded.push(expense);
    }
    app.renderBills();
  }

  // Stays until it is read, whatever is recorded meanwhile.
  if (deletedAt !== null || modified) {
    clearPending(entry);
    const text = t.entry[deletedAt !== null ? "deletedSince" : "changedSince"](labelOf(entry));
    const item = toast(text, true, [], () => item.remove());
    return;
  }

  askAbout(expense, entry.epoch);
  ++round.recorded;

  if (!isFirst && round.hasFinding) {
    return; // that needs the member, and this does not
  }

  if (!isFirst && round.recorded > 1) {
    notify(t.entry.syncedCount(round.recorded));
    return;
  }

  const receipt = { id: expense.id, epoch };
  const undo = action(t.undo, () => {
    clearReceipt(receipt);
    app.editor.remove(expense, context);
  });
  const label = labelOf(entry) + (expense.originalAmount === null ? "" : t.aside(money(expense.amount, baseCurrency)));
  const seconds = isFirst ? sampleOf(entry)?.seconds : undefined;
  const time = seconds ? ` · ${t.seconds(seconds.toFixed(2))}` : "";
  notify(`${t.entry[isFirst ? "recorded" : "synced"](label)}${time}`, {
    receipt,
    actions: [undo],
    open: () => app.editor.open(expense, context),
  });
}

// The form is free before the next refresh answers, so the next entry can already
// have this merchant.
function rememberMerchant({ merchant, categoryId }) {
  if (merchant !== null) {
    const others = page.merchants.filter(
      (known) => known.categoryId !== categoryId || !isSameMerchant(known.name, merchant),
    );
    page.merchants = [{ name: merchant, categoryId }, ...others];
  }
}

// ---------------------------------------------------------------- what a person has to settle

export async function presentReview() {
  await readWaiting();
  const stopped = waiting.find((entry) => entry.review !== undefined && !isInForm(entry));

  if (stopped !== undefined && page.ledger?.status === "active") {
    present(stopped);
  }
}

// Shows an entry that is not recorded, with what may be done about it.
function present(entry, reason) {
  const label = labelOf(entry);
  const { kind, code, expense } = entry.review ?? {};
  let text = t.waiting.open(label);

  if (kind === "restored") {
    text = t.waiting.restored(label);
  } else if (kind === "refused") {
    text = t.waiting.refused(label, t.rejections[code]);
  } else if (kind === "abandoned") {
    text = t.waiting.abandoned(label);
  } else if (kind === "conflict") {
    const describe = () => labelFor(expense, nameOrId(expense.categoryId), amountsOf(expense, baseOf(entry)), entry);
    text =
      expense === null
        ? t.waiting.abandonedByOther(label)
        : t.waiting.conflict(label, `${expense.createdByName} ${describe()}`);
  }

  const correct = action(kind === "restored" ? t.waiting.recordAgain : t.waiting.correct, () => giveUp(entry, edit));
  correct.id = "correct-waiting";
  correct.hidden = page.ledger?.status !== "active";
  notify(t.join(reason, text, outbox.isVolatile && t.storage.volatile), {
    isProblem: true,
    actions: [
      ...(kind === undefined ? [action(t.waiting.send, () => sendNow(entry))] : []),
      correct,
      action(t.waiting.drop, () => giveUp(entry, drop)),
      action(t.waiting.leave, clearNotice),
    ],
  });
}

// A different ledger could not settle the original request. If the original
// is serving again, it may already have recorded it, or a send may still land.
const originalIsBack = (entry) => entry?.review?.kind === "restored" && entry.epoch === page.ledger?.epoch;

async function complainAbout(entry) {
  if (isInForm(entry)) {
    notify(t.waiting.offline, { isProblem: true, actions: [dismissAction()] });
  } else {
    await readWaiting();
    present(inQueue(entry) ?? entry, t.waiting.offline);
  }
}

async function abandon(entry) {
  const path = `/api/expenses/by-request/${entry.requestId}/abandon`;
  const reply = await call(path, entry, { method: "POST" });
  if (page.isStuck || (entry.review?.kind === "restored" && !originalIsBack(entry))) {
    return false;
  }

  const outcome = classifyAbandon(reply, requestOf(entry), baseOf(entry));
  if (outcome === "abandoned") {
    return true;
  }
  if (outcome === "unknown") {
    await complainAbout(entry);
    return false;
  }

  if ((outcome === "confirmed" || outcome === "conflict") && draft.corrects === entry) {
    leaveDraft();
  }
  clearNotice();
  await settle(outcome, entry, reply.body, { recorded: 0, fromAbandon: true });
  app.refresh();
  return false;
}

// When no send can land there's no abandon call to check the member for us.
async function stillSignedIn(entry) {
  try {
    const me = await read("/api/me");
    if (me.email === entry.member) return true;
    memberChanged();
  } catch (error) {
    if (error instanceof SignedOut) showSignedOut();
    else await complainAbout(entry);
  }
  return false;
}

// Gives an entry up for good and passes it to finish (edit or drop).
const giveUp = (entry, finish) =>
  settling(async () => {
    if (finish === edit && page.ledger?.status !== "active") {
      present(entry);
      return;
    }
    if (!isUnsettled(entry) && !originalIsBack(entry) && !(await stillSignedIn(entry))) return;

    // The original ledger may have come back during the member check.
    const needsAbandon = isUnsettled(entry) || originalIsBack(entry);
    if (page.isStuck || (needsAbandon && !(await abandon(entry)))) {
      return;
    }

    clearNotice();
    if (!(await finish(entry, needsAbandon))) {
      notify(t.entry.settledElsewhere, { isProblem: true, actions: [dismissAction()] });
    }
  });

// Gives the form back with the entry in it, to correct it. The entry goes only
// once the corrected one is kept: until then this page may be closed or have to
// load again. Returns false when it is gone already.
async function edit(entry, abandoned) {
  if (abandoned) {
    await outbox.setReview(entry, { kind: "abandoned" });
  }
  await readWaiting();

  const current = inQueue(entry);
  if (!current) {
    return false;
  }
  if (current.review?.kind !== "abandoned" && current.review?.kind !== entry.review?.kind) {
    present(current);
    return true;
  }

  if (page.ledger?.status !== "active") {
    return true; // the entry stays in the list until the ledger is ready
  }

  const request = requestOf(entry);
  const { amount, categoryId, currency, merchant = "", spentOn } = request;
  const sample = sampleOf(entry) ?? null;
  fillForm(t.form.corrected, {
    digits: digitsOf(amount, currency),
    currency,
    isRefund: amount < 0,
    merchant,
    categoryId,
    eventId: request.eventId,
    chosenFrom: { epoch: entry.epoch, name: entry.categoryName },
    spentOn,
    startedAt: sample?.startedAt ?? clock(),
    sample,
    corrects: current,
  });
  failSample(entry);
  renderWaiting();
  return true;
}

async function drop(entry) {
  const isTaken = await takeOut(entry);

  if (isTaken) {
    failSample(entry);
    notify(t.entry.dropped(labelOf(entry)));
  }

  return isTaken;
}

// All of it goes: without its mark a refund would record the expense a second
// time. An entry that was being corrected is listed again as not recorded.
function cancelDraft() {
  leaveDraft();
  renderDraft();
  renderWaiting();
  renderSamples();
}

// ---------------------------------------------------------------- the list of those waiting

// The queue also holds entries needing a decision. Only those still to be
// sent to this ledger belong in its daily list, separate from booked sums.
export function renderWaiting() {
  const shown = waiting.filter((entry) => !fresh.has(entry.requestId) && !isInForm(entry)).map((entry) => {
    const request = requestOf(entry);
    const event = entry.epoch === page.ledger?.epoch ? eventTitle(request.eventId) : undefined;
    return { entry, request, event };
  });
  const stopped = shown.filter(({ entry }) => entry.review !== undefined).length;
  $("unsent").textContent = stopped ? t.waiting.stoppedCount(stopped) : shown.length ? t.waiting.count(shown.length) : "";
  redraw("waiting", [shown, page.categories, page.ledger?.epoch, ledgerDay()], () =>
    shown.length ? [element("li", "day", t.waiting.title), ...shown.map((row) => makeWaiting(row))] : [],
  );
  app.renderBills();
  app.renderDays(shown.filter(({ entry }) => !entry.review && entry.epoch === page.ledger?.epoch));
}

export function makeWaiting({ entry, request, event }, inDay = false) {
  const { spentOn, merchant, categoryId } = request;
  const status = entry.review === undefined ? dayLabel(spentOn, entry) : t.waiting.stopped;
  const icon = categoryOf(categoryId)?.icon ?? "";
  const item = action("", () => present(entry));
  item.className = "item pending";
  item.append(
    makeWhat(icon, merchant ?? entry.categoryName, merchant && entry.categoryName, event),
    element("span", "who warn", inDay ? t.waiting.title : status),
    element("span", "money", entered(request)),
  );
  return listItem(item);
}

$("submit").addEventListener("click", () => {
  const content = readyDraft();
  if (content) submit(content);
});
$("mark").addEventListener("click", () => {
  const held = draft;
  if (held.mark !== t.form.unfinished && !held.edited) {
    cancelDraft();
    return;
  }
  askBefore(t.form.clearUnfinished, t.form.discard, () => {
    if (draft === held && !page.isBusy && !page.isStuck) cancelDraft();
  });
});

document.addEventListener("visibilitychange", () => document.hidden || catchUp());
window.addEventListener("online", () => document.hidden || catchUp());

window.addEventListener("beforeunload", (event) => {
  if (hasOnlyCopy()) {
    event.preventDefault();
  }
});
