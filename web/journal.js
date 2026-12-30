// The three-row preview and the journal share whole days. A short preview
// must not make the subtotal a sum of just the rows on screen.
import { $, action, element } from "./dom.js";
import { dayList, emptyDay, groupDays, rowsOf, showAll } from "./entries.js";
import { daysBefore, monthOf, shiftMonth, ledgerDay, total, money } from "./entry.js";
import { app, nameOfAnyDay, page } from "./page.js";
import { longMonth, shortDay, t, weekdayOf } from "./text.js";
import { showView } from "./views.js";

let journal = null; // what was read: its rows, their months and context, and the next older month
let days = new Map();
let first = null;

// The device's most recent seven days, which can straddle two months, and all
// the member has asked for, independent of the month in the overview. The
// unnamed request is for the server's month, which the device's clock can miss.
export function earlierMonths(today, { startMonth, serverLedgerDay }) {
  const previous = shiftMonth(monthOf(serverLedgerDay), -1);
  const months = new Set([today, daysBefore(today, 6)].map(monthOf));
  for (let month = previous; first && month >= first; month = shiftMonth(month, -1)) months.add(month);
  return [...months].filter((month) => month >= startMonth && month <= previous);
}

export function resetDays() {
  journal = null;
  days.clear();
  first = null;
  $("older").hidden = true;
  $("choose-day").close();
  drawJournal();
  drawPreview();
}

export function listDays(months, context) {
  const loaded = new Set(months.map(({ month }) => month));
  const expenses = months.flatMap((rows) => rows.expenses.filter(({ deletedAt }) => deletedAt === null));
  const adjustments = months.flatMap((rows) => rows.adjustments);
  let older = shiftMonth(months[0].month, -1);
  while (loaded.has(older)) older = shiftMonth(older, -1);
  journal = { expenses, adjustments, loaded, context, older };
  $("older").hidden = older < page.ledger.startMonth;
  $("older").textContent = t.nav.older(longMonth(older));
  $("older").disabled = false;
}

function heading(date, today, group, onClick) {
  const title = onClick ? action("", onClick) : element("div");
  title.className = "day";
  const name = nameOfAnyDay(date, today);
  title.append(element("strong", "", name));
  const extra = t.days.includes(name) ? `${shortDay(date)} ` : "";
  title.append(element("small", "", extra + weekdayOf(date)));
  const parts = element("span", "subtotal");
  const { count, amount } = total(group.expenses);
  if (count) parts.append(element("small", "", t.nav.count(count)));
  if (group.waiting.length) parts.append(element("small", "warn", t.waiting.count(group.waiting.length)));
  if (count) {
    const hasRefund = group.expenses.some((expense) => expense.amount < 0);
    const text = amount < 0 ? t.nav.returned(money(-amount)) : hasRefund ? t.nav.net(money(amount)) : money(amount);
    parts.append(element("b", "", text));
  } else if (!group.waiting.length) {
    parts.append(element("small", "", group.adjustments.length ? t.nav.onlyAdjustment : t.nav.none));
  }
  title.append(parts);
  return title;
}

function dayRows(date, group, context, today) {
  const day = element("li");
  day.dataset.date = date;
  const header = element("div", "day-heading");
  const rows = element("ul", "rows");
  const jump = group.limit ? () => jumpTo(date) : date === today ? chooseDay : null;
  header.append(heading(date, today, group, jump));
  day.append(header, rows);
  for (const row of rowsOf(group, context)) {
    rows.append(row);
    if (rows.childElementCount === group.limit) break;
  }
  if (date === today && !rows.childElementCount) rows.append(element("li", "empty-day", t.nav.empty));
  return [day];
}

const drawJournal = dayList("days-list", dayRows);
const drawPreview = dayList("preview", dayRows);

function* previewDays() {
  let limit = 3;
  for (const [date, group] of days) {
    yield [date, { ...group, limit }];
    limit -= group.waiting.length + group.adjustments.length + group.expenses.length;
    if (limit <= 0) break;
  }
}

export function renderDays(waiting) {
  if (!journal || page.ledger?.status !== "active") return;
  const { expenses, adjustments, loaded, context } = journal;
  const today = ledgerDay();
  days = groupDays(expenses, adjustments, { waiting, loaded, today });
  drawPreview(previewDays(), context, today);
  drawJournal(days, context, today);
  if ($("choose-day").open) renderWeek();
}

function jumpTo(date) {
  $("choose-day").close();
  showView("journal", 0);
  if (date !== ledgerDay()) document.querySelector(`#days-list [data-date="${date}"]`)?.scrollIntoView();
}

function renderWeek() {
  const today = ledgerDay();
  const buttons = Array.from({ length: 7 }, (_, i) => {
    const date = daysBefore(today, i);
    const button = heading(date, today, days.get(date) ?? emptyDay(), () => jumpTo(date));
    button.disabled = !days.has(date);
    return button;
  });
  $("week").replaceChildren(...buttons);
}

function chooseDay() {
  renderWeek();
  $("choose-day").showModal();
}

function monthEntries() {
  $("monthly").scrollIntoView();
}

$("older").addEventListener("click", async () => {
  first = journal.older;
  $("older").disabled = true;
  await app.refresh();
  $("older").disabled = false;
});
$("jump").addEventListener("click", () => $("journal").hidden ? monthEntries() : chooseDay());
$("show-month-entries").addEventListener("click", monthEntries);
$("monthly-link").addEventListener("click", async () => {
  showView("overview", 0);
  showAll();
  await app.listMonth(null, true);
  if (!$("listed").hidden && page.month === null && $("this-month").hidden) monthEntries();
});
$("by-month").addEventListener("click", () => {
  $("choose-day").close();
  showView("overview", 0);
});
