import { $, askBefore, hold, holdPage } from "./dom.js";
import { t } from "./text.js";

// User dismissals go through the same guard. A successful save, or the
// browser forcibly closing a dialog, still goes through its normal close path.
const guards = new WeakMap();
let discardAnchor = null;

export function guardEdits(id, hasChanges, close, closeWarning = null) {
  const sheet = $(id);
  const button = $(`${id}-close`);
  function dismiss() {
    if (!sheet.open || button.disabled) return;
    if (!hasChanges()) {
      close();
      return;
    }
    discardAnchor = button;
    const warning = closeWarning?.();
    askBefore(warning ?? t.dialog.discardQuestion, warning ? t.close : t.dialog.discard, close, t.dialog.keepEditing);
  }
  guards.set(sheet, dismiss);
  button.addEventListener("click", dismiss);
  sheet.addEventListener("close", () => {
    // The browser can force a close, and its event may arrive after another opening.
    if (!sheet.open) close();
  });
}

function outside(sheet, { clientX, clientY }) {
  const box = sheet.getBoundingClientRect();
  return clientX < box.left || clientX >= box.right || clientY < box.top || clientY >= box.bottom;
}

// Keep the question within reach of ×, including after the keyboard retracts.
function placeDiscard() {
  const question = $("decision");
  if (!question.open || !discardAnchor || $("decline").hidden) return;
  const { bottom, right } = discardAnchor.getBoundingClientRect();
  const top = Math.min(bottom + 6, innerHeight - question.offsetHeight - 12);
  question.style.setProperty("--anchor-top", `${top}px`);
  question.style.setProperty("--anchor-right", `${innerWidth - right}px`);
}

export function enableSheets() {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const resize = new ResizeObserver(placeDiscard);
  window.addEventListener("resize", placeDiscard);
  for (const sheet of document.querySelectorAll("dialog")) {
    if (guards.has(sheet) || sheet === $("decision")) resize.observe(sheet);
    const dismiss = guards.get(sheet) ?? (() => sheet.close());
    const closeButton = $(`${sheet.id}-close`);
    let backdrop = null;
    let drag = null;

    function reset() {
      drag = null;
      backdrop = null;
      sheet.style.removeProperty("translate");
    }

    sheet.addEventListener("cancel", (event) => {
      event.preventDefault();
      dismiss();
    });
    function holdBehind() {
      holdPage();
      // A confirmation can expose the form or menu beneath it.
      if (sheet === $("decision")) document.querySelectorAll("dialog[open]:not(#decision)").forEach(hold);
    }

    sheet.addEventListener("close", () => {
      if (sheet === $("decision") && !sheet.open) {
        discardAnchor = null;
        sheet.style.removeProperty("--anchor-top");
        sheet.style.removeProperty("--anchor-right");
      }
      reset();
      holdBehind();
    });
    sheet.addEventListener("pointerdown", (event) => {
      reset();
      if (!event.isPrimary || event.button !== 0 || closeButton?.disabled) return;
      if (event.target === sheet && outside(sheet, event)) {
        backdrop = event;
      } else if (event.target.closest("h2")) {
        drag = event;
        sheet.setPointerCapture(event.pointerId);
      }
    });
    // Firefox can send the click to a button behind a dialog dismissed on
    // pointerup by closedby="any". Consume the backdrop click before closing.
    sheet.addEventListener("click", (event) => {
      const start = backdrop;
      backdrop = null;
      if (start && event.target === sheet && outside(sheet, event) &&
          Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 10) {
        event.preventDefault();
        dismiss();
      }
    });
    sheet.addEventListener("pointermove", (event) => {
      if (event.pointerId !== drag?.pointerId || reduced.matches) return;
      const distance = Math.max(0, event.clientY - drag.clientY);
      sheet.style.translate = `0 ${distance}px`;
    });
    sheet.addEventListener("pointerup", (event) => {
      if (event.pointerId !== drag?.pointerId) return;
      const dy = event.clientY - drag.clientY;
      const dx = event.clientX - drag.clientX;
      reset();
      if (dy >= 64 && dy > Math.abs(dx)) {
        holdBehind();
        dismiss();
      }
    });
    sheet.addEventListener("pointercancel", reset);
    sheet.addEventListener("lostpointercapture", (event) => {
      if (drag?.pointerId === event.pointerId) reset();
    });
  }
}
