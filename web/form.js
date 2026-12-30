// The entry form with its drafts (design §10.1).

import { nextCurrency, otherCurrency, rateFor, rememberCurrency } from "./currency.js";
import { $, action, element, hold, redraw, textLimit } from "./dom.js";
import {
  amountOf,
  baseCurrency,
  convertDigits,
  currencies,
  currencySymbol,
  daysBefore,
  digitsOf,
  enteredAmount,
  findMerchants,
  groupDigits,
  hasDecimals,
  isSameMerchant,
  isWithinLimit,
  money,
  monthOf,
  pressKey,
  singleLine,
  toBase,
  ledgerDay,
} from "./entry.js";
import { icon } from "./icons.js";
import { clearNews } from "./messages.js";
import {
  activeEvent,
  app,
  categoryOf,
  nameOfAnyDay,
  nameOfCategory,
  nameOfDay,
  page,
  setActiveEvent,
} from "./page.js";
import { isSame } from "./pending.js";
import { t } from "./text.js";

const emptyDraft = () => ({
  digits: "",
  separator: "", // an invalid physical key, until erased
  currency: nextCurrency(),
  isRefund: false,
  merchant: "",
  typed: "", // as the merchant; one picked from the row differs
  categoryId: null,
  chosenFrom: null, // {epoch, name}: the ledger with that category, and its name
  spentOn: null, // only an empty form follows today across midnight
  event: null, // {id, epoch, inherited}: refunds and corrections keep their own link
  skipsEvent: false,
  startedAt: null,
  sample: null,
  corrects: null, // the entry it stands for, which waits until this one is kept
  mark: null, // what the form holds, unless the member started it there
  needsChoice: false, // the next digit could belong to a different entry
  edited: false, // a prefilled draft has changes that would be lost
  showsRest: false, // the category panel shows the less used ones
});

export let draft = emptyDraft();

// Whether nothing is in it, although something may have been.
export const isBlank = ({ digits, separator, categoryId, merchant, spentOn, mark }) =>
  digits === "" && !separator && categoryId === null && merchant === "" && mark === null &&
  (spentOn === null || spentOn === ledgerDay());

// Drafts that made room for another entry.
let shelved = [];
export const drafts = () => [draft, ...shelved];

// Entries that are being corrected are in the form instead.
export const isInForm = (entry) =>
  drafts().some(({ corrects }) => corrects !== null && isSame(corrects, entry));

// Milliseconds that go on across a reload.
export const clock = () => performance.timeOrigin + performance.now();

// ---------------------------------------------------------------- drawing

// In a ledger restored since, the same ID may name another category.
function checkCategory(held) {
  const { categoryId, chosenFrom } = held;

  if (categoryId === null || page.ledger === null || page.ledger.epoch === chosenFrom.epoch) {
    return;
  }

  if (nameOfCategory(categoryId) === chosenFrom.name) {
    held.chosenFrom = { epoch: page.ledger.epoch, name: chosenFrom.name };
  } else {
    held.categoryId = null;
  }
}

// The merchants on offer. They change only when another category is chosen or
// something else is typed: news of the other member's entries must not move them
// under a finger.
let offered = { key: "", names: [] };

const kPickerPauseMs = 150;
let delayedQuote = null;

function pauseQuote() {
  clearTimeout(delayedQuote?.timer);
  delayedQuote = null;
  if (draft.currency === baseCurrency || amountOf(draft) === 0) return;

  const picked = draft;
  const timer = setTimeout(() => {
    delayedQuote = null;
    if (draft === picked) draftRate(draft.spentOn ?? ledgerDay());
  }, kPickerPauseMs);
  delayedQuote = { draft, timer };
}

function draftRate(spentOn) {
  const { currency } = draft;
  const target = baseCurrency;
  if (page.ledger?.status !== "active" || currency === target || !isValidDate(spentOn)) return null;

  function showQuote() {
    if (page.ledger?.status !== "active" || target !== baseCurrency) return;
    if (draft.currency === currency && (draft.spentOn ?? ledgerDay()) === spentOn && amountOf(draft) !== 0) renderDraft();
  }
  return rateFor(spentOn, currency, delayedQuote?.draft === draft ? null : showQuote);
}

// What the ledger will record, or null while the rate is not known.
function estimate(amount, spentOn) {
  if (draft.currency === baseCurrency || amount === 0) return amount;
  const rate = draftRate(spentOn);
  return rate === null ? null : toBase(amount, rate, draft.currency);
}

function describeAmount(amount, inBase) {
  const entered = money(amount, draft.currency);
  return draft.currency === baseCurrency || inBase === null ? entered : `${entered} ≈ ${money(inBase)}`;
}

// Measure both at full size in the same layout, after the date has taken its space.
function fitForm() {
  const amount = $("amount");
  const submit = $("submit");
  amount.style.fontSize = "";
  submit.classList.remove("long");

  const isLong = submit.scrollHeight > submit.clientHeight;
  if (amount.scrollWidth > amount.clientWidth) {
    const fixed = $("currency").offsetWidth;
    const size = parseFloat(getComputedStyle(amount).fontSize);
    const scale = (amount.clientWidth - fixed - 1) / (amount.scrollWidth - fixed);
    // Rounding each digit at the new size can leave the whole amount a few pixels too wide.
    for (let px = Math.floor(size * scale); px > 0; --px) {
      amount.style.fontSize = `${px}px`;
      if (amount.scrollWidth <= amount.clientWidth) break;
    }
  }
  submit.classList.toggle("long", isLong);
}

function renderAmount(amount) {
  const { digits, separator, currency, isRefund, mark } = draft;
  $("show-entry").textContent = isBlank(draft)
    ? t.list.newEntry
    : t.nav.resume(amount ? money(amount, currency) : null);

  const display = $("amount");
  const toggle = $("currency");
  const switchLabel = t.form.switchCurrency(currency, otherCurrency(currency));
  if (toggle.title !== switchLabel) {
    toggle.title = switchLabel;
    toggle.setAttribute("aria-label", switchLabel);
  }
  $("currency-code").classList.toggle("foreign", currency !== baseCurrency);
  if (display.dataset.currency !== currency) {
    display.dataset.currency = currency;
    const unit = $("amount-unit");
    unit.textContent = currencySymbol(currency);
    if (currency === "CNY" && display.matches(":lang(zh)")) $("digits").after(unit);
    else $("digits").before(unit);
    $("currency-code").value = currency;
    const decimal = hasDecimals(currency);
    $("key-00").textContent = decimal ? "." : "00";
    $("key-00").setAttribute("aria-label", decimal ? t.form.point : "00");
  }

  $("sign").textContent = isRefund ? "−" : "";
  display.classList.toggle("refund", isRefund);
  display.classList.toggle("muted", amount === 0);
  const value = groupDigits(digits) + separator;
  if ($("digits").textContent !== value) $("digits").textContent = value;

  const marker = $("mark");
  const label = mark === null ? "" : `${mark} ✕`;
  if (marker.textContent !== label) {
    marker.hidden = mark === null;
    marker.textContent = label;
    if (mark === null) marker.removeAttribute("aria-label");
    else marker.setAttribute("aria-label", t.form.mark(mark));
  }
}

function setPressed(button, pressed) {
  const value = String(pressed);
  if (button.getAttribute("aria-pressed") !== value) button.setAttribute("aria-pressed", value);
}

function isValidDate(spentOn) {
  const date = $("date");
  return date.value.length === 10 && date.value === spentOn && date.validity.valid;
}

function renderDate(spentOn, today) {
  const firstDay = `${page.ledger?.startMonth ?? monthOf(today)}-01`;
  const date = $("date");
  if (date.min !== firstDay) date.min = firstDay;
  if (date.max !== today) date.max = today;
  if (date.value !== spentOn) date.value = spentOn;

  const label = `${date.value.length === 10 ? nameOfDay(spentOn, today) : t.date} ▾`;
  const show = $("show-days");
  if (show.textContent !== label) show.textContent = label;
  show.classList.toggle("past", spentOn !== today);

  $("days").querySelectorAll("button").forEach((button, i) => {
    const day = daysBefore(today, i);
    button.disabled = day < firstDay;
    setPressed(button, day === spentOn);
  });
}

// Erasing the amount can leave the form blank without ending the draft's skip.
const followsActiveEvent = () => !draft.skipsEvent && isBlank(draft);

// A started draft can lose its automatic link, never switch to a different event.
function draftEvent() {
  if (followsActiveEvent()) return activeEvent();
  const { event, spentOn } = draft;
  if (!event || event.epoch !== page.ledger?.epoch) return;
  // The entry can come from a search or a receipt, before the event itself is read.
  if (event.inherited) return page.memories.events.get(event.id) ?? { id: event.id };
  const active = activeEvent(spentOn);
  if (active?.id === event.id) return active;
}

let shownEventId;

function renderEvent() {
  const event = draftEvent();
  if (shownEventId !== event?.id) holdForm();
  shownEventId = event?.id;
  const chip = $("active-event");
  chip.hidden = !event;
  if (event) {
    chip.textContent = event.title === undefined
      ? t.memory.skipUnnamed
      : t.memory[isBlank(draft) ? "active" : "skip"](event.title);
  }
}

const merchantLimit = textLimit("merchant", t.merchant);

// Show a changed date or link before taking a tap to record it.
export function readyDraft() {
  const eventId = draftEvent()?.id;
  if ($("date").max !== ledgerDay() || eventId !== shownEventId) {
    renderDraft();
    return;
  }
  if (isValidDate(draft.spentOn) && !merchantLimit(draft.merchant.trim())) return { ...draft, eventId };
}

// The button says what it records, or what is still missing.
function renderSubmit(category, amount, spentOn, today) {
  const inBase = estimate(amount, spentOn);
  const merchant = draft.merchant.trim();
  const missing = [
    amount === 0 && t.form.noAmount,
    inBase !== null && !isWithinLimit(inBase) && t.form.tooMuch,
    category === null && t.form.noCategory,
    merchantLimit(merchant),
    !isValidDate(spentOn) && t.form.invalidDate,
  ].filter(Boolean);
  $("submit").disabled = draft.separator !== "" || missing.length > 0;

  if (draft.separator !== "") {
    $("submit").textContent = t.form.eraseSeparator;
  } else if (missing.length > 0) {
    $("submit").textContent = t.form.missing(missing);
  } else {
    $("submit").replaceChildren(
      ...(spentOn === today ? [] : [element("span", "", nameOfAnyDay(spentOn, today)), " "]),
      `${t.form.record(`${category.icon} ${category.name}`)} `,
      ...(merchant === "" ? [] : [element("span", "merchant", merchant), " "]),
      element("span", "", describeAmount(amount, inBase)),
    );
  }
}

export function renderDraft() {
  const category = categoryOf(draft.categoryId) ?? null;
  const amount = amountOf(draft);
  const today = ledgerDay();
  const spentOn = draft.spentOn ?? today;
  renderMerchants(category);
  renderChoices(category);
  renderAmount(amount);
  renderDate(spentOn, today);
  renderEvent();
  renderSubmit(category, amount, spentOn, today);

  const inactive = page.ledger?.status !== "active";
  const locked = page.isBusy || page.isStuck;
  $("show-budget").disabled = page.ledger === null || page.ledger.status === "uninitialized";
  $("show-search").hidden = inactive;
  $("timings-clear").disabled = locked;
  $("entry").disabled = locked || inactive;
  // A waiting entry can be opened before the ledger read finishes.
  const correct = $("correct-waiting");
  if (correct) correct.hidden = inactive;
  fitForm();
}

const kPlaces = 12;
let choices = [];

// Keep the buttons in place during entry. Otherwise a recently popular
// category from the overflow can borrow the last visible slot.
export function updateChoices({ categories, byUse, lately } = {}) {
  if (!byUse) {
    choices = [];
    return;
  }
  const byId = new Map(categories.map((category) => [category.id, category]));
  const keepOrder = !isBlank(draft) || draft.showsRest;
  if (keepOrder && choices.length === byId.size && choices.every(({ id }) => byId.has(id))) {
    choices = choices.map(({ id }) => byId.get(id)); // keep the order, not stale names
  } else {
    choices = byUse.map((id) => byId.get(id));
    const last = kPlaces - 2;
    const index = choices.findIndex(({ id }, i) => i > last && lately.includes(id));
    if (index !== -1) {
      const [lent] = choices.splice(index, 1);
      choices.splice(last, 0, lent);
    }
  }
  drafts().forEach(checkCategory);
}

const kMore = { id: "", icon: "⋯", name: t.form.more };
const kBack = { id: "", icon: "↩", name: t.form.back };
const kManage = { id: "", icon: "⚙️", name: t.form.manage };

function fillPlace(button, { id, icon: symbol, name }) {
  if (button.dataset.id !== String(id)) button.dataset.id = id;
  if (button.textContent !== `${symbol}${name}`) {
    button.replaceChildren(icon(symbol), element("span", "name", name));
  }
}

function makePlace(category, onTap) {
  const button = action("", onTap);
  fillPlace(button, category);
  return button;
}

function renderMerchants(category) {
  const recent = $("recent");
  const key = JSON.stringify([page.ledger?.epoch, draft.categoryId, draft.typed]);

  if (offered.key !== key) {
    offered = { key, names: findMerchants(page.merchants, draft) };
    recent.scrollLeft = 0; // the latest ones first, even if the names are the same
    redraw("recent", offered.names, () =>
      offered.names.map((name) =>
        action(name, () => {
          hold(recent);
          choose(draft.merchant === name ? { merchant: "", typed: "" } : { merchant: name });
        }),
      ),
    );
  }

  // A merchant already marked in the row need not also be in the field.
  const field = $("merchant");
  const marked = offered.names.includes(draft.merchant) && document.activeElement !== field;
  const written = marked ? "" : draft.merchant;
  const hint = category === null && !written ? t.form.recentHint : "";
  if (recent.dataset.hint !== hint) recent.dataset.hint = hint;
  if (field.value !== written) field.value = written;
  for (const button of recent.children) {
    setPressed(button, button.textContent === draft.merchant);
  }
}

// A fixed number of places, so that the buttons below never move. The last one
// leads to the rest and back, and shows a chosen one of the rest.
function renderChoices(selected) {
  if (choices.length === 0) {
    redraw("categories"); // not read yet
    return;
  }

  const isRest = draft.showsRest;
  const shown = isRest ? choices.slice(kPlaces - 1) : choices.slice(0, kPlaces - 1);
  $("categories").classList.toggle("rest", isRest);
  redraw("categories", [shown, isRest], () => [
    ...shown.map((category) => makePlace(category, () => chooseCategory(category.id))),
    ...(isRest ? [makePlace(kManage, () => app.manageCategories())] : []),
    makePlace(kMore, () => change({ showsRest: !draft.showsRest })),
  ]);
  const isAside = selected !== null && !shown.includes(selected);
  fillPlace($("categories").lastElementChild, isRest ? kBack : isAside ? selected : kMore);
  for (const button of $("categories").children) {
    setPressed(button, Number(button.dataset.id) === selected?.id);
  }
}

// Another draft has just come into the form, maybe one that is complete: the
// second half of a double tap must not record or change it.
const holdForm = () => hold($("entry"));

// ---------------------------------------------------------------- drafts

// Ends the entry in the form: a draft that made room comes back.
export function leaveDraft() {
  if (shelved.length === 0) {
    draft = emptyDraft();
    return;
  }

  holdForm();
  const back = shelved.pop();
  // Without a word it would look like the one just recorded.
  const mark = back.mark ?? t.form.unfinished;
  const needsChoice = mark === t.form.unfinished && !back.isRefund && back.digits !== "";
  draft = { ...back, mark, needsChoice };
}

// Ends the drafts that have not been kept yet, clock included.
export function dropDrafts() {
  shelved = shelved.filter(({ sample }) => sample !== null);

  if (draft.sample === null) {
    leaveDraft();
    renderDraft();
  }
}

// Tapping the same reminder or refund again must not reset a partly entered amount.
export function fillForm(mark, { eventId, ...fields }) {
  const sameKind = (held) => held.mark === mark && held.corrects === null;
  const resume = drafts().find((held) =>
    sameKind(held) && held.sourceEpoch === page.ledger.epoch &&
    held.sourceId === fields.sourceId && held.sourceVersion === fields.sourceVersion,
  );
  if (resume !== draft && !isBlank(draft) && (!sameKind(draft) || draft.edited)) {
    shelved.push(draft);
  }
  if (resume) {
    shelved = shelved.filter((held) => held !== resume);
    draft = resume;
    app.showForm();
    return;
  }

  const { categoryId } = fields;
  const merchant = singleLine(fields.merchant);
  const chosenFrom = fields.chosenFrom ?? { epoch: page.ledger.epoch, name: nameOfCategory(categoryId) };
  draft = {
    ...emptyDraft(),
    spentOn: ledgerDay(),
    typed: merchant, // it stays when the category is corrected
    sourceEpoch: chosenFrom.epoch, // unlike the category, the source cannot move to another ledger
    chosenFrom,
    event: eventId ? { id: eventId, epoch: chosenFrom.epoch, inherited: true } : null,
    startedAt: clock(),
    mark,
    ...fields,
    merchant,
  };
  checkCategory(draft);
  app.showForm();
}

// A refund is an entry of its own, booked today and not on the day of the
// expense (P4, design §8.1). It starts as a refund of the whole amount.
export function startRefund(expense) {
  const { merchant, categoryId, currency } = expense;
  clearNews();
  fillForm(t.form.refund, {
    sourceId: expense.id,
    sourceVersion: expense.version,
    eventId: expense.eventId,
    digits: digitsOf(enteredAmount(expense), currency),
    currency,
    isRefund: true,
    merchant: merchant ?? "",
    categoryId,
  });
}

// ---------------------------------------------------------------- taps and keys

export function change(fields, { fromPicker = false } = {}) {
  syncCurrency();
  const followEvent = followsActiveEvent();
  const edited = draft.edited || (draft.mark !== null &&
    ["digits", "currency", "categoryId", "merchant", "spentOn", "separator", "event"].some(
      (key) => key in fields && fields[key] !== draft[key],
    ));
  draft = { ...draft, ...fields, edited };
  if (isBlank(draft)) {
    draft.spentOn = null;
    if (!("currency" in fields)) draft.currency = nextCurrency();
  } else {
    draft.spentOn ??= ledgerDay();
  }
  if (followEvent && draft.spentOn !== null) {
    const active = activeEvent();
    draft.event = active ? { id: active.id, epoch: page.ledger.epoch } : null;
  }
  if (fromPicker) pauseQuote();
  renderDraft();
}

// A category, merchant or date can start the entry before the first digit.
export function syncCurrency() {
  if (isBlank(draft)) draft.currency = nextCurrency();
}

export function followCurrency() {
  const { currency } = draft;
  syncCurrency();
  if (draft.currency !== currency) renderDraft();
}

// Choosing a category or a merchant is part of the entry like the amount is, so
// whichever comes first starts the clock.
function choose(fields) {
  clearNews();
  change({ ...fields, startedAt: draft.startedAt ?? clock() });
}

function chooseCategory(categoryId) {
  // A merchant picked from the row of another category goes with it.
  const isOther =
    categoryId !== draft.categoryId &&
    draft.typed === "" &&
    !page.merchants.some((known) => known.categoryId === categoryId && isSameMerchant(known.name, draft.merchant));
  const chosenFrom = { epoch: page.ledger.epoch, name: nameOfCategory(categoryId) };
  choose({ categoryId, chosenFrom, showsRest: false, ...(isOther && { merchant: "" }) });
}

const canType = () => !$("entry").disabled && !$("entry").closest("[inert], [hidden]");

// A returned amount may be ready to record as it stands. Only a key that
// could extend it needs a decision; Escape leaves even that key unapplied.
function askToResume(key) {
  const held = draft;
  const startedAt = clock();
  const dialog = $("resume");
  const number = groupDigits(held.digits);
  const amount = held.currency === "CNY" ? t.yuan(number) : currencySymbol(held.currency) + number;
  $("resume-title").textContent = t.form.resume(amount);

  function answer(isNew) {
    dialog.close();
    if (draft !== held || !canType()) {
      return;
    }
    if (isNew) {
      shelved.push(held);
      draft = { ...emptyDraft(), startedAt };
    } else {
      draft.needsChoice = false;
    }
    press(key);
  }

  $("append-draft").onclick = () => answer(false);
  $("new-draft").onclick = () => answer(true);
  dialog.showModal();
  dialog.querySelectorAll("button").forEach(hold);
}

function press(key) {
  if (!canType()) {
    return;
  }

  const decimal = hasDecimals(draft.currency);
  followCurrency();
  if (key === "00" && decimal !== hasDecimals(draft.currency)) return;
  // Ignoring a physical comma would turn 1,50 into 150. Stop taking digits
  // until the member erases the separator instead of guessing its meaning.
  if (draft.separator !== "") {
    if (key === "back") {
      change({ separator: "" });
    }
    return;
  }
  if (key === "," || (key === "." && (!hasDecimals(draft.currency) || draft.digits.includes(".")))) {
    clearNews();
    change({ separator: key });
    return;
  }
  if (draft.needsChoice && draft.digits !== "" && key !== "back") {
    askToResume(key);
    return;
  }
  const digits = pressKey(draft.digits, key === "." ? "00" : key, draft.currency);
  // Erasing a wrong amount does not stop the clock: correcting is part of the
  // entry.
  const startedAt = draft.startedAt ?? (digits === "" ? null : clock());

  if (digits !== "") {
    clearNews();
  }

  change({ digits, startedAt, needsChoice: false });
}

for (const key of ["1", "2", "3", "4", "5", "6", "7", "8", "9", "00", "0", "back"]) {
  const button = action(key === "back" ? "⌫" : key, () => press(key));
  button.id = `key-${key}`;
  if (key === "back") {
    button.setAttribute("aria-label", t.form.erase);
  }
  $("keypad").append(button);
}

$("active-event").addEventListener("click", () => {
  if (!shownEventId || draftEvent()?.id !== shownEventId) return renderDraft();
  const stop = isBlank(draft);
  if (stop) setActiveEvent(null);
  change({ event: null, skipsEvent: !stop });
});

function chooseCurrency(currency, pickedDigits) {
  if (currency === draft.currency) return;
  rememberCurrency(currency, draft.currency);
  const digits = convertDigits(pickedDigits ?? draft.digits, currency);
  change({ currency, digits }, { fromPicker: pickedDigits !== undefined });
}

// Arrow keys select every option on the way. Passing through JPY must not
// discard cents, but a new keystroke in the amount starts from what is shown.
let picking = null;
$("currency-code").append(...currencies.map((code) => new Option(code, code)));
$("currency-code").addEventListener("change", (event) => {
  const digits = picking?.draft === draft ? picking.digits : draft.digits;
  chooseCurrency(event.target.value, digits);
  picking = { draft, digits };
});
$("currency-code").addEventListener("blur", () => { picking = null; });
$("currency").addEventListener("click", () => {
  hold($("currency"));
  chooseCurrency(otherCurrency(draft.currency));
});
$("merchant").addEventListener("input", (event) => {
  const merchant = singleLine(event.target.value);
  choose({ merchant, typed: merchant });
});
$("merchant").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing) {
    event.target.blur();
  }
});
// The days cover the merchants while they are on show.
function showDays(isShown) {
  if ($("days").hidden === isShown) {
    hold($(isShown ? "show-days" : "merchants"));
    $("days").hidden = !isShown;
    $("show-days").setAttribute("aria-expanded", String(isShown));
  }
}

function chooseDay(day) {
  showDays(false);
  change({ spentOn: day === ledgerDay() ? null : day });
}

$("days").prepend(
  ...t.days.map((name, i) => action(name, () => chooseDay(daysBefore(ledgerDay(), i)))),
);
$("show-days").addEventListener("click", () => showDays($("days").hidden));
document.addEventListener("pointerdown", (event) => {
  if (!$("figures").contains(event.target)) {
    showDays(false);
  }
});
$("date").addEventListener("change", (event) => chooseDay(event.target.value));
$("date").addEventListener("click", (event) => {
  try {
    event.target.showPicker();
  } catch {
    // Without showPicker the control opens by itself.
  }
});

// Keep arrow keys and letter searches on the currency picker while typing the amount.
document.addEventListener("keydown", (event) => {
  const onCurrency = event.target === $("currency-code");
  const isElsewhere =
    document.querySelector("dialog[open]") !== null ||
    event.target instanceof HTMLInputElement || (event.target instanceof HTMLSelectElement && !onCurrency);

  if (isElsewhere || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) {
    return;
  }

  const key = event.key.normalize("NFKC");
  if (!/^[0-9.,]$/.test(key) && key !== "Backspace") return;
  if (onCurrency) event.preventDefault();
  press(key === "Backspace" ? "back" : key);
});

window.addEventListener("resize", fitForm);
