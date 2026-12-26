// The words of the page, in one language for as long as it is loaded, so that no
// text changes under a finger. Each language has a file with the same entries.

import en from "./en.js";
import zh from "./zh.js";

export const kLanguages = { zh, en };
const kLanguageKey = "nest-language";

// The first of these tags, as "en-US", whose language the page has.
export const pickLanguage = (tags) =>
  tags.map((tag) => tag?.split("-")[0].toLowerCase()).find((code) => Object.hasOwn(kLanguages, code)) ?? "zh";

function readLanguage() {
  try {
    return localStorage.getItem(kLanguageKey);
  } catch {
    return null;
  }
}

// The one chosen on this device, otherwise that of the device.
const language = pickLanguage([readLanguage(), ...navigator.languages]);
export const t = kLanguages[language];
export const otherLanguages = Object.entries(kLanguages).filter(([code]) => code !== language);

// Counts from the next load on.
export function chooseLanguage(code) {
  try {
    localStorage.setItem(kLanguageKey, code);
  } catch {}
}

const find = (path) => path.split(".").reduce((entry, name) => entry[name], t);

// Puts the words into the document, which names them by their path.
export function fillIn() {
  document.documentElement.lang = t.tag;

  for (const element of document.querySelectorAll("[data-text]")) {
    element.textContent = find(element.dataset.text);
  }

  for (const element of document.querySelectorAll("[data-placeholder]")) {
    element.placeholder = find(element.dataset.placeholder);
  }

  for (const element of document.querySelectorAll("[data-label]")) {
    element.setAttribute("aria-label", find(element.dataset.label));
  }
}

const formatter = (options) => {
  const format = new Intl.DateTimeFormat(t.tag, { timeZone: "UTC", ...options });
  return (date) => format.format(new Date(`${date}T00:00:00Z`));
};

// Of a date, as "Thu", "Dec 5" and "Dec 5, 2026".
export const weekdayOf = formatter({ weekday: "short" });
export const shortDay = formatter({ month: "short", day: "numeric" });
export const longDay = formatter({ year: "numeric", month: "short", day: "numeric" });

const range = new Intl.DateTimeFormat(t.tag, { timeZone: "UTC", year: "numeric", month: "short", day: "numeric" });
export const dateRange = (from, to) => range.formatRange(new Date(from), new Date(to));

// Of an instant, as "14:05" where the household lives.
const formatTime = new Intl.DateTimeFormat(t.tag, {
  timeZone: "Asia/Tokyo",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
export const timeOf = (at) => formatTime.format(new Date(at));

// Of a month, as "Dec" and "Dec 2026".
const formatMonth = formatter({ month: "short" });
const formatLongMonth = formatter({ month: "short", year: "numeric" });
export const shortMonth = (month) => formatMonth(`${month}-01`);
export const longMonth = (month) => formatLongMonth(`${month}-01`);
