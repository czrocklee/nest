// How long the entries of this tab took, for the test on phones (design §14, M4).

import { $, askBefore, element } from "./dom.js";
import { summarizeSamples } from "./entry.js";
import { clock, draft, drafts, dropDrafts, isBlank } from "./form.js";
import { labelOf, page } from "./page.js";
import { t } from "./text.js";

// Every entry recorded in this tab, kept across reloads: {requestId, label,
// startedAt, seconds}, with null seconds once it was given up.
let samples = [];

const samplesKey = () => `nest-samples:${page.me.email}`;

export function loadSamples() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(samplesKey()));
    samples = (Array.isArray(saved) ? saved : []).filter(
      (sample) =>
        typeof sample?.requestId === "string" &&
        typeof sample.label === "string" &&
        Number.isFinite(sample.startedAt) &&
        (sample.seconds === null || Number.isFinite(sample.seconds)),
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
  Object.assign(draft.sample, { requestId: entry.requestId, label: labelOf(entry), startedAt, seconds });
  saveSamples();
}

export function failSample(entry) {
  const sample = sampleOf(entry);

  if (sample !== undefined) {
    sample.seconds = null;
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
    ...settled.map(({ label, seconds }) =>
      element("li", "", `${seconds === null ? t.timings.failed : t.seconds(seconds.toFixed(2))} · ${label}`),
    ),
  );
}

function clearSamples() {
  if (page.isBusy || page.isStuck) {
    return;
  }

  dropDrafts();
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
