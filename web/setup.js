// Sets up the ledger, once for the household (design §8.1, P1).

import { $, holdPage } from "./dom.js";
import { currencies, money, parseBudget, shiftMonth, ledgerDay } from "./entry.js";
import { lastView, showView } from "./views.js";
import { toast } from "./messages.js";
import { app, call, isWaitingToStart, page } from "./page.js";
import { showSignedOut } from "./sending.js";
import { longMonth, t } from "./text.js";

// A ledger can take in months that were written down elsewhere, or begin with one
// to come. A choice of months rules out a mistyped year, which could not be undone.
const kEarliest = -12;
const kLatest = 3;

let isBusy = false;
let statusBefore = "active"; // that of the ledger, for which the page is laid out

function typed() {
  const startMonth = $("setup-month").value;
  const baseCurrency = $("setup-currency").value;
  const initialBudget = baseCurrency ? parseBudget($("setup-budget").value, baseCurrency) : null;
  return { startMonth, initialBudget, baseCurrency };
}

function render() {
  const { startMonth: month, initialBudget: amount, baseCurrency } = typed();
  $("setup-fields").disabled = isBusy;
  $("setup-note").textContent = month > ledgerDay().slice(0, 7) ? t.setup.later(longMonth(month)) : "";
  $("setup-submit").disabled = isBusy || amount === null;
  $("setup-submit").textContent = !baseCurrency ? t.setup.pickCurrency
    : amount === null ? t.setup.noBudget : t.setup.submit(longMonth(month), money(amount, baseCurrency));
}

// Leaves only the setup while there is no ledger, and only the overview, for the
// budget, until its first month.
export function renderSetup() {
  if (page.ledger.status === statusBefore) {
    return;
  }

  statusBefore = page.ledger.status;
  holdPage(); // another button is where the one just tapped was
  showView(lastView());
  $("show-overview").disabled = isWaitingToStart();

  if (statusBefore === "uninitialized") {
    const month = ledgerDay().slice(0, 7);
    const options = Array.from({ length: kLatest - kEarliest + 1 }, (_, i) => {
      const value = shiftMonth(month, kLatest - i);
      return new Option(longMonth(value), value);
    });
    $("setup-month").replaceChildren(...options);
    $("setup-month").value = month;
    const names = new Intl.DisplayNames(t.tag, { type: "currency" });
    $("setup-currency").replaceChildren(
      new Option(t.setup.pickCurrency, ""),
      ...currencies.map((code) => new Option(`${code} · ${names.of(code)}`, code)),
    );
    $("setup-status").textContent = "";
    render();
  }
}

async function submit() {
  const setup = typed();
  if (isBusy || page.isStuck || setup.initialBudget === null) {
    return;
  }
  isBusy = true;
  $("setup-status").textContent = "";
  render();
  const reply = await call(
    "/api/ledger",
    { member: page.me.email },
    { method: "POST", body: JSON.stringify(setup) },
  );
  const code = reply.body?.error?.code;
  isBusy = false;

  if (reply.status === 201) {
    await app.refresh();
  } else if (code === "ledger_initialized") {
    // By the other member, or by a tap before whose answer was lost.
    const item = toast(t.setup.already, false, [], () => item.remove());
    await app.refresh();
  } else if (reply.status === 401) {
    showSignedOut();
  } else if (code === "member_mismatch") {
    await app.refresh(); // which loads the page of that member
  } else {
    $("setup-status").textContent = reply.status === 0 || reply.status >= 500 ? t.setup.unknown : t.dialog.rejected;
  }

  render();
}

$("setup").addEventListener("input", render);
$("setup").addEventListener("submit", (event) => {
  event.preventDefault();
  submit();
});
