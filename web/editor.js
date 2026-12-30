// The dialog that changes, deletes or restores an entry that is already in the
// ledger. A change names the version it was made against, so sending it again
// can never apply it twice (design §7.3); nothing needs to be kept for later.

import { $, kConflictMs, kSwapMs, textLimit } from "./dom.js";
import {
  classifyChange,
  classifyVersion,
  digitsOf,
  entered,
  enteredAmount,
  groupDigits,
  isSameContent,
  ledgerDay,
  maxEnteredAmount,
  parseAmount,
  singleLine,
} from "./entry.js";
import { guardEdits } from "./sheets.js";
import { t } from "./text.js";

const kNoEvents = new Map();

const isUnanswered = ({ state }) => state === "open" || state === "lost";

// Whether two versions of an entry have the same content.
const isSameStored = (one, other) => isSameContent(one, { ...other, merchant: other.merchant ?? "" });

// call(path, context, options) asks the server and label(expense, context)
// names an entry. The following messages can stand side by side:
// - onDone({kind, expense, context, order}) tells of a change that is in the
//   ledger, unless a later version is known. onOvertaken(expense, context) ends
//   that message once one is. Changes tapped later have a higher order.
// - onProblem(expense, context, text, dismiss) says what became of the changes
//   whose dialog is gone, or why none opens. It is called whenever that may have
//   changed, with null for nothing.
// onStale() says that the list may be out of date, onRefund(expense) starts a
// refund of the entry, and onBill(expense) opens its monthly reminder.
export function createEditor({ page, call, label, onDone, onOvertaken, onProblem, onStale, onRefund, onBill }) {
  // What one opening of the dialog is about. An answer belongs to the session
  // that asked, never to the one on show when it arrives.
  let session = null;

  // A late answer can settle a change even after the entry has changed again.
  // Keep the intermediate versions, not just the latest.
  const records = new Map();
  let lastOrder = 0;

  const keyOf = ({ id }, { epoch }) => `${epoch} ${id}`;

  function recordOf(expense, context) {
    const key = keyOf(expense, context);

    if (!records.has(key)) {
      // A receipt can arrive before the ledger does.
      const { baseCurrency, startMonth, timeZone } = page.ledger ?? {};
      const source = { baseCurrency, startMonth, timeZone, ...context };
      records.set(key, { context: source, latest: expense, seen: new Map(), changes: [] });
    }

    return records.get(key);
  }

  // Every version of an entry that the page learns of goes through here;
  // returns the latest one.
  function learn(record, expense) {
    const isNewer = expense.version > record.latest.version;
    record.seen.set(expense.version, expense);

    if (isNewer) {
      record.latest = expense;
      onOvertaken(expense, record.context);
    }

    // Only the immediate successor can decide a lost send. A matching
    // observation alone is not an answer to a send from this page.
    let resolved = false;
    for (const change of record.changes) {
      if (change.state === "lost" && change.before.version + 1 === expense.version) {
        resolveLost(record, change);
        resolved ||= change.state !== "lost";
      }
    }

    if (isNewer || resolved) {
      report(record);
    }

    return record.latest;
  }

  // The same for what does not answer a change sent from here: the dialog on
  // show may be about an older version.
  function observe(expense, context) {
    const record = recordOf(expense, context);
    const latest = learn(record, expense);
    follow(record);
    return latest;
  }

  // The fields may still hold an older version, and what was typed may be saved.
  function isTyped(fields = content()) {
    return !isSameContent(session.filled, fields) && !isSameContent(session.expense, fields);
  }

  // A deletion or restore updates untouched fields, but never replaces a draft.
  function showVersion(latest, replaces) {
    const refill = isDeletionChanged(session.expense, latest) && !isTyped();
    session.expense = latest;
    session.replaces = replaces;
    if (refill) fill();
    settle(kConflictMs);
  }

  // Other changes wait for the answer to the next send.
  function follow(record) {
    if (session?.record !== record) {
      return;
    }

    const { expense, last, isOver } = session;
    const { latest } = record;

    if (last?.state !== "open" && !isOver && latest.version > expense.version && isDeletionChanged(expense, latest)) {
      session.news = t.editor.event(eventOf(expense, latest));
      if (last) last.isRead = true;
      session.last = null;
      showVersion(latest, null);
    }

    render();
  }

  // Once a change is in the ledger, nothing is left to say about those sent
  // before it to the same version or an older one.
  const isMoot = (change) =>
    change.session.record.changes.some(
      ({ order, state, before }) => order > change.order && state === "done" && before.version >= change.before.version,
    );

  // The change that is known to have replaced this version.
  const winnerOf = ({ changes }, version) =>
    changes.find(({ state, before }) => state === "done" && before.version === version);

  // Whether the version after the one it was made against is known and another.
  function isRuledOut({ seen, context }, { before, kind, typed }) {
    const next = seen.get(before.version + 1);
    return next !== undefined && classifyVersion(next, before, kind, typed, context.baseCurrency) === "changed";
  }

  // Whether a change may be in the ledger without the page knowing. Another one
  // of the same version that is done rules it out.
  function isInDoubt(change) {
    const { record } = change.session;
    return (
      isUnanswered(change) &&
      !isMoot(change) &&
      !isRuledOut(record, change) &&
      winnerOf(record, change.before.version) === undefined
    );
  }

  // Only changes to the current version can still land.
  const isPending = ({ changes, latest }) =>
    changes.some((change) => change.before.version === latest.version && isUnanswered(change));

  function report(record) {
    const { latest, context, changes } = record;
    const unread = changes.filter((change) => change.session !== session && !change.isRead && !isMoot(change));
    const refused = unread.findLast(({ state }) => state === "refused");
    let text = null;
    if (refused !== undefined) {
      text = `${refusalOf(refused, latest)}${t.aside(label(latest, context))}`;
    } else {
      const doubts = unread.filter(isInDoubt);
      if (doubts.length > 0) {
        const isLate = doubts.some(({ before }) => before.version === latest.version);
        text = t.editor[isLate ? "lateDoubt" : "doubt"](label(latest, context));
      }
    }

    onProblem(latest, context, text, () => {
      for (const change of unread) {
        change.isRead = true;
      }
      report(record);
    });
  }

  // Keeps the buttons of a session dead for a moment.
  function settle(duration) {
    const held = session;
    clearTimeout(held.timer);
    held.timer = setTimeout(() => {
      held.timer = null;
      if (session === held) render();
    }, duration);
  }

  function typedAmount() {
    const { currency } = session.filled;
    const max = maxEnteredAmount(currency, session.record.context.baseCurrency);
    return parseAmount($("editor-amount").value, max, currency);
  }

  const merchantLimit = textLimit("editor-merchant", t.merchant);
  const noteLimit = textLimit("editor-note", t.note);

  // A refund stays one, and an entry keeps its currency.
  const content = (amount = typedAmount()) => ({
    amount: (session.filled.amount < 0 ? -1 : 1) * amount,
    currency: session.filled.currency,
    categoryId: Number($("editor-category").value),
    eventId: $("editor-event").value || undefined,
    merchant: singleLine($("editor-merchant").value).trim(),
    note: singleLine($("editor-note").value).trim(),
    spentOn: $("editor-date").value,
  });

  function status() {
    const { record, last, expense, news } = session;

    if (last?.state === "open") return t.editor.saving;
    if (last?.state === "refused") {
      const message = refusalOf(last, expense);
      return session.isOver && isTyped() ? t.editor.keepChanges(message) : message;
    }
    if (last) return t.editor.unknown;
    if (news) return news;
    if (record.latest.version > expense.version) return t.editor.justChanged;
    return isPending(record) ? t.editor.pending : "";
  }

  // Also while no dialog is open, which draws nothing.
  function render() {
    if (session === null) {
      return;
    }

    const { expense, record, last, isOver, timer, replaces, filled } = session;
    const isBusy = last?.state === "open";
    const isDeleted = expense.deletedAt !== null;
    const stuck = page.isStuck;
    const isHeld = isBusy || isOver || stuck || timer !== null;
    const amount = typedAmount();
    const fields = content(amount);
    // A receipt may have opened this dialog before its ledger was read.
    const { startMonth, timeZone } = page.ledger?.epoch === record.context.epoch ? page.ledger : record.context;
    const date = $("editor-date");
    date.min = startMonth ? `${startMonth}-01` : "";
    date.max = timeZone ? ledgerDay(new Date(), timeZone) : "";
    const warning = merchantLimit(fields.merchant) || noteLimit(fields.note);
    const isValid = amount !== null && date.validity.valid && !warning;
    const isMine = expense.createdBy === page.me.email;
    const edited = isTyped(fields);
    const canChange = !isHeld && replaces === null;
    const canLeave = canChange && record.latest.version <= expense.version && !edited;
    const canReuse = !isDeleted && expense.amount >= 0;
    $("editor-title").textContent =
      t.editor[isDeleted ? "titleDeleted" : expense.amount < 0 ? "titleRefund" : "title"];
    const linked = expense.eventId;
    if (record.context.epoch === page.ledger?.epoch && (shownEvents !== eventsFor(record) || session.linked !== linked)) {
      fillEvents(fields.eventId);
    }
    if (hasNamesOf(record) && shownCategories !== categoryKey(record)) fillCategories(fields.categoryId);
    const unnamed = !isKnownEvent(linked, record);
    const summary = t.join(label(expense, record.context), unnamed && t.editor.unknownEvent(linked));
    $("editor-summary").textContent = isMine ? t.editor.mine(summary) : t.editor.byOther(expense.createdByName, summary);
    $("editor-status").textContent = stuck && !isBusy ? t.dialog.stuck : t.join(status(), warning);
    // What was typed before the deletion was known stays in sight.
    $("editor-fields").hidden = isDeleted && !edited;
    $("editor-fields").disabled = isBusy || isOver || isDeleted;
    $("editor-save").hidden = isDeleted;
    $("editor-save").disabled = !canChange || !isValid;
    $("editor-remove").hidden = isDeleted;
    $("editor-remove").disabled = !canChange;
    $("editor-return").hidden = !canReuse;
    // What is typed here would be lost, and an entry under way has the form.
    $("editor-return").disabled = !canLeave || $("entry").disabled;
    $("editor-bill").hidden = !canReuse || expense.merchant === null || expense.currency !== record.context.baseCurrency;
    $("editor-bill").disabled = !canLeave;
    $("editor-restore").hidden = !isDeleted;
    $("editor-restore").disabled = isHeld;
    $("editor-confirm").hidden = replaces === null;
    const differs = filled.currency !== expense.currency || Math.sign(filled.amount) !== Math.sign(expense.amount);
    const overwrite = differs && isValid ? `${t.editor.overwrite} · ${entered(fields)}` : t.editor.overwrite;
    $("editor-confirm").textContent = replaces === "save" ? overwrite : t.editor.removeAnyway;
    const dropsUnnamed = unnamed && fields.eventId !== linked;
    $("editor-confirm").disabled = isHeld || (replaces === "save" && (!isValid || dropsUnnamed));
    $("editor-close").disabled = isBusy;
  }

  // The page may have the names of another ledger, where the same IDs can stand for others.
  const hasNamesOf = ({ context }) => page.categoriesEpoch === context.epoch;
  const categoriesFor = (record) => (hasNamesOf(record) ? page.categories : []);
  const eventsFor = (record) => (hasNamesOf(record) ? page.memories.events : kNoEvents);

  const isKnownCategory = (categoryId, record) => categoriesFor(record).some(({ id }) => id === categoryId);
  const isKnownEvent = (eventId, record) => !eventId || eventsFor(record).has(eventId);
  const needsNames = ({ expense: { categoryId, eventId }, record }) =>
    !isKnownCategory(categoryId, record) || !isKnownEvent(eventId, record);

  // Every refresh brings a new list. Only other names are worth rebuilding the field for.
  const categoryKey = (record) => JSON.stringify(categoriesFor(record).map(({ id, icon, name }) => [id, icon, name]));
  let shownCategories;
  function fillCategories(categoryId) {
    const { record } = session;
    shownCategories = categoryKey(record);
    // One the page has not read yet must not turn into another.
    $("editor-category").replaceChildren(
      ...(isKnownCategory(categoryId, record) ? [] : [new Option(t.unknownCategory(categoryId), categoryId, false, true)]),
      ...categoriesFor(record).map(({ id, icon, name }) => new Option(`${icon} ${name}`, id, false, id === categoryId)),
    );
  }

  let shownEvents;
  function fillEvents(eventId) {
    const { record } = session;
    const events = eventsFor(record);
    shownEvents = events;
    session.linked = session.expense.eventId;
    // A conflict can introduce a link before the event list arrives. Keep both
    // that choice and the draft's selection, even if neither title is known.
    const unknown = [...new Set([session.linked, eventId])].filter((id) => !isKnownEvent(id, record));
    $("editor-event-field").hidden = !events.size && !unknown.length;
    $("editor-event").replaceChildren(
      new Option(t.memory.none, "", false, !eventId),
      ...unknown.map((id) => new Option(t.editor.unknownEvent(id), id, false, id === eventId)),
      ...Array.from(events.values(), ({ id, title, startsOn }) => new Option(`${title} · ${startsOn}`, id, false, id === eventId)),
    );
  }

  function fill() {
    const { expense } = session;
    // The amount's unit and sign belong to the fields, not the version being replaced.
    session.filled = expense;
    session.base = expense; // updated on explicit confirmation, even when the fields stay
    $("editor-unit").textContent = t.editor.unit(expense.currency);
    $("editor-amount").value = groupDigits(digitsOf(enteredAmount(expense), expense.currency));
    $("editor-merchant").value = expense.merchant ?? "";
    $("editor-note").value = expense.note;
    $("editor-date").value = expense.spentOn;
    fillEvents(expense.eventId);
    fillCategories(expense.categoryId);
  }

  // The browser may close the dialog whatever the page wants, even in the
  // middle of a change; what becomes of it is then told outside.
  function leave() {
    const left = session;
    session = null;
    $("editor").close();

    if (left !== null) {
      report(left.record);

      // The immediate reread after a conflict may not have found the new names.
      if (left.isStale || needsNames(left)) {
        onStale();
      }
    }
  }

  function send(context, { kind, before: { id, version }, typed }) {
    const path = `/api/expenses/${id}`;
    if (kind === "save") {
      return call(path, context, { method: "PUT", body: JSON.stringify({ version, ...typed }) });
    }
    if (kind === "remove") {
      return call(`${path}?version=${version}`, context, { method: "DELETE" });
    }
    return call(`${path}/restore`, context, { method: "POST", body: JSON.stringify({ version }) });
  }

  const isDeletionChanged = (before, current) => (before.deletedAt === null) !== (current.deletedAt === null);

  const eventOf = (before, current) =>
    t.editor.events[
      !isDeletionChanged(before, current) ? "changed" : current.deletedAt === null ? "restored" : "deleted"
    ];

  // A refusal speaks for its own send only. Another can still be in doubt.
  function refusalOf({ before, reason, session: { record } }, current) {
    const hasDoubt = record.changes.some(isInDoubt);
    if (reason !== null) {
      return t.editor[hasDoubt ? "refusedInDoubt" : "refused"](reason);
    }
    const event = eventOf(before, current);
    const restored = before.deletedAt !== null && current.deletedAt === null;
    return hasDoubt ? t.editor.conflictInDoubt(event) : t.editor[restored ? "conflictRestored" : "conflict"](event);
  }

  function refuse(change, reason) {
    change.state = "refused";
    change.isRead = change.session === session;
    change.reason = reason;
  }

  function showConflict(change, latest) {
    if (session?.last !== change) return;
    // Replacing what someone else wrote takes a decision of its own.
    showVersion(latest, change.kind !== "restore" && latest.deletedAt === null ? change.kind : null);
  }

  // The loss and the evidence that settles it can arrive in either order.
  function resolveLost(record, change) {
    const { before, kind, typed } = change;
    const winner = winnerOf(record, before.version);
    if (winner === undefined) {
      if (!isRuledOut(record, change)) return;
    } else {
      // Repeating a successful send is not news, but never close over newer edits.
      const repeated =
        !change.wasReplaced && winner.kind === kind && (kind !== "save" || isSameContent(winner.typed, typed));
      if (repeated && (session?.last !== change || isSameContent(typed, content()))) {
        change.state = "done";
        return;
      }
    }
    refuse(change, null);
    showConflict(change, record.latest);
  }

  // Takes in the answer to a change; returns whether it is news of a success.
  function settleChange(record, change, reply) {
    const { kind, before, typed } = change;
    const outcome = classifyChange(reply, before, kind, typed, record.context.baseCurrency);
    if (outcome === "done") {
      const current = reply.status === 409 ? reply.body.expense : reply.body;
      change.state = "done";
      return learn(record, current).version === current.version;
    }
    if (outcome === "unknown") {
      change.state = "lost";
      resolveLost(record, change);
    } else if (outcome === "changed") {
      refuse(change, null);
      // The answer may be older than what the page has seen since.
      showConflict(change, learn(record, reply.body.expense));
    } else {
      refuse(change, outcome === "rejected" ? t.rejections[reply.body.error.code] : t.editor.refusals[outcome]);
      if (session?.last === change) {
        session.isOver = outcome !== "rejected" && outcome !== "unwritten";
      }
    }
    return false;
  }

  // isConfirmed: the member has chosen to replace what someone else wrote.
  async function run(kind, isConfirmed = false) {
    const mine = session;

    if (page.isStuck) {
      return;
    }

    const { expense: before, record } = mine;
    const { context, changes } = record;
    const typed = content();
    if (kind === "save") {
      // Saving the old content stops a change in doubt. Once a later version
      // is known, the old content is no longer what the ledger has.
      if (record.latest.version === before.version && !isPending(record) && isSameContent(before, typed)) {
        leave();
        return;
      }
      // The fields came from an older version: saving them would put back
      // content the member did not type here.
      if (!isConfirmed && !isSameStored(mine.base, before)) {
        Object.assign(mine, { last: null, replaces: "save", news: t.editor.changedMeanwhile(label(before, context)) });
        settle(kConflictMs);
        render();
        return;
      }
    }

    if (isConfirmed) {
      mine.base = before;
    }

    const change = {
      kind,
      before,
      typed,
      wasReplaced: winnerOf(record, before.version) !== undefined,
      order: ++lastOrder,
      session: mine,
      state: "open",
      isRead: false,
    };
    changes.push(change);
    mine.last = change;
    render();
    const reply = await send(context, change);

    // The browser has closed the dialog, and its event is still to come.
    if (session !== null && !$("editor").open) {
      session = null;
    }

    const isNews = settleChange(record, change, reply);

    if (session?.last?.state === "done") {
      if (session.last.kind === "restore" && isTyped()) {
        // What was typed before the deletion was known can be saved now, unless
        // the entry has changed again since the restore.
        const { latest } = record;
        const isOther = latest.deletedAt === null && !isSameStored(session.base, latest);
        const news =
          latest.deletedAt !== null
            ? t.editor.restoredThenDeleted
            : isOther
              ? t.editor.restoredOther(label(latest, context))
              : t.editor.restored;
        // Replacing what someone else wrote takes a decision of its own.
        Object.assign(session, { expense: latest, last: null, news, replaces: isOther ? "save" : null });
        settle(kConflictMs);
        render();
      } else {
        leave();
      }
    } else {
      follow(record);
    }

    report(record);

    if (isNews) {
      onDone({ kind, expense: record.latest, context, order: change.order });
    } else if (session !== mine || needsNames(mine)) {
      // The entry may also have moved out of the month the page reads again.
      onStale();
    } else {
      mine.isStale = true;
    }
  }

  // context is the member and epoch the entry was read under: in another ledger
  // the same id and version may name another entry.
  function show(expense, context, action) {
    if (page.isStuck) return;
    const record = recordOf(expense, context);
    learn(record, expense);
    // A receipt or an undo can outlive its ledger, or come before the names of a
    // new one. Before the first read there are no names to mistake.
    const known = page.ledger?.epoch ?? page.categoriesEpoch;
    if (known !== undefined && known !== context.epoch) {
      const { latest } = record;
      onProblem(latest, context, t.editor.otherLedger(label(latest, context)), () => report(record));
      return;
    }
    session = {
      expense,
      record,
      last: null, // the change sent last
      isOver: false, // nothing more can be done in this dialog
      isStale: false, // the list may differ from the ledger
      timer: null, // while the buttons are dead
      replaces: null, // the change that waits for a decision after a conflict
      news: "", // what the page has learnt of the entry since, without a send
    };
    fill();
    $("editor").showModal();
    // Undo acts immediately. A row tap must not also activate a dialog button.
    if (action) return run(action);
    settle(kSwapMs);
    follow(record);
  }

  // Whether a refund can start depends on the entry form behind the dialog.
  new MutationObserver(render).observe($("entry"), { attributeFilter: ["disabled"] });
  $("editor-fields").addEventListener("input", render);
  $("editor-form").addEventListener("submit", (event) => {
    event.preventDefault();
    run("save");
  });
  $("editor-confirm").addEventListener("click", () => run(session.replaces, true));
  $("editor-remove").addEventListener("click", () => run("remove"));
  $("editor-restore").addEventListener("click", () => run("restore"));

  // Goes on with the entry elsewhere, but only in its own ledger: in that of today
  // the category is another.
  function goOn(next) {
    const { expense, record } = session;

    if (record.context.epoch !== page.ledger?.epoch) {
      Object.assign(session, { isOver: true, isStale: true, last: null, news: t.editor.replaced });
      render();
      return;
    }

    leave();
    next(expense);
  }

  $("editor-return").addEventListener("click", () => goOn(onRefund));
  $("editor-bill").addEventListener("click", () => goOn(onBill));
  guardEdits("editor", isTyped, leave);

  return {
    observe,
    render,
    open: (expense, context) => show(expense, context),
    restore: (expense, context) => show(expense, context, "restore"),
    remove: (expense, context) => show(expense, context, "remove"),
  };
}
