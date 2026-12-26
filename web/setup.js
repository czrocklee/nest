// Sets up the ledger, once for the household (design §8.1, P1).

import { $, holdPage } from "./dom.js";
import { parseBudget, shiftMonth, todayInTokyo, yen } from "./entry.js";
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

function render() {
  const month = $("setup-month").value;
  const amount = parseBudget($("setup-budget").value);
  $("setup-fields").disabled = isBusy;
  $("setup-note").textContent = month > todayInTokyo().slice(0, 7) ? t.setup.later(longMonth(month)) : "";
  $("setup-submit").disabled = isBusy || amount === null;
  $("setup-submit").textContent = amount === null ? t.setup.noBudget : t.setup.submit(longMonth(month), yen(amount));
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
    const month = todayInTokyo().slice(0, 7);
    const options = Array.from({ length: kLatest - kEarliest + 1 }, (_, i) => {
      const value = shiftMonth(month, kLatest - i);
      return new Option(longMonth(value), value);
    });
    $("setup-month").replaceChildren(...options);
    $("setup-month").value = month;
    $("setup-status").textContent = "";
    render();
  }
}

async function submit() {
  const startMonth = $("setup-month").value;
  const initialBudget = parseBudget($("setup-budget").value);
  if (isBusy || page.isStuck || initialBudget === null) {
    return;
  }
  isBusy = true;
  $("setup-status").textContent = "";
  render();
  const reply = await call(
    "/api/ledger",
    { member: page.me.email },
    { method: "POST", body: JSON.stringify({ startMonth, initialBudget }) },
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
