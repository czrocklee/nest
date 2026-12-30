// Asks when both members have recorded the same amount (design §10.2).

import { $, action, element, hold, makeWhat, redraw } from "./dom.js";
import { money } from "./entry.js";
import { clearReceipt } from "./messages.js";
import { amountsOf, app, categoryOf, nameOfAnyDay, nameOrId, page, recorderOf } from "./page.js";
import { t } from "./text.js";

const kTwinMs = 30 * 60 * 1000;
let pending = []; // confirmed here, not yet seen in a list
let pairs = [];
let selected = null;

export function askAbout({ id, spentOn }, epoch) {
  pending.push({ id, epoch, month: spentOn.slice(0, 7) });
}

// A back-dated entry may be in neither the journal nor the month on screen.
export function checksFor(epoch) {
  return [...pairs, ...pending].filter((entry) => entry.epoch === epoch);
}

function findTwin(own, expenses) {
  const month = own.spentOn.slice(0, 7);
  const at = Date.parse(own.createdAt);
  return expenses.find((other) => {
    const age = at - Date.parse(other.createdAt);
    return (
      other.amount === own.amount &&
      other.createdBy !== own.createdBy &&
      other.deletedAt === null &&
      other.spentOn.startsWith(month) &&
      (age > 0 || (age === 0 && other.id < own.id)) &&
      age <= kTwinMs
    );
  });
}

// Only a list read after confirmation can rule out a missing entry.
export function mentionTwins(expenses, checked = []) {
  const candidates = checksFor(page.ledger?.epoch);
  pairs = [];
  // Another tab's entry can be confirmed before we finish reading its ledger.
  if (page.ledger !== null) pending = [];
  for (const candidate of candidates) {
    const { id, epoch } = candidate;
    const own = expenses.find((entry) => entry.id === id);
    if (!own) {
      if (!checked.includes(candidate)) pending.push(candidate);
    } else if (own.createdBy === page.me.email && own.deletedAt === null) {
      const twin = findTwin(own, expenses);
      if (twin) {
        pairs.push({ id, epoch, month: own.spentOn.slice(0, 7), own, twin });
      }
    }
  }
  renderChecks();
}

const pairFor = (id) => pairs.find((pair) => pair.id === id || pair.twin.id === id);
export const reviewing = (id) => pairFor(id) !== undefined;

function renderChecks() {
  const first = pairs[0];
  redraw("checks", [pairs.length, first?.id, first?.own.amount], () => {
    hold($("checks"));
    hold($("bills")); // a payment button may move under a finger
    if (pairs.length === 0) {
      return [];
    }
    const summary = t.twin.summary(pairs.length, money(first.own.amount));
    return [action(summary, () => review(first.id))];
  });

  if ($("compare").open) {
    if (reviewing(selected)) {
      review(selected);
    } else {
      $("compare").close();
    }
  }
}

function row(expense) {
  const { categoryId, merchant, spentOn, note } = expense;
  const icon = categoryOf(categoryId)?.icon ?? "";
  const category = nameOrId(categoryId);
  const detail = [nameOfAnyDay(spentOn), category, recorderOf(expense)].join(" · ");
  const item = element("li", "item");
  item.append(makeWhat(icon, merchant ?? category, detail, note), element("span", "money", amountsOf(expense)));
  return item;
}

export function review(id) {
  const pair = pairFor(id);
  if (!pair || pair.epoch !== page.ledger?.epoch) {
    return;
  }
  const dialog = $("compare");
  selected = pair.id;
  redraw("comparison", [pair, pairs.length, page.categories], () => comparison(pair));
  if (!dialog.open) {
    dialog.showModal();
  }
}

$("compare").addEventListener("close", () => {
  if (!$("compare").open) {
    redraw("comparison");
  }
});

function comparison({ id, epoch, own, twin }) {
  const dialog = $("compare");
  const minutes = Math.round((Date.parse(own.createdAt) - Date.parse(twin.createdAt)) / 60_000);
  const amount = money(own.amount);
  const button = (name, text, act) => {
    const control = action(text, (event) => {
      if (dialog.open && event.currentTarget.isConnected && page.ledger?.epoch === epoch && !page.isStuck) {
        act();
      }
    });
    control.id = `compare-${name}`;
    hold(control); // a second tap must not answer the next question
    return control;
  };

  const entries = element("ul", "rows pair");
  entries.append(row(twin), row(own));
  const content = [
    element("p", "", t.twin.question(twin.createdByName, minutes, amount)),
    entries,
    element("p", "", t.twin.hint),
  ];
  if (pairs.length > 1) {
    const next = button("next", t.twin.next, () => {
      const index = pairs.findIndex((pair) => pair.id === id);
      review(pairs[(index + 1) % pairs.length].id);
    });
    content.push(next);
  }
  const keep = button("keep", t.twin.keep, () => {
    dialog.close();
    pairs = pairs.filter((pair) => pair.id !== id);
    renderChecks();
    app.refresh();
  });
  const remove = button("remove", t.twin.remove(amount), () => {
    dialog.close();
    clearReceipt({ id, epoch });
    app.editor.remove(own, { member: own.createdBy, epoch });
  });
  remove.className = "warn";
  return [...content, keep, remove];
}
