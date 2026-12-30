// The currency of the next entry and the rates used for estimates.

import { baseCurrency, currencies, ledgerDay } from "./entry.js";
import { page, read } from "./page.js";

// Returning to the base currency keeps the shortcut back, not the default.
// Both expire overnight so a journey cannot change later entries at home.
const choiceKey = () => `nest-currency:${page.me.email}:${page.ledger.epoch}:${baseCurrency}`;
let choice = {};

function readChoice(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (currencies.includes(saved?.foreign) && saved.foreign !== baseCurrency) {
      return { key, day: saved.day, foreign: saved.foreign, selected: saved.selected === true };
    }
  } catch {
    if (choice.key === key) return choice;
  }
  return { key };
}

export function refreshCurrency(key) {
  if (!choice.key || (key !== null && key !== choice.key)) return false;
  choice = readChoice(choice.key);
  return true;
}

function todaysChoice() {
  if (!page.me || !page.ledger?.epoch) return {};
  const key = choiceKey();
  if (choice.key !== key) choice = readChoice(key);
  return choice.day === ledgerDay() ? choice : {};
}

export function nextCurrency() {
  const { selected, foreign } = todaysChoice();
  return selected ? foreign : baseCurrency;
}

export function otherCurrency(currency) {
  if (currency !== baseCurrency) return baseCurrency;
  return todaysChoice().foreign ?? { JPY: "CNY", CNY: "JPY", USD: "EUR", GBP: "EUR", EUR: "USD" }[baseCurrency];
}

export function rememberCurrency(currency, previous) {
  const selected = currency !== baseCurrency;
  const saved = { day: ledgerDay(), foreign: selected ? currency : previous, selected };
  const key = choiceKey();
  choice = { key, ...saved };
  try {
    localStorage.setItem(key, JSON.stringify(saved));
  } catch {}
}

// Only a quote of the day itself is final. An older one may be a fallback
// during an outage: ask again on return, or after the server's retry interval.
const rates = new Map();
const kRetryMs = 60_000;

function recheckEstimates() {
  for (const quote of rates.values()) {
    quote.retryAt = 0;
  }
}

document.addEventListener("visibilitychange", () => document.hidden || recheckEstimates());
window.addEventListener("online", recheckEstimates);

// A null callback reads the cache without starting or retrying a request.
export function rateFor(day, currency, onLearnt) {
  const target = baseCurrency;
  const key = `${target}:${currency}:${day}`;
  const held = rates.get(key);
  if (onLearnt === null) return held?.rateMicro ?? null;
  if (held && (held.rateDate === day || Date.now() < held.retryAt)) {
    return held.rateMicro;
  }

  // An earlier estimate still helps while offline or waiting for a new one.
  const pending = { rateMicro: held?.rateMicro ?? null, retryAt: Infinity };
  rates.set(key, pending);
  read(`/api/exchange-rate?date=${day}&currency=${currency}`).then(
    (quote) => {
      if (rates.get(key) !== pending) return;
      if (quote.baseCurrency !== target) {
        rates.delete(key);
        return;
      }
      rates.set(key, { ...quote, retryAt: Date.now() + kRetryMs });
      onLearnt();
    },
    () => {
      pending.retryAt = Date.now() + kRetryMs;
    },
  );
  return pending.rateMicro;
}
