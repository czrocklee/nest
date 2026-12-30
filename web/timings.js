// How long the entries of this tab took, for the test on phones (design §14, M4).

import { $, askBefore, element } from "./dom.js";
import { currencies, entered, requestOf, summarizeSamples } from "./entry.js";
import { clock, draft, drafts, dropDrafts, isBlank } from "./form.js";
import { app, eventTitle, nameOfDay, page } from "./page.js";
import { t } from "./text.js";

// Keep the date and money separate: the tab can outlive a day or a language change.
let samples = [];

const samplesKey = () => `nest-samples:${page.me.email}`;

export function loadSamples() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(samplesKey()));
    samples = (Array.isArray(saved) ? saved : []).filter(
      (sample) =>
        typeof sample?.requestId === "string" &&
        typeof sample.label === "string" &&
        (sample.spentOn === undefined || (typeof sample.spentOn === "string" && Number.isFinite(Date.parse(sample.spentOn)) &&
          currencies.includes(sample.currency) && Number.isSafeInteger(sample.amount))) &&
        Number.isFinite(sample.startedAt) &&
        (sample.seconds === null || Number.isFinite(sample.seconds)) &&
        (sample.kept === undefined || Number.isFinite(sample.kept)),
    );
  } catch {
    samples = [];
  }
}

function saveSamples() {
  try {
    sessionStorage.setItem(samplesKey(), JSON.stringify(samples));
  } catch {
    // Without storage the samples last as long as the page.
  }
}

export const sampleOf = (entry) => samples.find(({ requestId }) => requestId === entry.requestId);

// An entry has its time once the device has it. One that came back to be
// corrected keeps its own clock.
export function stopClock(entry) {
  if (draft.sample === null) {
    draft.sample = {};
    samples.push(draft.sample);
  }

  const { startedAt } = draft;
  const seconds = (clock() - startedAt) / 1000;
  const { spentOn, amount, currency, merchant, eventId } = requestOf(entry);
  const label = [entry.categoryName, merchant, eventTitle(eventId)].filter(Boolean).join(" ");
  Object.assign(draft.sample, { requestId: entry.requestId, label, spentOn, amount, currency, startedAt, seconds });
  saveSamples();
}

// The ledger can still turn out to have it, so remember how long it took.
export function failSample(entry) {
  const sample = sampleOf(entry);

  if (sample !== undefined && sample.seconds !== null) {
    sample.kept = sample.seconds;
    sample.seconds = null;
    saveSamples();
  }
}

export function passSample(entry) {
  const sample = sampleOf(entry);

  if (sample?.kept !== undefined && sample.seconds === null) {
    sample.seconds = sample.kept;
    saveSamples();
  }
}

// One being corrected is neither a success nor a failure yet.
const openSamples = () => new Set(drafts().map(({ sample }) => sample));

export function renderSamples() {
  const open = openSamples();
  const settled = samples.filter((sample) => !open.has(sample));
  $("timings").hidden = settled.length === 0;

  if (settled.length === 0) {
    return;
  }

  const { count, failures, median, passes } = summarizeSamples(settled);
  const middle = median === Infinity ? null : t.seconds(median.toFixed(2));
  $("timings-summary").textContent = t.timings.summary(count, failures, middle, passes);
  $("timings-list").replaceChildren(
    ...settled.map((sample) => {
      const { spentOn, label, seconds } = sample;
      const text = spentOn ? `${nameOfDay(spentOn)} ${label} ${entered(sample)}` : label;
      return element("li", "", `${seconds === null ? t.timings.failed : t.seconds(seconds.toFixed(2))} · ${text}`);
    }),
  );
}

function clearSamples() {
  if (page.isBusy || page.isStuck) {
    return;
  }

  dropDrafts();
  app.renderWaiting();
  const open = openSamples();
  samples = samples.filter((sample) => open.has(sample));
  saveSamples();
  renderSamples();
}

$("timings-clear").addEventListener("click", () => {
  if (drafts().some((held) => held.sample === null && !isBlank(held))) {
    askBefore(t.timings.confirm, t.timings.clear, clearSamples);
  } else {
    clearSamples();
  }
});
