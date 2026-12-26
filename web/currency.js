// Entries in yuan: whether the next one starts so, and what it will come to.

import { todayInTokyo } from "./entry.js";
import { read } from "./page.js";

// Once the member has changed to yuan, entries start in yuan, but only on the
// same day: forgotten after a journey, it would record yen as twenty times as
// much.
const kYuanKey = "nest-yuan";
let yuanDay = readYuanDay();

function readYuanDay() {
  try {
    return localStorage.getItem(kYuanKey);
  } catch {
    return null;
  }
}

export function isYuanDay() {
  return yuanDay === todayInTokyo();
}

export function rememberCurrency(isYuan) {
  yuanDay = isYuan ? todayInTokyo() : null;

  try {
    localStorage.setItem(kYuanKey, yuanDay ?? "");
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

export function rateFor(day, onLearnt) {
  const held = rates.get(day);
  if (held && (held.rateDate === day || Date.now() < held.retryAt)) {
    return held.rateMicro;
  }

  // An earlier estimate still helps while offline or waiting for a new one.
  const pending = { rateMicro: held?.rateMicro ?? null, retryAt: Infinity };
  rates.set(day, pending);
  read(`/api/exchange-rate?date=${day}`).then(
    (quote) => {
      if (rates.get(day) === pending) {
        rates.set(day, { ...quote, retryAt: Date.now() + kRetryMs });
        onLearnt();
      }
    },
    () => {
      pending.retryAt = Date.now() + kRetryMs;
    },
  );
  return pending.rateMicro;
}
