import { $, hold, holdPage } from "./dom.js";
import { showAll } from "./entries.js";
import { renderDraft } from "./form.js";
import { app, isWaitingToStart, page } from "./page.js";
import { t } from "./text.js";
import { enableSwipes } from "./swipe.js";

const views = ["overview", "entry", "journal"];
const tabs = [...document.querySelectorAll("#bar nav button")];
const panes = tabs.map((tab) => $(tab.getAttribute("aria-controls")));
const offsets = new Map();
let current = null;
let origin = "entry";

export function lastView() {
  try {
    const view = localStorage.getItem("nest-view");
    if (views.includes(view)) {
      return view;
    }
  } catch {}
  return "entry";
}

const isPanel = (name) => name === "search" || name === "history";

// Back closes a full-page panel, not the app. Tab changes never add history entries.
history.scrollRestoration = "manual";
window.addEventListener("popstate", ({ state }) => {
  if (isPanel(current)) {
    back();
  } else if (isPanel(state?.panel) && page.ledger?.status === "active") {
    $(`show-${state.panel}`).click();
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !event.isComposing && isPanel(current) && !document.querySelector("dialog[open]")) {
    event.preventDefault();
    back();
  }
});

export function showView(name, top) {
  const waiting = isWaitingToStart();
  if (waiting) {
    name = page.ledger.status === "uninitialized" ? "setup" : "overview";
  }
  if (views.includes(current)) {
    origin = current;
    offsets.set(current, window.scrollY);
  }
  if (isPanel(name) && history.state?.panel !== name) {
    history.pushState({ panel: name }, "");
  } else if (isPanel(current) && history.state?.panel === current && !isPanel(name)) {
    history.back();
  }
  current = name;
  const active = views.indexOf(name);
  for (const [i, pane] of panes.entries()) {
    pane.hidden = active !== i;
    tabs[i].setAttribute("aria-pressed", String(i === active));
  }
  for (const id of ["setup", "history", "search"]) {
    $(id).hidden = id !== name;
  }
  $("bar").hidden = isPanel(name);
  $("bar").classList.toggle("unstarted", waiting);
  $("balance").disabled = waiting;
  $("dock").hidden = waiting || active < 0 || name === "entry";
  $("status").hidden = active < 0;
  // Feedback has one owner. It never covers a tab, the search icon or a key.
  const host = name === "overview" ? $("overview") : panes[active] ?? $(name);
  const before = name === "entry" ? $("preview") : name === "overview" ? $("trend") : host.firstElementChild;
  if ($("messages").parentElement !== host) {
    host.insertBefore($("messages"), before);
    host.insertBefore($("status"), before);
  }
  if (!waiting && active >= 0) {
    try {
      localStorage.setItem("nest-view", name);
    } catch {}
    if (name === "entry") {
      showAll();
      renderDraft();
    } else {
      $("jump").textContent = name === "journal" ? t.nav.select : t.nav.monthEntries;
    }
  }
  window.scrollTo(0, top ?? offsets.get(name) ?? 0);
}

export const back = () => showView(origin);

export function showForm() {
  for (const id of ["event", "events", "recap"]) $(id).close();
  holdPage();
  showView("entry", 0);
}

function select(i) {
  const name = views[i];
  showView(name, name === current || name === "entry" ? 0 : undefined);
}

tabs.forEach((tab, i) => tab.addEventListener("click", () => select(i)));
$("show-entry").addEventListener("click", showForm);
$("all-days").addEventListener("click", () => showView("journal", 0));
$("balance").addEventListener("click", () => {
  if (page.month !== null || page.requestedMonth !== null) {
    app.listMonth(null);
  }
  showView("overview", 0);
});

for (const id of ["show-bills", "unsent"]) {
  const button = $(id);
  const list = $(button.getAttribute("aria-controls"));
  button.addEventListener("click", () => {
    list.hidden = !list.hidden;
    button.setAttribute("aria-expanded", String(!list.hidden));
    hold(list);
    if (!list.hidden) list.scrollIntoView({ block: "nearest" });
  });
}

for (const id of ["show-sum", "hero"]) {
  $(id).addEventListener("click", () => $("breakdown").showModal());
}
$("show-menu").addEventListener("click", () => {
  for (const id of ["menu-events", "menu-year", "menu-history", "menu-categories"]) {
    $(id).hidden = page.ledger?.status !== "active";
  }
  $("menu").showModal();
});
$("menu-history").addEventListener("click", () => {
  $("menu").close();
  $("show-history").click();
});
$("menu-categories").addEventListener("click", () => {
  $("menu").close();
  app.manageCategories();
});

enableSwipes(panes, () => isWaitingToStart() ? -1 : views.indexOf(current), (i) => offsets.get(views[i]) ?? 0, select);
