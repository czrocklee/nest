import { outcomeOf } from "./dialog.js";
import { $, askBefore, element, textLimit } from "./dom.js";
import { ledgerDay, money, monthOf, multiLine, singleLine } from "./entry.js";
import { toast } from "./messages.js";
import { app, call, currentContext, nameOrId, page, read, refreshIfReplaced } from "./page.js";
import { tellUnread } from "./sending.js";
import { guardEdits } from "./sheets.js";
import { longMonth, shortDay, t } from "./text.js";

// The version and epoch belong to the form, never to the latest refresh.
let edit = null;
const current = (form) => !page.isStuck && form.epoch === page.ledger?.epoch;

const versionConflict = ({ status, body }) => status === 409 && body?.error?.code === "version_conflict";

function failure(reply, remove = false, other) {
  if (versionConflict(reply)) return t.memory.conflict(other);
  const outcome = outcomeOf(reply);
  if (outcome === "signin") return t.memory.expired;
  if (outcome === "restored") return t.memory.restored;
  if (outcome === "member") return t.memory.member;
  if (outcome === "unwritten") return t.editor.refusals.unwritten;
  if (outcome !== "rejected") return remove ? t.memory.deleteUnknown : t.memory.unknown;
  const { code } = reply.body.error;
  if (code === "invalid_input") return remove ? t.memory.linked : t.memory.invalid;
  return t.rejections[code];
}

function fields() {
  const note = multiLine($("memory-text").value).trim();
  if (edit.month) return { text: note };
  return {
    title: singleLine($("event-name").value).trim(), note,
    startsOn: $("event-start").value, endsOn: $("event-end").value,
  };
}

const changed = () => JSON.stringify(fields()) !== edit.original;
const needsReview = () => edit && (edit.inDoubt || changed());
const closeEdit = (saved = false) => {
  const checkMember = edit?.checkMember;
  if (!saved && edit?.inDoubt) toast(t.about(t.memory.pending, $("memory-edit-title").textContent), true);
  edit = null;
  $("memory-edit").close();
  if (saved || checkMember) app.refresh({ checkMember });
};
guardEdits("memory-edit", needsReview, closeEdit, () => {
  if (!edit.inDoubt) return null;
  return changed() ? t.memory.closePendingDraft : t.memory.closePending;
});

function showStatus(text, outcome) {
  $("memory-status").textContent = edit.inDoubt && outcome !== "unknown" ? t.join(t.memory.pending, text) : text;
}

export function protectMemoryDraft() {
  if (!$("memory-edit").open || !needsReview()) return false;
  edit.checkMember = true;
  showStatus(t.memory.member);
  return true;
}

const titleLimit = textLimit("event-name", t.memory.name);
const noteLimit = textLimit("memory-text", t.note);
$("memory-shared").textContent = t.memory.shared($("memory-text").dataset.maxPoints);

function validate() {
  const { title, text, note, startsOn, endsOn } = fields();
  const warning = titleLimit(title ?? "") || noteLimit(text ?? note);
  $("memory-save").textContent = warning || t.save;
  const canSave = changed() || edit.inDoubt === "save";
  $("memory-save").disabled = !!warning || !canSave ||
    (!edit.month && (!title || !startsOn || !endsOn || endsOn < startsOn));
  $("event-end").min = startsOn ?? "";
}

function busy(sending) {
  $("memory-edit-close").disabled = $("remove-event").disabled = $("memory-text").disabled = sending;
  $("memory-fields").disabled = sending || !!edit.month;
  if (sending) $("memory-save").disabled = true;
  else validate();
}

function open(item) {
  if (page.isStuck || page.ledger?.status !== "active") return;
  const { id, month, version } = item;
  edit = { ...currentContext(), id, month, version };
  $("memory-edit-title").textContent = month ? t.memory.forMonth(longMonth(month)) : version ? t.memory.edit : t.memory.create;
  $("memory-fields").hidden = !!month;
  $("remove-event").hidden = !!month || !version;
  $("event-name").value = item.title ?? "";
  $("event-start").min = `${page.ledger.startMonth}-01`;
  $("event-start").value = item.startsOn ?? "";
  $("event-end").value = item.endsOn ?? "";
  $("memory-text").value = item.text ?? item.note ?? "";
  $("memory-status").textContent = "";
  edit.original = JSON.stringify(fields());
  busy(false);
  $("memory-edit").showModal();
}

export const editMonth = (month) => open(page.memories.notes.find((note) => note.month === month) ?? { month, version: 0 });
export const editEvent = (event) => open(event ?? {
  id: crypto.randomUUID(), startsOn: ledgerDay(), endsOn: ledgerDay(), version: 0,
});

async function save(remove = false) {
  const form = edit;
  if (!current(form)) {
    showStatus(page.isStuck ? t.storage.stuck : t.memory.restored);
    return;
  }
  const { id, month, version } = form;
  const path = month ? `/api/memories/${month}` : `/api/events/${id}`;
  const values = fields();
  busy(true);
  const reply = remove
    ? await call(`${path}?version=${version}`, form, { method: "DELETE" })
    : await call(path, form, { method: "PUT", body: JSON.stringify({ ...values, version }) });
  // A retry after a lost reply can find the intended change already in the ledger.
  const conflict = versionConflict(reply) && reply.body.epoch === form.epoch;
  const stored = conflict ? reply.body.current : reply.body;
  const same = month ? stored?.month === month : stored?.id === id;
  const matches = same && stored.version === version + 1 &&
    (remove ? !conflict : Object.entries(values).every(([key, value]) => stored[key] === value));
  if (current(form) && (reply.status === 200 || conflict) && matches) {
    if (edit === form) closeEdit(true);
    else app.refresh();
    return;
  }
  let other;
  if (conflict && same) {
    other = month ? stored.text || t.memory.none : [stored.title, stored.startsOn, stored.endsOn, stored.note].join(" ");
    // A newer version rules out late writes. A refusal alone or a same-version 200 does not.
    if (Number.isSafeInteger(stored.version) && stored.version > version) form.inDoubt = null;
  }
  const text = current(form) ? failure(reply, remove, other) : t.memory.restored;
  if (edit !== form) toast(text, true);
  else {
    const outcome = versionConflict(reply) ? "conflict" : outcomeOf(reply);
    if (outcome === "unknown" || outcome === "signin") form.inDoubt = remove ? "delete" : "save";
    showStatus(text, outcome);
    busy(false);
    if (outcome === "member" && protectMemoryDraft()) return;
  }
  app.refresh();
}

$("memory-form").addEventListener("input", validate);
$("memory-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!$("memory-save").disabled) save();
});
$("remove-event").addEventListener("click", () => {
  const form = edit;
  askBefore(t.memory.remove, t.remove, () => { if (form === edit) save(true); });
});

const kMaxLinked = 200; // in one request
let batch = null;
const closeBatch = () => {
  batch = null;
  $("assign").close();
};
guardEdits("assign", () => batch?.selected.size > 0, closeBatch);

export function assignEntries(event) {
  const months = page.memories.months.filter(({ month }) => month >= monthOf(event.startsOn) && month <= monthOf(event.endsOn));
  batch = { ...currentContext(), event, selected: new Map(), read: 0 };
  $("assign-title").textContent = t.memory.attachTo(event.title);
  $("assign-month").replaceChildren(...months.map(({ month }) => new Option(longMonth(month), month)));
  $("assign-fields").disabled = $("assign-close").disabled = false;
  $("assign").showModal();
  chooseMonth();
}

function countSelected() {
  const count = batch.selected.size;
  $("assign-month").disabled = count > 0;
  $("assign-submit").disabled = !count || count > kMaxLinked;
  $("assign-submit").textContent = count ? t.memory.attachCount(count) : t.memory.attach;
  $("assign-status").textContent = count > kMaxLinked ? t.memory.limit(kMaxLinked) : "";
}

async function chooseMonth() {
  const form = batch;
  const { startsOn, endsOn } = form.event;
  const month = $("assign-month").value;
  const list = $("assign-choices");
  list.replaceChildren();
  countSelected();
  if (!month) {
    $("assign-status").textContent = t.memory.noChoices;
    return;
  }
  const ticket = ++form.read;
  const stale = () => batch !== form || ticket !== form.read || !current(form) || !$("assign").open;
  $("assign-status").textContent = t.loading;
  try {
    const { expenses } = await read(`/api/expenses?month=${month}`, form.epoch);
    if (stale()) return;
    for (const { id, version, spentOn, eventId, merchant, categoryId, amount } of expenses) {
      if (eventId || spentOn < startsOn || spentOn > endsOn) continue;
      const label = element("label");
      const box = element("input");
      box.type = "checkbox";
      box.addEventListener("change", () => {
        if (box.checked) form.selected.set(id, { id, version });
        else form.selected.delete(id);
        countSelected();
      });
      label.append(box, element("span", "", `${shortDay(spentOn)} · ${merchant ?? nameOrId(categoryId)}`), element("b", "", money(amount)));
      list.append(label);
    }
    $("assign-status").textContent = list.childElementCount ? "" : t.memory.noChoices;
  } catch (error) {
    if (!stale() && !refreshIfReplaced(error)) tellUnread($("assign-status"), error);
  }
}

$("assign-month").addEventListener("change", chooseMonth);
$("assign-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = batch;
  if (!form || $("assign-submit").disabled) return;
  if (!current(form)) {
    $("assign-status").textContent = page.isStuck ? t.storage.stuck : t.memory.restored;
    return;
  }
  $("assign-submit").disabled = $("assign-fields").disabled = $("assign-close").disabled = true;
  const body = JSON.stringify({ eventId: form.event.id, expenses: [...form.selected.values()] });
  const reply = await call("/api/event-assignments", form, { method: "POST", body });
  if (batch === form) {
    if (reply.status === 200 && reply.body?.count === form.selected.size && current(form)) closeBatch();
    else {
      $("assign-fields").disabled = $("assign-close").disabled = false;
      countSelected();
      $("assign-status").textContent = current(form) ? failure(reply) : t.memory.restored;
    }
  } else if (!reply.body || reply.status !== 200) toast(failure(reply), true);
  app.refresh();
});
