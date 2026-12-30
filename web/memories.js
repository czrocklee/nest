import { $, action, element, redraw } from "./dom.js";
import { datedList, editor, groupDays } from "./entries.js";
import { groupSpending, merchantKey, shiftMonth, signedMoney, ledgerDay, total, money } from "./entry.js";
import { assignEntries, editEvent, editMonth } from "./memory-edit.js";
import { activeEvent, app, eventTitle, nameOrId, page, read, refreshIfReplaced, setActiveEvent } from "./page.js";
import { dateRange, longDay, longMonth, shortMonth, t } from "./text.js";
import { showView } from "./views.js";

const monthOf = (date) => date.slice(0, 7);
const noteOf = (month) => page.memories.notes.find((note) => note.month === month)?.text;
const allEvents = () => [...page.memories.events.values()];
const eventsOf = (month) => allEvents().filter(({ startsOn, endsOn }) => monthOf(startsOn) <= month && monthOf(endsOn) >= month);
const span = ({ startsOn, endsOn }) => dateRange(startsOn, endsOn);
const sum = (rows) => t.list.sum(
  rows.reduce((n, row) => n + row.count, 0), money(rows.reduce((n, row) => n + row.amount, 0)),
);

async function jumpTo(month, day) {
  $("yearbook").close();
  showView("overview", 0);
  app.showAll();
  await app.listMonth(month);
  if (day && !$("listed").hidden && page.month === month) {
    document.querySelector(`#entries [data-date="${day}"]`)?.scrollIntoView();
  }
}

function link(title, description, open) {
  const button = action("", open);
  button.className = "story-link";
  button.append(element("strong", "", title), element("span", "muted", description));
  return button;
}

function eventLink(event) {
  const { count, amount } = event.total ?? { count: 0, amount: 0 };
  const spending = t.memory.wholeEvent(t.list.sum(count, money(amount)));
  return link(event.title, `${span(event)} · ${spending}`, () => showEvent(event.id));
}

export function findMemories(query) {
  const words = query.trim().toLowerCase().split(/\s+/);
  const matches = (text) => text && words.every((word) => text.toLowerCase().includes(word));
  const { notes } = page.memories;
  const results = query ? [
    ...notes.filter(({ text }) => matches(text)).map(({ month, text }) => link(longMonth(month), text, () => jumpTo(month))),
    ...allEvents().filter(({ title, note }) => matches(`${title} ${note}`)).map(eventLink),
  ] : [];
  $("found-memories").replaceChildren(...results);
  return results.length;
}

// Recaps are projections of confirmed entries. Refunds reduce the total but
// don't count as visits to a shop or compete for the largest purchase.
function recap({ month, expenses }) {
  const { count, amount } = total(expenses);
  const shops = new Map();
  let largest = null;
  for (const row of expenses) {
    if (row.deletedAt || row.amount < 0) continue;
    if (!largest || row.amount > largest.amount) largest = row;
    if (!row.merchant) continue;
    const key = merchantKey(row.merchant);
    if (!shops.has(key)) shops.set(key, { name: row.merchant, visits: 0 });
    ++shops.get(key).visits;
  }
  const [favorite, second] = [...shops.values()].sort((a, b) => b.visits - a.visits);
  const story = [element("p", "story-total", t.list.sum(count, money(amount)))];
  if (favorite) {
    const visits = favorite.visits > 1 && favorite.visits !== second?.visits
      ? t.memory.visits(shops.size, favorite.name, favorite.visits)
      : t.memory.shops(shops.size);
    story.push(element("p", "", visits));
  }
  if (largest) story.push(element("p", "", t.memory.largest(largest.merchant ?? nameOrId(largest.categoryId), money(largest.amount))));
  if (month > page.ledger.startMonth && month < monthOf(ledgerDay())) {
    const lastMonth = shiftMonth(month, -1);
    const previous = page.memories.months.find((row) => row.month === lastMonth);
    story.push(element("p", "muted", t.memory.change(signedMoney(amount - (previous?.amount ?? 0)))));
  }
  if (noteOf(month)) story.push(element("p", "story-note", noteOf(month)));
  story.push(...eventsOf(month).map(eventLink));
  $("recap-title").textContent = t.memory.forMonth(longMonth(month));
  $("recap-content").replaceChildren(...story);
}

let year;
function showYear(value) {
  year = value;
  const now = monthOf(ledgerDay());
  const { startMonth } = page.ledger;
  const months = page.memories.months.filter(({ month }) => Number(month.slice(0, 4)) === year);
  $("year-summary").textContent = t.about(String(year), sum(months));
  $("earlier-year").disabled = year <= Number(startMonth.slice(0, 4));
  $("later-year").disabled = year >= Number(now.slice(0, 4));
  const timeline = [];
  for (let i = 1; i <= 12; ++i) {
    const month = `${year}-${String(i).padStart(2, "0")}`;
    if (month < startMonth || month > now) continue;
    const row = months.find((row) => row.month === month);
    const story = [noteOf(month), ...eventsOf(month).map(({ title }) => title)].filter(Boolean);
    const button = link(shortMonth(month), story.join(" · "), () => jumpTo(month));
    button.append(element("b", "", money(row?.amount ?? 0)));
    timeline.push(button);
  }
  $("year-months").replaceChildren(...timeline);
  if (!$("yearbook").open) $("yearbook").showModal();
}

$("earlier-year").addEventListener("click", () => showYear(year - 1));
$("later-year").addEventListener("click", () => showYear(year + 1));
$("menu-year").addEventListener("click", () => {
  $("menu").close();
  showYear(Number(ledgerDay().slice(0, 4)));
});

const anniversaryKey = "nest-anniversary";
try { $("show-anniversary").checked = localStorage.getItem(anniversaryKey) !== "off"; }
catch { $("show-anniversary").checked = true; }

function renderAnniversary() {
  const row = page.memories.anniversary;
  const button = $("anniversary");
  button.hidden = !row || !$("show-anniversary").checked || ledgerDay().slice(5) !== row.spentOn.slice(5);
  if (button.hidden) return;
  const what = [eventTitle(row.eventId), row.note, row.merchant, money(row.amount)].filter(Boolean);
  button.replaceChildren(element("strong", "", t.memory.then(longDay(row.spentOn))), element("span", "", what.join(" · ")));
  button.onclick = () => jumpTo(monthOf(row.spentOn), row.spentOn);
}
$("show-anniversary").addEventListener("change", () => {
  try { localStorage.setItem(anniversaryKey, $("show-anniversary").checked ? "on" : "off"); } catch {}
  renderAnniversary();
});

const drawEvent = datedList("event-entries", longDay);
let eventRead = 0;
async function showEvent(id) {
  const event = page.memories.events.get(id);
  const sheet = $("event");
  const ticket = ++eventRead;
  if (!event) {
    sheet.close();
    return;
  }
  const context = { epoch: page.ledger.epoch, member: page.me.email };
  const today = ledgerDay();
  const active = activeEvent()?.id === id;
  const toggle = $("toggle-event");
  toggle.hidden = today < event.startsOn || today > event.endsOn;
  toggle.textContent = t.memory[active ? "stop" : "startHere"];
  toggle.onclick = () => {
    if (page.ledger?.epoch !== context.epoch) return;
    setActiveEvent(active ? null : id);
    app.showForm();
  };
  $("event-title").textContent = event.title;
  $("event-dates").textContent = span(event);
  $("event-story").textContent = event.note;
  $("edit-event").onclick = () => editEvent(event);
  $("assign-event").onclick = () => assignEntries(event);
  if (!sheet.open) {
    drawEvent();
    $("event-total").textContent = "";
    $("event-categories").replaceChildren();
    sheet.dataset.id = id;
    sheet.showModal();
  }
  $("event-status").textContent = t.loading;
  const stale = () => ticket !== eventRead || !sheet.open || context.epoch !== page.ledger?.epoch;
  try {
    const { expenses } = await read(`/api/events/${id}/expenses`, context.epoch);
    if (stale()) return;
    expenses.forEach((row) => editor.observe(row, context));
    const groups = groupSpending(expenses);
    $("event-total").textContent = sum(groups);
    $("event-categories").replaceChildren(...groups.map(({ categoryId, amount }) =>
      element("span", "", `${nameOrId(categoryId)} ${money(amount)}`)));
    drawEvent(groupDays(expenses, []), context);
    $("event-status").textContent = "";
  } catch (error) {
    if (!stale() && !refreshIfReplaced(error)) $("event-status").textContent = t.session.unread;
  }
}

function drawLinks(id, events) {
  const rows = events.map(({ id, title, startsOn, endsOn, total }) => ({ id, title, startsOn, endsOn, total }));
  redraw(id, rows, () => id === "all-events" && !rows.length ? [element("p", "muted", t.memory.explain)] : rows.map(eventLink));
}
$("menu-events").addEventListener("click", () => {
  $("menu").close();
  drawLinks("all-events", allEvents());
  $("events").showModal();
});
$("new-event").addEventListener("click", () => editEvent());

export function renderMemories(listed) {
  const { month } = listed;
  const note = noteOf(month);
  $("keepsakes").hidden = false;
  $("write-memory").textContent = note || t.memory.write;
  $("write-memory").classList.toggle("story-note", !!note);
  $("write-memory").onclick = () => editMonth(month);
  $("show-recap").onclick = () => {
    recap(listed);
    $("recap").showModal();
  };
  $("recap-year").onclick = () => {
    $("recap").close();
    showYear(Number(month.slice(0, 4)));
  };
  drawLinks("month-events", eventsOf(month));
  renderAnniversary();
  if ($("recap").open) recap(listed);
  if ($("yearbook").open) showYear(year);
  if ($("events").open) drawLinks("all-events", allEvents());
  if ($("event").open) showEvent($("event").dataset.id);
}

export function resetMemories() {
  ++eventRead;
  for (const id of ["assign", "event", "events", "recap", "yearbook"]) $(id).close();
  $("keepsakes").hidden = $("anniversary").hidden = true;
  redraw("month-events");
  redraw("all-events");
  drawEvent();
}
