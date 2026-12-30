// Elements, and what keeps them from being tapped by mistake.

import { icon as makeIcon } from "./icons.js";
import { t } from "./text.js";

export const $ = (id) => document.getElementById(id);

export const isLonger = (text, limit) => text.length > 2 * limit || [...text].length > limit;

// maxlength cuts off UTF-16 units, even before composition and trimming finish.
// Check the code points of the value that would actually be sent instead.
export function textLimit(id, label) {
  const limit = Number($(id).dataset.maxPoints);
  return (value) => (isLonger(value, limit) ? t.tooLong(label, limit) : "");
}

export function element(tag, className = "", text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function listItem(child) {
  const row = element("li");
  row.append(child);
  return row;
}

export function action(text, onClick) {
  const button = element("button", "", text);
  button.type = "button";
  button.addEventListener("click", onClick);
  return button;
}

// What a row is about: the shop or the reason first, then its kind. The spaces
// are for those who hear it.
export function makeWhat(icon, name, kind, note) {
  const what = element("span", "what");
  const add = (className, text) => {
    if (text) what.append(" ", element("span", className, text));
  };
  what.append(makeIcon(icon));
  add("name", name);
  add("kind", kind);
  add("note", note);
  return what;
}

export function askBefore(question, label, proceed, cancelLabel = null) {
  const dialog = $("decision");
  $("decision-title").textContent = question;
  const cancel = $("decline");
  cancel.hidden = cancelLabel === null;
  cancel.textContent = cancelLabel;
  cancel.onclick = () => dialog.close();
  const button = $("proceed");
  button.textContent = label;
  button.onclick = () => {
    dialog.close();
    proceed();
  };
  hold(button);
  dialog.showModal();
}

export const kSwapMs = 400;
export const kConflictMs = 800; // an overwrite replaces the original action

// Other buttons are about to stand in the same places, or the same ones to do the
// opposite: the second half of a double tap must not reach them.
const holdTimers = new WeakMap();

export function hold(part) {
  part.inert = true;
  clearTimeout(holdTimers.get(part));
  holdTimers.set(
    part,
    setTimeout(() => {
      part.inert = false;
    }, kSwapMs),
  );
}

// For when more than that moves. A dialog holds itself.
export const holdPage = () => document.querySelectorAll("body > :not(dialog)").forEach(hold);

// Rebuilds a row of buttons only when its own content differs: replacing one
// under a finger would lose the tap. Where a tap could now mean another category,
// or record another bill, none is taken for a moment.
const drawn = {};
const kMoves = { categories: "categories", spending: "bills", waiting: "bills", bills: "bills" };

export function redraw(id, content = null, makeButtons = () => []) {
  const text = JSON.stringify(content);

  if (drawn[id] !== text) {
    const isFirst = (drawn[id] ?? "null") === "null";
    drawn[id] = text;
    $(id).replaceChildren(...makeButtons());

    if (!isFirst && kMoves[id] !== undefined) {
      hold($(kMoves[id]));
    }
  }
}
