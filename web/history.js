// Who changed what in the ledger, the latest first (design §10.2).

import { describeAudit } from "./audit.js";
import { $, element, makeWhat, redraw } from "./dom.js";
import { ledgerDay } from "./entry.js";
import { app, eventTitle, nameOfAnyDay, nameOfMember, page, read, refreshIfReplaced, SignedOut } from "./page.js";
import { showSignedOut } from "./sending.js";
import { t, timeOf, weekdayOf } from "./text.js";
import { back, showView } from "./views.js";

let known = null; // {entries, hasOlder}: without a gap from the latest on
let includesRecording = false;
let failed = null; // which part could not be read, as readHistory takes it
let latest = 0; // only the answer to the latest question may draw

export const isHistoryShown = () => !$("history").hidden;

function makeRow(entry) {
  const { icon, name, kind, lines } = describeAudit(entry);
  const head = element("div");
  const who = nameOfMember(entry.actor, entry.actorName);
  head.append(makeWhat(icon, name, kind), " ", element("span", "who", `${who} ${timeOf(entry.at)}`));
  const row = element("li", "change");
  row.append(head, ...lines.map((line) => element("p", "", line)));
  return row;
}

function makeRows(entries) {
  let day = null;
  return entries.flatMap((entry) => {
    const date = ledgerDay(new Date(entry.at));
    const isNewDay = date !== day;
    day = date;
    return [...(isNewDay ? [element("li", "day", `${nameOfAnyDay(date)} ${weekdayOf(date)}`)] : []), makeRow(entry)];
  });
}

function show(status) {
  const entries = known?.entries ?? [];
  $("history-status").textContent = status || (known !== null && entries.length === 0 ? t.history.empty : "");
  $("history-older").hidden = failed === null && !known?.hasOlder;
  $("history-older").textContent = failed === null ? t.history.older : t.readAgain;
  const titles = entries.map(({ before, after }) => [eventTitle(before?.eventId), eventTitle(after?.eventId)]);
  redraw("changes", [entries, page.categories, titles, ledgerDay(), page.ledger?.timeZone], () => makeRows(entries));
}

export function resetHistory() {
  ++latest;
  known = null;
  failed = null;
  show(t.history.reading);
}

// The latest page, or with isOlder the one after what is on show.
export async function readHistory({ isOlder = false, isAgain = false } = {}) {
  if (page.ledger?.status !== "active") {
    return; // being read again, and this after it
  }

  const ticket = ++latest;
  failed = null;
  const before = isOlder ? known?.entries.at(-1)?.id : undefined;

  if (known === null || isOlder) {
    show(t.history.reading);
  }

  try {
    const query = new URLSearchParams();
    if (before !== undefined) query.set("before", before);
    query.set("includeRecording", includesRecording);
    const { entries, hasOlder } = await read(`/api/audit?${query}`, page.ledger.epoch);

    if (ticket !== latest) {
      return;
    }

    if (before !== undefined) {
      known = { entries: [...known.entries, ...entries], hasOlder };
    } else {
      // What was read before goes on where this page ends, unless too much has
      // happened in between.
      const last = entries.at(-1)?.id;
      const isJoined = known?.entries.some(({ id }) => id === last);
      const rest = isJoined ? known.entries.filter(({ id }) => id < last) : [];
      known = { entries: [...entries, ...rest], hasOlder: isJoined ? known.hasOlder : hasOlder };
    }

    show("");
  } catch (error) {
    if (ticket !== latest) {
      return;
    }

    if (refreshIfReplaced(error, isAgain)) return;
    failed = { isOlder };
    show(t.history.failed);

    if (error instanceof SignedOut) {
      showSignedOut();
    }
  }
}

function start() {
  known = null;
  $("history-recording").setAttribute("aria-pressed", String(includesRecording));
  readHistory();
}

$("show-history").addEventListener("click", () => {
  includesRecording = false;
  showView("history", 0);
  start();
});
$("history-recording").addEventListener("click", () => {
  includesRecording = !includesRecording;
  start();
});
$("history-older").addEventListener("click", () => {
  if (page.ledger === null) app.refresh();
  else readHistory(failed ?? { isOlder: true });
});
$("close-history").addEventListener("click", back);
