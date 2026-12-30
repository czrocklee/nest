import { $ } from "./dom.js";

// Only a committed turn changes the view. The neighbour is the real page, not
// a copy with duplicate IDs, live regions and click handlers.
export function enableSwipes(panes, index, offset, select) {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const excluded = "input, select, textarea, dialog, #keypad, #submit, #merchants, #days, #months, #messages, #status";
  let drag = null;
  let suppressClick = false;

  function hidePreview() {
    if (drag.preview) {
      drag.preview.classList.remove("peeking");
      drag.preview.style.removeProperty("top");
      drag.preview.style.removeProperty("transform");
      drag.preview = null;
    }
  }

  function finish(commit) {
    if (!drag) return;
    const { pane, from, to } = drag;
    hidePreview();
    pane.style.removeProperty("transform");
    document.body.classList.remove("turning");
    drag = null;
    if (commit && index() === from) select(to);
  }

  document.addEventListener("pointerdown", (event) => {
    finish(false);
    suppressClick = false;
    const from = index();
    const pane = panes[from];
    if (!event.isPrimary || event.button !== 0 || !pane?.contains(event.target) || event.target.closest(excluded)) return;
    const x = event.clientX;
    if (event.pointerType === "touch" && (x < 24 || innerWidth - x < 24)) return;
    drag = { id: event.pointerId, pane, from, x, y: event.clientY, start: event.timeStamp };
  }, true);

  document.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const { pane, from, x, y } = drag;
    const dx = event.clientX - x;
    if (drag.to === undefined) {
      const dy = event.clientY - y;
      if (Math.abs(dy) > 12 && Math.abs(dx) < Math.abs(dy) * 1.4) return finish(false);
      if (Math.abs(dx) < 16) return;
      suppressClick = true;
      pane.setPointerCapture(event.pointerId);
      document.body.classList.add("turning");
    }
    const direction = dx < 0 ? 1 : -1;
    const to = from + direction;
    if (drag.to !== to) {
      hidePreview();
      drag.to = to;
      if (panes[to] && !reduced.matches) {
        drag.preview = panes[to];
        drag.preview.classList.add("peeking");
        drag.preview.style.top = `${$("bar").offsetHeight - offset(to)}px`;
      }
    }
    if (!reduced.matches) {
      const width = pane.offsetWidth;
      const move = -direction * Math.min(width, drag.preview ? Math.abs(dx) : Math.min(28, Math.abs(dx) / 6));
      pane.style.transform = `translateX(${move}px)`;
      if (drag.preview) drag.preview.style.transform = `translateX(${move + direction * width}px)`;
    }
  });
  document.addEventListener("pointerup", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const distance = (event.clientX - drag.x) * (drag.from - drag.to);
    const speed = distance / Math.max(1, event.timeStamp - drag.start);
    finish(panes[drag.to] && (distance > drag.pane.offsetWidth * 0.24 || (distance > 45 && speed > 0.45)));
  });
  document.addEventListener("click", (event) => {
    if (suppressClick && event.detail) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  for (const type of ["pointercancel", "blur", "resize"]) {
    window.addEventListener(type, () => finish(false));
  }
  document.addEventListener("keydown", (event) => {
    const from = index();
    if (from < 0 || event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.metaKey ||
        event.ctrlKey || event.shiftKey || event.target.closest("input, select, textarea, dialog")) return;
    const next = from + (event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0);
    if (next !== from && panes[next]) {
      event.preventDefault();
      select(next);
      document.querySelector('#bar [aria-pressed="true"]').focus({ preventScroll: true });
    }
  });
}
