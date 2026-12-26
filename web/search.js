// Finds entries of every month by what their rows say (design §10.2).

import { $ } from "./dom.js";
import { datedList, editor, groupDays } from "./entries.js";
import { yen } from "./entry.js";
import { findMemories } from "./memories.js";
import { nameOfAnyDay, page, read, SignedOut } from "./page.js";
import { showSignedOut } from "./sending.js";
import { t } from "./text.js";
import { back, showView } from "./views.js";

const kPauseMs = 300; // in typing, before the server is asked

// Only the answer to the latest question may draw.
let latest = 0;
let pause = 0;

export const isSearching = () => !$("search").hidden;
const drawFound = datedList("found", nameOfAnyDay);

function show(status, expenses = [], context = null) {
  const hits = findMemories(status ? $("search-text").value.trim() : "");
  $("search-status").textContent = hits && status === t.search.nothing ? "" : status;
  drawFound(groupDays(expenses, []), context);
}

export function resetSearch() {
  ++latest;
  clearTimeout(pause);
  show($("search-text").value.trim() ? t.search.searching : "");
}

export async function search() {
  clearTimeout(pause);
  const ticket = ++latest;
  const words = $("search-text").value.trim().replace(/\s+/g, " ");

  if (words === "") {
    show("");
    return;
  }

  if (page.ledger?.status !== "active") {
    return; // being read again, and what has been typed is asked for after that
  }

  const context = { member: page.me.email, epoch: page.ledger.epoch };

  try {
    const { count, amount, expenses } = await read(`/api/search?q=${encodeURIComponent(words)}`);

    if (ticket !== latest) {
      return;
    }

    expenses.forEach((expense) => editor.observe(expense, context));
    const text =
      count === 0
        ? t.search.nothing
        : count > expenses.length
          ? t.search.foundMore(count, yen(amount), expenses.length)
          : t.search.found(count, yen(amount));
    show(text, expenses, context);
  } catch (error) {
    if (ticket !== latest) {
      return;
    }

    show(t.search.failed);

    if (error instanceof SignedOut) {
      showSignedOut();
    }
  }
}

$("show-search").addEventListener("click", () => {
  $("search-text").value = "";
  resetSearch();
  showView("search", 0);
  $("search-text").focus();
});
$("search-text").addEventListener("input", () => {
  ++latest;
  clearTimeout(pause);
  pause = setTimeout(search, kPauseMs);
  findMemories("");
  $("search-status").textContent = t.search.searching;
});
$("search-text").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) {
    event.target.blur(); // the keyboard covers half of what was found
    search();
  }
});
$("close-search").addEventListener("click", back);
