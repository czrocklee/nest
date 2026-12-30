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
    return true;
  } catch {
    return false;
  }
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

// A date without a time is read as UTC.
const dateFormat = (options) => new Intl.DateTimeFormat(t.tag, { timeZone: "UTC", ...options });
const formatter = (options) => {
  const format = dateFormat(options);
  return (date) => format.format(new Date(date));
};

// Of a date, as "Thu", "Dec 5" and "Dec 5, 2026".
export const weekdayOf = formatter({ weekday: "short" });
export const shortDay = formatter({ month: "short", day: "numeric" });
const fullDay = dateFormat({ year: "numeric", month: "short", day: "numeric" });
export const longDay = (date) => fullDay.format(new Date(date));
export const dateRange = (from, to) => fullDay.formatRange(new Date(from), new Date(to));

// The household's day and clock follow the server, not the device or the currency.
const calendarFor = (timeZone) =>
  new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
let zone, calendar, clock;
export function setTimeZone(timeZone = "Asia/Tokyo") {
  if (timeZone === zone) return;
  calendar = calendarFor(timeZone);
  clock = new Intl.DateTimeFormat(t.tag, { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  zone = timeZone;
}
setTimeZone();
export const timeOf = (at) => clock.format(new Date(at));
export function ledgerDay(now = new Date(), timeZone = zone) {
  const dates = timeZone === zone ? calendar : calendarFor(timeZone);
  const parts = Object.fromEntries(dates.formatToParts(now).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// Of a month, as "Dec" and "Dec 2026".
const formatMonth = formatter({ month: "short" });
const formatLongMonth = formatter({ month: "short", year: "numeric" });
export const shortMonth = (month) => formatMonth(`${month}-01`);
export const longMonth = (month) => formatLongMonth(`${month}-01`);
