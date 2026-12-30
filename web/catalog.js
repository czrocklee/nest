import { createDialog, versionOutcome } from "./dialog.js";
import { $, action, isLonger, kConflictMs, listItem } from "./dom.js";
import { lineOf } from "./entry.js";
import { icon } from "./icons.js";
import { t } from "./text.js";

const kMaxNameLength = 32;
const kMaxIconLength = 16;
const nameTooLong = (name) => isLonger(name, kMaxNameLength);

const isCatalog = (body) =>
  Array.isArray(body?.categories) &&
  body.categories.every(
    ({ id, requestId, name, icon, version }) =>
      Number.isInteger(id) &&
      (requestId === null || typeof requestId === "string") &&
      typeof name === "string" &&
      typeof icon === "string" &&
      Number.isInteger(version),
  );

// One symbol as a person sees it, however many characters it takes.
export function isIcon(text) {
  if (isLonger(text, kMaxIconLength)) return false;
  return [...new Intl.Segmenter("zh", { granularity: "grapheme" }).segment(text)].length === 1;
}

const labelOf = ({ icon, name }) => `${icon} ${name}`;
const isSame = (category, { name, icon }) => category?.name === name && category.icon === icon;

const addedBy = (categories, requestId) => categories.find((category) => category.requestId === requestId);
const findFor = (categories, { before, requestId }) =>
  before === null ? addedBy(categories, requestId) : categories.find((category) => category.id === before.id);

function matchEdit(categories, edit) {
  const found = findFor(categories, edit);
  if (!found) return null;
  return versionOutcome(edit.before === null ? null : edit.before.version, found.version, isSame(found, edit));
}

export const isStored = (categories, edit) => matchEdit(categories, edit) === "done";

export function createCatalog(host) {
  const dialog = createDialog("catalog", host, { describe, submit, tellAdded, itemOf: addedBy });
  const observe = (categories, read) => dialog.observeAdditions(categories, () => categories, read);

  const typed = () => ({ name: lineOf($("catalog-name").value), icon: lineOf($("catalog-icon").value) });

  const isValid = ({ name, icon }) => name !== "" && !nameTooLong(name) && isIcon(icon);

  function describe() {
    const { target } = dialog.session;
    $("catalog-target").textContent = target === null ? t.catalog.adding : t.catalog.changing(labelOf(target));
    $("catalog-new").hidden = target === null;
    return dialog.describeEdit(typed(), isValid, isSame);
  }

  // Without a target it is about a new one.
  async function choose(target) {
    const next = target === null ? await dialog.nextAddition() : { content: target };
    if (next === undefined) {
      return false;
    }

    const { requestId = null, content = null, addedId } = next ?? {};
    Object.assign(dialog.session, { target, requestId, addedId });
    $("catalog-name").value = content?.name ?? "";
    $("catalog-icon").value = content?.icon ?? "";
    if (next === null) {
      dialog.end(t.catalog.unreadable, "storage");
      return false;
    }
    dialog.session.status = target === null && content !== null ? t.catalog.lastUnknown : addedId ? t.catalog.added : "";
    dialog.markClean();
    dialog.session.isLoaded = $("catalog-list").children.length > 0;
    dialog.render();
    return true;
  }

  function makeRow(category) {
    const button = action("", () => {
      choose(category);
      $("catalog-submit").scrollIntoView({ block: "nearest" }); // below a long list
    });
    button.append(icon(category.icon), ` ${category.name}`);
    return listItem(button);
  }

  function show(categories) {
    dialog.session.isLoaded = true;
    $("catalog-list").replaceChildren(...categories.map(makeRow));
  }

  async function load() {
    const body = dialog.readList(await dialog.ask("/api/categories"), isCatalog, t.catalog.unread);
    if (!body) {
      return;
    }

    const { session } = dialog;
    const { epoch } = session.context;
    if (body.epoch !== epoch || host.page.ledger?.epoch !== epoch) {
      dialog.end(t.catalog.checkRestored, "restored");
      return;
    }

    const { categories } = body;
    observe(categories, { epoch, attempts: [] });
    show(categories);
    const stored = addedBy(categories, session.requestId);
    if (stored) {
      offerEdit(stored, t.catalog.listed(labelOf(stored)));
      host.onStale();
    } else if (session.addedId) {
      const confirmed = addedBy(categories, session.addedId);
      if (confirmed) session.status = t.catalog.listed(labelOf(confirmed));
    }
    dialog.render();
  }

  // Keep what was typed. Replacing the stored content takes a separate tap.
  function offerEdit(target, news) {
    const status = isSame(target, typed()) ? t.dialog.asTyped(news) : t.dialog.saveAgain(news);
    Object.assign(dialog.session, { target, requestId: null, status });
    dialog.rest(kConflictMs);
  }

  function tellAdded(content, now) {
    const label = labelOf(content);
    if (now === null) {
      return [t.join(t.about(t.dialog.refusals.restored, label), t.catalog.check), true];
    }
    return isSame(now, content)
      ? [t.about(t.catalog.added, label), false]
      : [t.join(t.about(t.catalog.other, label), t.dialog.now(labelOf(now))), true];
  }

  async function submit() {
    const { session } = dialog;
    const { target: before, requestId } = session;
    const isNew = before === null;
    const content = typed();
    const edit = { before, requestId, ...content };
    const answer = await dialog.sendEdit("/api/categories", content, {
      label: labelOf(edit),
      read({ status, body }) {
        if (!isCatalog(body)) {
          return null;
        }

        const { categories: state, error } = body;

        // The name may be taken by this very addition, stored by an earlier send.
        if (status === 409 && error?.code === "category_name_taken") {
          return { outcome: isStored(state, edit) ? "done" : "taken", state };
        }

        const isConflict = status === 409 && error?.code === (isNew ? "request_id_conflict" : "version_conflict");
        return isConflict || status === (isNew ? 201 : 200) ? { state } : null;
      },
      match: (categories) => matchEdit(categories, edit),
    });
    const { outcome, state: categories, isShown, tried } = answer;
    const category = categories && findFor(categories, edit);

    // An earlier send is stored, but the member last asked for something else.
    if (outcome === "done" && isNew && !isSame(category, tried)) {
      dialog.report(answer);

      if (isShown) {
        show(categories);
        await choose(null);
      }
      return;
    }

    const reason = outcome === "taken"
      ? t.catalog.taken(edit.name)
      : outcome === "changed" ? t.catalog[isNew ? "alreadyAdded" : "changed"](labelOf(category)) : t.catalog.reopen;
    if (!isShown) {
      dialog.report(answer, {
        done: t.catalog.saved,
        possible: isNew ? t.catalog.maybeAdded : t.catalog.maybeChanged,
        refused: isNew ? t.catalog.notAdded : t.catalog.notChanged,
        check: t.catalog.check,
        reason,
      });
      return;
    }

    if (!["done", "changed", "taken"].includes(outcome)) {
      dialog.fail(answer, t.catalog.again);
      return;
    }

    show(categories);

    if (outcome === "done") {
      if (!(await choose(isNew ? null : category))) {
        host.onStale();
        return;
      }
      session.status = t.catalog[isNew ? "addedLabel" : "savedLabel"](answer.label);
    } else if (outcome === "changed") {
      offerEdit(category, reason);
    } else {
      session.status = reason;
    }
    dialog.render();
    host.onStale();
  }

  $("catalog-fields").addEventListener("input", () => {
    const { name, icon } = typed();
    dialog.session.status = nameTooLong(name)
      ? t.catalog.nameTooLong(kMaxNameLength)
      : icon === "" || isIcon(icon) ? "" : t.catalog.oneSymbol;
    dialog.render();
  });
  $("catalog-new").addEventListener("click", () => choose(null));

  return {
    render: dialog.render,
    async open() {
      dialog.open({ target: null, requestId: null });
      $("catalog-list").replaceChildren();
      if (await choose(null)) {
        return load();
      }
    },
    pending: dialog.pending,
    observe,
  };
}
