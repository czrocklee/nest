// Entries on their way from the form into the ledger, by way of the outbox on
// this device, and what a person has to settle (design §10.1).

import { $, action, askBefore, element, holdPage, listItem, makeWhat, redraw } from "./dom.js";
import {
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
  categoryIn,
  dayLabel,
  eventIn,
  iconOf,
  isOfThisLedger,
  labelFor,
  labelOf,
  LedgerChanged,
  nameOfCategory,
  page,
  read,
  SignedOut,
} from "./page.js";
import { hasSeenReview, isSame, isUnsettled, Outbox, sameReview, watchReplacement } from "./pending.js";
import { t } from "./text.js";
import { failSample, passSample, renderSamples, sampleOf, stopClock } from "./timings.js";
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

const signInAction = () => action(t.session.signIn, signIn);

function signedOutText() {
  const count = outbox?.isVolatile ? waiting.length : waiting.filter(({ review }) => review === undefined).length;
  return t.session.signedOut(count, outbox?.isVolatile);
}

export function showSignedOut() {
  notify(signedOutText(), { isProblem: true, actions: [signInAction(), dismissAction()] });
}

// For a list inside a dialog, which would cover that notice.
export function tellUnread(status, error) {
  if (error instanceof SignedOut) status.replaceChildren(signedOutText(), " ", signInAction());
  else status.textContent = t.session.unread;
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
  const { corrects } = content;
  if (corrects) {
    // A restore can land between the abandon verdict and the corrected POST.
    // Keep each unresolved ID, but never send its old body as a new payment.
    const { previous = [], review, ...original } = corrects;
    const earlier = previous.filter((request) => request.epoch !== epoch);
    if (review?.kind === "restored" && original.epoch !== epoch) earlier.push(original);
    if (earlier.length) entry.previous = earlier;
  }
  let kept;

  try {
    kept = await outbox.add(entry, corrects, canAdd);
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

    if (inQueue(corrects)?.review?.kind === "restored") {
      checkAgain(corrects);
      return null;
    }

    notify(t.entry.notReplaced, { isProblem: true, actions: [separateAction(corrects), dismissAction()] });
    return null;
  }

  waiting = kept;
  app.renderBills(); // it may be one of them
  return entry;
}

// The same tap must never change from a correction into an addition.
const separateAction = (corrects) => action(t.entry.separate, () => {
  if (draft.corrects === corrects && !page.isBusy && !page.isStuck) {
    change({ corrects: null, mark: t.form.unfinished, sample: null, startedAt: clock() });
    holdPage();
  }
  clearNotice();
});

// A decision belongs to the ledger the member checked, not just the one
// that originally received the request. A later snapshot may include it.
function watchLedger() {
  const epoch = page.ledger?.epoch;
  const replaced = epoch && watchReplacement(page.ledger);
  return () => epoch !== page.ledger?.epoch || replaced?.();
}

// Shows a finding on the entry in the form. The draft stays as it is, and Record
// goes on only once the member has taken note.
function checkAgain(corrects, review = { kind: "restored" }) {
  const ledgerChanged = watchLedger();
  const shown = inQueue(corrects);
  const again = action(correctLabel(review), () => {
    if (draft.corrects !== corrects || ledgerChanged()) return;
    change({ corrects: shown ?? corrects, ledgerChanged });
    clearNotice();
  });
  notify(describeFinding(corrects, review), { isProblem: true, actions: [again, dismissAction()] });
}

// An answer has shown another ledger than the one the member decided for.
async function reviewAgain(entry, previous, current) {
  await app.readReplacement(previous, current);
  if (draft.corrects === entry && page.ledger?.status === "active") checkAgain(entry);
}

// The button is enabled only when the entry is whole, including its date.
const submit = (content) =>
  settling(async () => {
    // A refresh during the check may have invalidated the category, event or
    // currency that the member approved. Never carry them into another ledger.
    const { corrects } = content;
    const held = corrects && inQueue(corrects);
    if (corrects && !originalIsBack(corrects) &&
        (content.ledgerChanged() || (held?.review?.kind === "restored" && !sameReview(held, corrects)))) {
      return checkAgain(corrects);
    }
    const changed = corrects && watchLedger();
    if (corrects?.review?.kind === "restored" && (!(await abandon(corrects)) || changed())) return;
    if (corrects?.previous && (!(await checkEarlier(corrects, changed)) || changed())) return;
    const entry = await keep(content, corrects ? { canAdd: () => !changed() } : undefined);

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
  // Even a page that still shows A can observe its return after another tab saw B.
  waiting = await outbox.retire(epochs, current);
  renderWaiting();
}

async function readWaiting() {
  waiting = await outbox.read();
  renderWaiting();
}

// Returns false when another tab was faster, or the entry has got a finding that
// this page has not shown.
async function takeOut(entry, replaced) {
  const isTaken = await outbox.clear(entry, replaced);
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

// A receipt can cross a restore on its way here. Only a ledger read begun after
// it arrived can show that the payment is still there; otherwise keep the entry.
// Another ledger is returned as current.
async function checkReceipt(outcome, { epoch }, isReceipt = outcome === "confirmed") {
  if (!isReceipt) return { outcome };
  try {
    await read("/api/ledger", epoch);
    return { outcome };
  } catch (error) {
    if (error instanceof LedgerChanged) return { outcome: "restored", current: error.current };
    return { outcome: error instanceof SignedOut ? "signin" : "unknown" };
  }
}

// Sends each entry once, the oldest first. Returns whether trying again later is
// of no use.
async function sendRound() {
  const tried = new Set();
  const round = { count: 0, hasFinding: false };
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
    round.replaced = watchReplacement(entry);
    const reply = await call("/api/expenses", entry, { method: "POST", body: entry.body });
    const { outcome } = await checkReceipt(classifyReply(reply, entry.requestId, entry.baseCurrency), entry);

    if (page.isStuck) {
      break; // what became of it is asked again after loading
    }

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
      await outbox.retire([entry.epoch]);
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
  const isTaken = await takeOut(entry, round.replaced);
  if (outbox.isRetired(entry.epoch) || (!isTaken && inQueue(entry))) {
    await presentReview();
    return;
  }
  passSample(entry);
  if (isTaken && round.fromAbandon && !draft.edited && draft.corrects && isSame(draft.corrects, entry)) leaveDraft();
  // The page may have learnt of a later version meanwhile, or learn of one now.
  const { member, epoch, baseCurrency, startMonth, timeZone } = entry;
  const context = { member, epoch, baseCurrency, startMonth, timeZone };
  const expense = app.editor.observe(stored, context);

  if (!isTaken) {
    if (round.fromAbandon) {
      notify(describeRecorded(entry, expense));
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
    toast(describeRecorded(entry, expense), true);
    return;
  }

  askAbout(expense, entry.epoch);
  ++round.count;

  if (!isFirst && round.hasFinding) {
    return; // that needs the member, and this does not
  }

  if (!isFirst && round.count > 1) {
    notify(t.entry.syncedCount(round.count));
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

const describeRecorded = (entry, { deletedAt, modified }) =>
  t.entry[deletedAt !== null ? "deletedSince" : modified ? "changedSince" : "alreadyRecorded"](labelOf(entry));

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

function describeFinding(entry, { kind, code, expense } = {}) {
  const label = labelOf(entry);
  switch (kind) {
    case "restored":
      return t.waiting.restored(label);
    case "refused":
      return t.waiting.refused(label, t.rejections[code]);
    case "abandoned":
      return t.waiting.abandoned(label);
    case "conflict": {
      if (expense === null) return t.waiting.abandonedByOther(label);
      const other = labelFor(expense, categoryIn(expense.categoryId, entry), amountsOf(expense, entry.baseCurrency), entry);
      return t.waiting.conflict(label, `${expense.createdByName} ${other}`);
    }
    default:
      return t.waiting.open(label);
  }
}

const correctLabel = (review) => (review?.kind === "restored" ? t.waiting.recordAgain : t.waiting.correct);

// Shows an entry that is not recorded, with what may be done about it.
function present(entry, reason) {
  const { review } = entry;
  const correct = action(correctLabel(review), () => giveUp(entry, edit));
  correct.id = "correct-waiting";
  correct.hidden = page.ledger?.status !== "active";
  notify(t.join(reason, describeFinding(entry, review), outbox.isVolatile && t.storage.volatile), {
    isProblem: true,
    actions: [
      ...(review === undefined ? [action(t.waiting.send, () => sendNow(entry))] : []),
      correct,
      action(t.waiting.drop, () => giveUp(entry, drop)),
      action(t.waiting.leave, clearNotice),
    ],
  });
}

// A different ledger could not settle the original request. If the original
// is serving again, it may already have recorded it, or a send may still land.
const originalIsBack = (entry) => entry?.review?.kind === "restored" && isOfThisLedger(entry);

async function complainAbout(entry) {
  if (isInForm(entry)) {
    notify(t.waiting.offline, { isProblem: true, actions: [dismissAction()] });
  } else {
    await readWaiting();
    present(inQueue(entry) ?? entry, t.waiting.offline);
  }
}

const askAbandon = (entry) => call(`/api/expenses/by-request/${entry.requestId}/abandon`, entry, { method: "POST" });

// An earlier ledger has returned. A stored original is not a receipt for
// the correction: keep both the edited amount and the evidence for review.
async function checkEarlier(correction, changed, { dropping = false, isConflictSeen = false } = {}) {
  const epoch = page.ledger?.epoch;
  if (!epoch) {
    app.refresh();
    return false;
  }
  // Even a correction already abandoned on this ledger can have a live
  // predecessor. A cached ledger cannot rule out its return.
  const earlier = correction.previous.find((request) => request.epoch === epoch) ?? correction.previous.at(-1);
  const reply = await askAbandon(earlier);
  if (page.isStuck || changed()) return false;
  const answer = classifyAbandon(reply, requestOf(earlier), earlier.baseCurrency);
  if (answer === "restored" && reply.body.epoch === epoch) return true;
  const observed = answer === "restored" ? reply.body.epoch :
    ["confirmed", "conflict", "abandoned"].includes(answer) && earlier.epoch;
  if (observed && observed !== epoch) {
    await reviewAgain(correction, epoch, observed);
    return false;
  }
  // A conflict the member has seen lets the correction go, as a receipt does.
  const isEnough = answer === "confirmed" || (answer === "conflict" && isConflictSeen);
  const { outcome, current } = await checkReceipt(answer, earlier, isEnough);
  if (changed()) return false;
  if (current) {
    await reviewAgain(correction, epoch, current);
    return false;
  }
  if (outcome === "abandoned") return true;
  if (dropping && isEnough && outcome === answer) return true;
  if (outcome === "confirmed" || outcome === "conflict") {
    await readWaiting();
    const held = inQueue(correction);
    if (!held || !sameReview(held, correction) || changed()) return false;
    const { expense } = reply.body;
    if (outcome === "conflict") {
      // Asks the ledger again, so the second tap cannot act on what has changed since.
      const dropAnyway = action(t.waiting.drop, () => giveUp(correction, drop, true));
      const text = expense === null
        ? t.waiting.earlierCancelled(labelOf(earlier))
        : describeFinding(earlier, { kind: "conflict", expense });
      notify(text, { isProblem: true, actions: [...(dropping ? [dropAnyway] : []), dismissAction()] });
    } else {
      const latest = app.editor.observe(expense, earlier);
      notify(describeRecorded(earlier, latest), { isProblem: true, actions: [dismissAction()] });
    }
  } else if (outcome === "signin") showSignedOut();
  else if (outcome === "member") memberChanged(correction);
  else await complainAbout(correction);
  return false;
}

async function abandon(entry, dropping = false) {
  const epoch = page.ledger?.epoch;
  const original = originalIsBack(entry) && inQueue(entry);
  const replaced = watchReplacement(entry);
  const reply = await askAbandon(entry);
  if (page.isStuck) return false;

  if (replaced()) {
    app.refresh();
    return false;
  }
  const answer = classifyAbandon(reply, requestOf(entry), entry.baseCurrency);
  if (entry.review?.kind === "restored" && !originalIsBack(entry)) {
    // A refusal under the original epoch alone says nothing about which
    // replacement the member checked. A later GET cannot prove that either.
    if (answer === "restored") {
      if (!reply.body.epoch) {
        await complainAbout(entry);
      } else if (epoch && epoch === page.ledger?.epoch) {
        if (reply.body.epoch === epoch) return true;
        await reviewAgain(entry, epoch, reply.body.epoch);
      } else {
        app.refresh();
      }
      return false;
    }
    if (answer === "abandoned" && dropping) return true;
    if (["confirmed", "conflict", "abandoned"].includes(answer)) {
      // This transaction saw the original ledger, even if it disappears again
      // before a refresh can read it.
      if (epoch && epoch === page.ledger?.epoch) await app.readReplacement(epoch, entry.epoch);
      else app.refresh();
      return false;
    }
  }
  const { outcome, current } = await checkReceipt(answer, entry);
  if (current) {
    await reviewAgain(entry, entry.epoch, current);
    return false;
  }
  if (outcome === "abandoned") {
    return true;
  }
  if (outcome === "unknown") {
    await complainAbout(entry);
    return false;
  }

  clearNotice();
  // The queue may hold a newer observation of this ledger than the form does.
  await settle(outcome, original || entry, reply.body, { count: 0, fromAbandon: true, replaced });
  if (draft.corrects === entry) {
    if (outcome === "conflict") {
      checkAgain(entry, inQueue(entry)?.review ?? { kind: "conflict", expense: reply.body.expense });
    } else if (outcome === "confirmed" && draft.edited && originalIsBack(entry) && !inQueue(entry)) {
      // The receipt is for the original, not for what the member has changed since.
      const latest = () => app.editor.observe(reply.body.expense, entry);
      const open = action(t.entry.openOriginal, () => app.editor.open(latest(), entry));
      notify(t.join(describeRecorded(entry, latest()), t.entry.editsKept), {
        isProblem: true,
        actions: [open, separateAction(entry), dismissAction()],
      });
    }
  }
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
const giveUp = (entry, finish, isConflictSeen = false) =>
  settling(async () => {
    if (finish === edit && page.ledger?.status !== "active") {
      present(entry);
      return;
    }
    const changed = watchLedger();
    if (!isUnsettled(entry) && !originalIsBack(entry) && !(await stillSignedIn(entry))) return;
    if (changed()) return presentReview();

    // Editing keeps the original ID until submit. Dropping removes it now.
    const needsAbandon = isUnsettled(entry) || originalIsBack(entry) ||
      (finish === drop && entry.review?.kind === "restored");
    if (page.isStuck || (needsAbandon && !(await abandon(entry, finish === drop)))) {
      return;
    }

    if (changed()) return presentReview();
    if (finish === drop && entry.previous &&
        !(await checkEarlier(entry, changed, { dropping: true, isConflictSeen }))) return;
    clearNotice();
    if (!(await finish(entry, { abandoned: needsAbandon, ledgerChanged: changed }))) {
      if (inQueue(entry)) return presentReview();
      notify(t.entry.settledElsewhere, { isProblem: true, actions: [dismissAction()] });
    }
  });

// Gives the form back with the entry in it, to correct it. The entry goes only
// once the corrected one is kept: until then this page may be closed or have to
// load again. Returns false when it is gone already.
async function edit(entry, { abandoned, ledgerChanged }) {
  if (abandoned) {
    await outbox.setReview(entry, { kind: "abandoned" });
  }
  await readWaiting();

  const current = inQueue(entry);
  if (!current) {
    return false;
  }
  if (ledgerChanged() || !hasSeenReview(entry, current)) {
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
    ledgerChanged,
  });
  failSample(entry);
  renderWaiting();
  return true;
}

async function drop(entry, { ledgerChanged }) {
  const isTaken = await takeOut(entry, ledgerChanged);

  if (isTaken) {
    failSample(entry);
    const dropped = entry.review?.kind === "restored" ? t.entry.droppedHere : t.entry.dropped;
    notify(dropped(labelOf(entry)));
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

let askedForPersistence = false;

// The queue also holds entries needing a decision. Only those still to be
// sent to this ledger belong in its daily list, separate from booked sums.
export function renderWaiting() {
  const shown = waiting.filter((entry) => !fresh.has(entry.requestId) && !isInForm(entry)).map((entry) => {
    const request = requestOf(entry);
    const icon = isOfThisLedger(entry) ? iconOf(request.categoryId) : "";
    return { entry, request, icon, event: eventIn(request.eventId, entry) };
  });
  // Firefox can prompt. Ask once, only when something actually waits,
  // whether because of a slow send or a finding that needs a decision.
  if (shown.length && !outbox.isVolatile && !askedForPersistence) {
    askedForPersistence = true;
    navigator.storage?.persist?.().catch(() => {});
  }
  const stopped = shown.filter(({ entry }) => entry.review !== undefined).length;
  const pending = shown.length - stopped;
  $("unsent").textContent = t.join(stopped && t.waiting.stoppedCount(stopped), pending && t.waiting.count(pending));
  redraw("waiting", [shown, page.ledger?.epoch, ledgerDay()], () =>
    shown.length ? [element("li", "day", t.waiting.title), ...shown.map((row) => makeWaiting(row))] : [],
  );
  app.renderBills();
  app.renderDays(shown.filter(({ entry }) => !entry.review && isOfThisLedger(entry)));
}

export function makeWaiting({ entry, request, icon, event }, inDay = false) {
  const { spentOn, merchant } = request;
  const status = entry.review === undefined ? dayLabel(spentOn, entry) : t.waiting.stopped;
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
