// Reads the lists and puts the page together.

import { billDialog, billsAgree, renderBills } from "./bills.js";
import { createBudget } from "./budget.js";
import { createCatalog } from "./catalog.js";
import { createSettings } from "./dialogs.js";
import { $, action, askBefore, redraw } from "./dom.js";
import { adjustments, editor, renderEntries, resetEntries, showAll } from "./entries.js";
import { configureLedger, monthWithin, regroup, ledgerDay, total } from "./entry.js";
import { change, drafts, forgetCurrency, isBlank, renderDraft, syncCurrency, updateChoices } from "./form.js";
import { isHistoryShown, readHistory, resetHistory } from "./history.js";
import { earlierMonths, listDays, renderDays, resetDays } from "./journal.js";
import { renderMemories, resetMemories } from "./memories.js";
import { clearComplaint, complain } from "./messages.js";
import { renderBalance, renderOverview, renderTrend } from "./overview.js";
import { app, forgetActiveChoice, indexMemories, kNoBills, kNoMemories, LedgerChanged, page, read, SignedOut } from "./page.js";
import { isSearching, resetSearch, search } from "./search.js";
import { renderSetup } from "./setup.js";
import { enableSheets } from "./sheets.js";
import {
  forgetRecorded,
  hasOnlyCopy,
  knownEpochs,
  memberChanged,
  openOutbox,
  presentReview,
  readAgainAction,
  recorded,
  renderWaiting,
  reviewReplaced,
  showSignedOut,
  startSending,
} from "./sending.js";
import { chooseLanguage, fillIn, longMonth, otherLanguages, t } from "./text.js";
import { loadSamples, renderSamples } from "./timings.js";
import { checksFor, mentionTwins } from "./twins.js";
import { lastView, showForm, showView } from "./views.js";

fillIn();

const budget = createSettings(createBudget);
const catalog = createSettings(createCatalog);

function manageCategories() {
  change({ showsRest: false }); // for when the dialog is closed
  catalog.open();
}

Object.assign(app, {
  refresh,
  ledgerReplaced() {
    ++latestRefresh; // a send can learn of a restore before the old lists arrive
    showInactive();
  },
  listMonth,
  showAll,
  showForm,
  renderBills,
  renderDays,
  manageCategories,
  editor,
  dialogs: [editor, budget, catalog, adjustments, billDialog],
});

// Requests can straddle midnight or a write by either member. Check both
// the month listed and the current one, whose balance stays in the header.
function agree({ current, listed, months, catalogue, trend, bills, memories }) {
  const { events } = memories;
  if (trend.at(-1)?.month !== current.month || bills.month !== current.month || !billsAgree(bills, current.expenses)) {
    return false;
  }
  // The device may already be in next month. When both reads are for the
  // same month, compare the parts of the balance the trend doesn't cover.
  if (
    listed.month === current.month &&
    (listed.summary.adjusted !== current.summary.adjusted || listed.summary.carryover !== current.summary.carryover)
  ) {
    return false;
  }
  const ids = new Set(catalogue.categories.map(({ id }) => id));
  return months.every(({ month, expenses, adjustments, summary, matches }) => {
    if (!matches || expenses.some(({ categoryId, eventId }) => !ids.has(categoryId) || (eventId && !events.has(eventId)))) return false;
    const totals = summary ?? (month === current.month ? current.summary : null);
    if (!totals) return true; // journal or duplicate check only
    const remembered = memories.months.find((row) => row.month === month);
    const live = total(expenses);
    return (
      live.amount === totals.spent &&
      live.amount === (remembered?.amount ?? 0) && live.count === (remembered?.count ?? 0) &&
      total(adjustments).amount === totals.adjusted &&
      trend.every((row) => row.month !== month || (row.spent === totals.spent && row.base === totals.base))
    );
  });
}

async function readMonth(month, selected, readList) {
  const query = new URLSearchParams(month === null ? {} : { month });
  const date = month === null ? "" : `?${query}`;
  if (month === selected && page.showsDeleted) query.set("includeDeleted", true);
  const [summary, rows, adjusted] = await Promise.all([
    month === null || month === selected ? readList(`/api/summary${date}`) : null,
    readList(`/api/expenses?${query}`),
    readList(`/api/adjustments${date}`),
  ]);
  return {
    ...rows,
    summary,
    adjustments: adjusted.adjustments,
    matches:
      rows.month === adjusted.month &&
      (month === null || month === rows.month) &&
      (summary === null || summary.month === rows.month),
  };
}

async function readLists(ledger) {
  const selected = page.requestedMonth;
  const today = ledgerDay();
  const checks = checksFor(ledger.epoch);
  // null asks the server for its current month. Read each additional month once,
  // even when the journal, the overview and a duplicate check all need it.
  const journal = [null, ...earlierMonths(today, ledger.startMonth)];
  const backdated = checks.map(({ month }) => month).filter((month) => !today.startsWith(month));
  const requested = [...new Set([...journal, selected, ...backdated])];
  const readList = (path) => read(path, ledger.epoch);
  const [months, catalogue, { merchants }, bills, { months: trend }, memories] = await Promise.all([
    Promise.all(requested.map((month) => readMonth(month, selected, readList))),
    readList("/api/categories"),
    readList("/api/merchants"),
    readList("/api/bills"),
    readList("/api/trend"),
    readList("/api/memories").then(indexMemories),
  ]);
  return {
    months,
    current: months[0],
    listed: months[requested.indexOf(selected)],
    journal: months.slice(0, journal.length),
    checks, catalogue, merchants, bills, trend, memories,
  };
}

// A null ledger locks the form while its replacement is being read.
function showInactive(ledger = null) {
  wasReviewShown = false;
  changingMonth = false;
  Object.assign(page, {
    ledger, bills: kNoBills, memories: kNoMemories, currentExpenses: [], month: null, requestedMonth: null, showsDeleted: false,
  });
  // During a restore the disabled form keeps the draft's button order until the new catalog arrives.
  if (ledger !== null) {
    page.categories = [];
    page.merchants = [];
    updateChoices();
  }
  resetEntries();
  resetDays();
  resetSearch();
  resetHistory();
  resetMemories();
  redraw("spending");
  $("show-deleted").setAttribute("aria-pressed", "false");
  $("spent").replaceChildren();
  $("sum").replaceChildren();
  $("show-budget").hidden = false;
  $("remaining").textContent = ledger === null
    ? t.loading
    : ledger.status === "not_started" ? t.session.startsIn(longMonth(ledger.startMonth)) : t.session.noLedger;
  for (const id of ["show-adjustment", "trend", "progress", "month-bar", "show-deleted", "show-history"]) {
    $(id).hidden = true;
  }
  if (ledger !== null) renderSetup();
  mentionTwins([]);
  renderBills();
  renderDraft();
}

function showActive(ledger, lists, known, addingAdjustments, addingCategories) {
  const { months, current, listed, catalogue, merchants, bills, checks, journal, trend } = lists;
  const { categories } = catalogue;
  const { epoch } = ledger;
  const context = { member: page.me.email, epoch };
  Object.assign(page, { ledger, categories, merchants, bills, memories: lists.memories, currentExpenses: current.expenses });
  syncCurrency();
  page.month = listed === current ? null : listed.month;
  renderSetup();
  forgetRecorded(known);
  updateChoices(catalogue);
  renderBalance(current.summary);
  const expenses = months.flatMap((month) => month.expenses);
  expenses.forEach((expense) => editor.observe(expense, context));
  editor.render(); // an open receipt can be outside all the months just read
  mentionTwins(expenses, checks);
  listDays(journal, context);
  renderEntries(listed, context);
  renderOverview(listed, listed === current);
  renderTrend(trend, listed.month);
  renderMemories(listed);
  renderDraft();
  adjustments.observe(months.flatMap((month) => month.adjustments), { epoch, attempts: addingAdjustments });
  catalog.observe(categories, { epoch, attempts: addingCategories });
  renderWaiting();
  clearComplaint();
}

// Only the latest refresh may draw, so a slow old answer cannot win.
let latestRefresh = 0;

// An entry that a person has to settle is shown by itself when the page loads.
let wasReviewShown = false;

async function refresh({ isAgain = false } = {}) {
  if (page.isStuck) {
    return;
  }

  forgetCurrency();
  const known = recorded.length;
  const ticket = ++latestRefresh;
  const stale = () => ticket !== latestRefresh || page.isStuck;

  try {
    const me = await read("/api/me");

    if (stale()) {
      return;
    }

    if (page.me !== null && page.me.email !== me.email) {
      if (!page.isBusy) {
        memberChanged();
      }
      return;
    }

    if (page.me === null) {
      const opened = await openOutbox(me.email);

      // Another refresh, perhaps for another member, has taken over, or the
      // member has to decide first.
      if (opened === null || stale()) {
        return;
      }

      page.me = me;
      startSending(opened); // does not wait for the lists, nor they for it
      loadSamples();
      renderSamples();
    }

    // Only a ledger read after an addition was kept can supersede it.
    const [addingAdjustments, addingCategories] = await Promise.all([adjustments.pending(), catalog.pending()]);
    const epochs = knownEpochs();
    const ledger = await read("/api/ledger");

    if (stale()) {
      return;
    }

    if (page.ledger?.epoch && page.ledger.epoch !== ledger.epoch) {
      showInactive();
    }
    configureLedger(ledger);
    // An empty database has no epoch and proves no replacement.
    if (ledger.epoch !== undefined) {
      epochs.delete(ledger.epoch);
      wasReviewShown &&= epochs.size === 0;
      await reviewReplaced(epochs, ledger.epoch);
      if (stale()) {
        return;
      }
    }

    if (ledger.status !== "active") {
      showInactive(ledger);
      return;
    }

    const lists = await readLists(ledger);
    if (stale()) {
      return;
    }

    if (!agree(lists)) {
      if (!isAgain) {
        await refresh({ isAgain: true });
      } else {
        complain(t.session.readPartly, [readAgainAction()]);
      }
      return;
    }

    showActive(ledger, lists, known, addingAdjustments, addingCategories);
    if (isSearching()) search({ isAgain });
    if (isHistoryShown()) readHistory({ isAgain });

    if (!wasReviewShown) {
      wasReviewShown = true;
      await presentReview();
    }
  } catch (error) {
    if (stale()) {
      return;
    }

    if (error instanceof LedgerChanged) {
      showInactive();
      if (!isAgain) return refresh({ isAgain: true });
    }
    if (!(error instanceof SignedOut)) {
      complain(t.session.unread, [readAgainAction()]);
    } else if (!page.isBusy) {
      showSignedOut();
    }
  } finally {
    if (ticket === latestRefresh) changingMonth = false;
  }
}

// Rapid taps accumulate in flight. After a failure, refresh retries the target
// but the month controls count from the month still on screen.
let changingMonth = false;
const navigationMonth = () => (changingMonth ? page.requestedMonth : page.month);

function listMonth(month, showsDeleted = page.showsDeleted) {
  page.requestedMonth = month === ledgerDay().slice(0, 7) ? null : month;
  changingMonth = true;
  page.showsDeleted = showsDeleted;
  $("show-deleted").setAttribute("aria-pressed", String(showsDeleted));
  return refresh();
}

function showMonth(delta) {
  // The buttons are only disabled once the answer is drawn, so quick taps can
  // get ahead of them.
  if (page.ledger === null) {
    return;
  }

  const current = ledgerDay().slice(0, 7);
  const month = monthWithin(navigationMonth() ?? current, delta, page.ledger.startMonth, current);

  if (month !== null) {
    listMonth(month);
  }
}

$("previous-month").addEventListener("click", () => showMonth(-1));
$("next-month").addEventListener("click", () => showMonth(1));
$("this-month").addEventListener("click", () => listMonth(ledgerDay().slice(0, 7)));
$("show-deleted").addEventListener("click", () => listMonth(navigationMonth(), !page.showsDeleted));

// Only regroup separators that were already in the right places before
// this edit. A comma from a keyboard, paste, drop or IME belongs to the user.
let fallbackEdit = null;

function groupAmount(event) {
  fallbackEdit = null;
  const { target: field, inputType, data } = event;
  if (event.isComposing || !field.matches('[inputmode="numeric"], [inputmode="decimal"]')) {
    return;
  }

  const { value, selectionStart, selectionEnd } = field;
  const replacesAll = selectionStart === 0 && selectionEnd === value.length;
  if (!replacesAll && value.normalize("NFKC").includes(",") && regroup(value, 0)?.text !== value) {
    return;
  }

  let start = selectionStart;
  let end = selectionEnd;
  let insert = "";
  if (inputType === "deleteContentBackward" || inputType === "deleteContentForward") {
    if (start === end) {
      if (inputType === "deleteContentBackward") {
        start = Math.max(0, start - 1);
      } else {
        ++end;
      }
    }
  } else if (
    ["insertText", "insertFromPaste"].includes(inputType) &&
    data !== null &&
    /^[\d.]+$/.test(data.normalize("NFKC"))
  ) {
    insert = data;
  } else {
    return;
  }

  const next = value.slice(0, start) + insert + value.slice(end);
  const grouped = regroup(next, start + insert.length);
  if (grouped === null || grouped.text === next) {
    return;
  }

  // Prefer a native edit so the browser can undo it.
  if (event.cancelable && document.execCommand) {
    field.select();
    try {
      if (document.execCommand("insertText", false, grouped.text)) {
        event.preventDefault();
        field.setSelectionRange(grouped.cursor, grouped.cursor);
        return;
      }
    } catch {
      // Some browsers disallow a nested edit.
    }
    field.setSelectionRange(selectionStart, selectionEnd);
  }

  fallbackEdit = { field, inputType, next, grouped };
}

// Before the form validates, repair only the exact digit edit we predicted.
// In particular, missing paste data is not proof that no comma was inserted.
function finishGrouping(event) {
  const edit = fallbackEdit;
  fallbackEdit = null;
  if (!edit || event.isComposing || edit.field !== event.target || edit.inputType !== event.inputType) {
    return;
  }
  const { field, next, grouped } = edit;
  if (field.value === next) {
    field.value = grouped.text;
    field.setSelectionRange(grouped.cursor, grouped.cursor);
  }
}

document.addEventListener("beforeinput", groupAmount);
document.addEventListener("input", finishGrouping, { capture: true });

$("show-budget").addEventListener("click", () => budget.open());
$("show-adjustment").addEventListener("click", () => adjustments.open());

enableSheets();
window.addEventListener("storage", ({ key }) => {
  if (key === null || key.startsWith("nest-event:")) {
    forgetActiveChoice();
    renderDraft();
  }
});

// Each in its own language, for whoever cannot read this one.
$("languages").append(
  ...otherLanguages.map(([code, { tag, name }]) => {
    const switchTo = () => {
      chooseLanguage(code);
      location.reload();
    };
    const button = action(name, () => {
      if (hasOnlyCopy()) {
        askBefore(t.storage.beforeSwitch, t.ok, () => $("menu").close());
      } else if (drafts().some((draft) => !isBlank(draft))) {
        askBefore(t.switchLanguage, name, switchTo, t.dialog.keepEditing);
      } else {
        switchTo();
      }
    });
    button.lang = tag;
    return button;
  }),
);

renderDraft();
showView(lastView());
refresh();
