// The header, and what the month listed came to: its balance and the spending by
// category and merchant (design §8.5, §10.2).

import { $, action, element, listItem, redraw } from "./dom.js";
import { showOnly } from "./entries.js";
import { baseCurrency, currencySymbol, describeBalance, describeSum, groupSpending, shiftMonth, money } from "./entry.js";
import { icon } from "./icons.js";
import { app, categoryOf, page } from "./page.js";
import { longMonth, shortMonth, t } from "./text.js";

export function renderBalance(summary) {
  const view = describeBalance(summary);
  $("remaining").replaceChildren(element("span", "label", view.label), " ", element("span", "", view.amount));
  $("remaining").classList.toggle("warn", view.isShort);
  $("remaining").style.setProperty("--digits", view.amount.length);
  const month = t.overview.spentIn(shortMonth(summary.month));
  $("spent").replaceChildren(element("span", "label", month), " ", element("span", "", money(summary.spent)));
}

function renderHero(summary, isCurrent) {
  const view = describeBalance(summary);
  const month = shortMonth(summary.month);
  $("hero").classList.toggle("past", !isCurrent);
  $("hero").classList.toggle("short", view.isShort);
  $("hero-label").textContent = isCurrent
    ? t.overview[view.isShort ? "shortIn" : "leftIn"](month)
    : t.overview[view.isShort ? "shortOf" : "leftOf"](month, shortMonth(shiftMonth(summary.month, 1)));
  const unit = currencySymbol(baseCurrency);
  const [before, after] = view.amount.split(unit);
  $("hero-amount").replaceChildren(before, element("span", "unit", unit), after);
  $("hero-amount").style.setProperty("--digits", view.amount.length);
  $("progress").hidden = view.progress === null;
  $("progress").classList.toggle("over", view.isShort);
  $("progress").firstElementChild.style.width = `${(view.progress ?? 0) * 100}%`;
  $("hero-spent").replaceChildren(t.overview.spent, " ", element("b", "", money(summary.spent)));
  $("hero-available").replaceChildren(t.overview.available, " ", element("b", "", money(summary.available)));
}

// The latest months side by side, each with its budget. A tap lists that month.
// While that changes nothing but the month, the bars stay the same buttons.
export function renderTrend(months, listed) {
  $("trend").hidden = months.length < 2; // nothing to compare
  const top = Math.max(1, ...months.flatMap(({ base, spent }) => [base, spent]));
  const heightOf = (amount) => `${(Math.max(amount, 0) / top) * 100}%`;
  redraw("months", [months, baseCurrency], () =>
    months.map(({ month, base, spent }) => {
      const button = action("", () => app.listMonth(month));
      button.dataset.month = month;
      button.setAttribute("aria-label", t.trend.month(longMonth(month), money(spent), money(base)));
      const plot = element("span", "plot");
      plot.append(element("span", "bar"), element("span", "budget"));
      plot.firstElementChild.style.height = heightOf(spent);
      plot.lastElementChild.style.bottom = heightOf(base);
      button.append(plot, String(Number(month.slice(5))));
      return button;
    }),
  );

  const marked = new Set(page.memories.notes.filter(({ text }) => text).map(({ month }) => month));
  for (const button of $("months").children) {
    button.classList.toggle("noted", marked.has(button.dataset.month));
    button.setAttribute("aria-pressed", String(button.dataset.month === listed));
  }
}

// More categories than this, and those after the first few fold into one row, so
// that the list below stays in sight.
const kMostRows = 6;

// The rows of the spending that are open, by category ID or kRest, and the month
// they were opened in.
const kRest = "rest";
let opened = { month: null, rows: new Set() };

const makeFigures = ({ count, amount }) => [
  element("span", "count", t.overview.count(count)),
  " ",
  element("span", "money", money(amount)),
];

// A row that opens what it is made of. It stays where it is, and so do those
// above it. share is that of its bar, or null for a row without one.
function makeGroup(id, name, share, figures, parts) {
  const details = element("details", id === kRest ? "rest" : "");
  details.open = opened.rows.has(id);
  details.addEventListener("toggle", () => opened.rows[details.open ? "add" : "delete"](id));
  const bar = element("span", "bar");

  if (share !== null) {
    bar.append(element("span"));
    bar.firstElementChild.style.width = `${share * 100}%`;
  }

  const summary = element("summary");
  summary.append(...name, " ", bar, ...makeFigures(figures));
  const list = element("ul");
  list.append(...parts);
  details.append(summary, list);
  return listItem(details);
}

function makeSpending(groups) {
  if (groups.length === 0) {
    return [element("li", "empty", t.list.empty)];
  }

  const heading = element("li", "heading");
  const count = groups.reduce((sum, group) => sum + group.count, 0);
  heading.append(element("h2", "", t.overview.categories), t.overview.totals(groups.length, count));
  const makeCategory = (group) => {
    const { icon: symbol, name } = categoryOf(group.categoryId);
    const share = Math.max(group.amount, 0) / Math.max(groups[0].amount, 1);
    const { categoryId, merchants } = group;
    const parts = merchants.map((merchant) => {
      const part = action("", () => showOnly({ categoryId, merchant: merchant.name }));
      part.className = "part";
      part.append(element("span", "name", merchant.name ?? t.overview.noMerchant), " ", ...makeFigures(merchant));
      return part;
    });
    if (merchants.length > 1) {
      const all = action(t.overview.showThese(group.count), () => showOnly({ categoryId }));
      all.className = "all";
      parts.unshift(all);
    }
    return makeGroup(categoryId, [icon(symbol), " ", element("span", "name", name)], share, group, parts.map(listItem));
  };

  // The bars compare only if they all have the same room.
  $("spending").style.setProperty("--money", `${Math.max(...groups.map(({ amount }) => money(amount).length))}ch`);
  const rows = groups.map(makeCategory);
  if (rows.length > kMostRows) {
    const rest = groups.slice(kMostRows - 1);
    const sum = (field) => rest.reduce((sum, group) => sum + group[field], 0);
    const figures = { count: sum("count"), amount: sum("amount") };
    const folded = rows.splice(kMostRows - 1);
    rows.push(makeGroup(kRest, [t.overview.rest(rest.length)], null, figures, folded));
  }
  return [heading, ...rows];
}

// What the month listed came to.
export function renderOverview({ summary, expenses, adjustments }, isCurrent) {
  if (opened.month !== summary.month) {
    opened = { month: summary.month, rows: new Set() };
  }

  renderHero(summary, isCurrent);
  $("trend-budget").textContent = `${t.trend.budget} ${money(summary.base)}`;
  $("sum").replaceChildren(
    ...describeSum(summary, adjustments, isCurrent).flatMap(([name, amount]) => [
      element("dt", "", name),
      element("dd", "", amount),
    ]),
  );
  $("sum").classList.toggle("short", summary.remaining < 0);
  $("show-budget").hidden = !isCurrent; // both act on the balance of today
  $("show-adjustment").hidden = !isCurrent;
  $("show-month-entries").hidden = isCurrent;
  const groups = groupSpending(expenses);
  redraw("spending", [summary.month, groups, page.categories], () => makeSpending(groups));
}
