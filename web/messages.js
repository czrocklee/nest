// Receipts live below the keys. Other changes have their own messages.

import { $, action, element, hold } from "./dom.js";
import { page } from "./page.js";
import { t } from "./text.js";

// News goes by itself, but not while nobody can see it or an entry is under way.
const kNewsMs = 6000;

function fade(isShown, dismiss) {
  setTimeout(() => {
    if (!isShown()) {
      return;
    }

    if (document.hidden || page.isBusy || page.isSending || document.querySelector("dialog[open]") !== null) {
      fade(isShown, dismiss);
    } else {
      dismiss();
    }
  }, kNewsMs);
}

let lastNotice = 0;
let currentReceipt = null;
let pendingId = null;

export function clearPending({ requestId }) {
  if (pendingId === requestId) clearNotice();
}

export function clearReceipt({ id, epoch }) {
  if (currentReceipt !== null && currentReceipt.id === id && currentReceipt.epoch === epoch) {
    clearNotice();
  }
}

export function notify(text, { isProblem = false, actions = [], open = null, receipt = null, pending = null } = {}) {
  if (page.isStuck) {
    return; // what a locked page asks for stays
  }

  if ($("notice").classList.contains("problem") && $("notice-actions").childElementCount &&
      $("notice-text").textContent !== text) {
    hold($("messages").parentElement);
  }
  const ticket = ++lastNotice;
  currentReceipt = receipt;
  pendingId = pending?.requestId ?? null;

  if (!isProblem) {
    fade(() => ticket === lastNotice, clearNotice);
  }

  const label = open ? action(text, open) : text;
  $("notice-text").replaceChildren(label);
  $("notice-actions").replaceChildren(...actions);
  if (actions.length > 0) hold($("notice-actions"));
  $("notice").classList.toggle("problem", isProblem);
  $("notice").classList.remove("empty");
  const box = $("notice").getBoundingClientRect();
  if (isProblem || (box.top < innerHeight && box.bottom > innerHeight)) {
    $("notice").scrollIntoView({ block: "nearest" });
  }
}

export function clearNotice() {
  if (page.isStuck) {
    return;
  }

  ++lastNotice;
  currentReceipt = null;
  pendingId = null;
  $("notice-text").textContent = "";
  $("notice-actions").replaceChildren();
  $("notice").classList.remove("problem");
  $("notice").classList.add("empty");
}

// For a problem that asks for nothing.
export const dismissAction = () => action(t.ok, clearNotice);

export function toast(text, isProblem, actions = [], onDismiss = null) {
  const item = element("div", isProblem ? "toast problem" : "toast");
  const dismiss = onDismiss ?? (() => item.remove());
  item.append(element("p", "", text), ...actions, ...(isProblem ? [action(t.ok, dismiss)] : []));
  $("toasts").append(item);
  if (actions.length > 0) hold(item);
  if (isProblem || actions.length > 0) item.scrollIntoView({ block: "nearest" });

  if (!isProblem) {
    fade(() => item.isConnected, dismiss);
  }
  return item;
}

// News of a change, of which there is one at most, that of the change tapped last.
// It ends when the next entry begins or the changed one has a later version.
let done = null; // {id, item}

export function tellDone(id, text, actions) {
  clearDone();
  done = { id, item: toast(text, false, actions, clearDone) };
}

// Only that of this change, if one is named.
export function clearDone(id = done?.id) {
  if (done?.id !== id) return;
  done?.item.remove();
  done = null;
}

// That the lists are old, until they are read. Beside the notice, which may just
// have told of an entry.
let complaint = null;

export function clearComplaint() {
  complaint?.remove();
  complaint = null;
}

export function complain(text, actions) {
  clearComplaint();
  complaint = toast(text, true, actions, clearComplaint);
}

// A duplicate check, unlike a receipt, can outlive the next entry.
export function clearNews() {
  clearNotice();
  clearComplaint();
  clearDone();
}

$("messages").addEventListener("click", (event) => {
  hold($("messages"));
  hold($("status"));

  if ($("notice").contains(event.target) && event.target.closest("button, .problem") === null) {
    clearNotice();
  }
});
