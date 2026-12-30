// Additions are identified across tabs and reloads. Other changes name a
// version, so only this page needs to remember an unanswered send.

import { $, kSwapMs } from "./dom.js";
import { classifyReply } from "./entry.js";
import { Additions } from "./pending.js";
import { guardEdits } from "./sheets.js";
import { t } from "./text.js";

export const outcomeOf = (reply) => classifyReply(reply, "");

const versionOf = ({ id, version }) => `${id} ${version}`;
const keyOf = ({ member, epoch }, key) => `${member} ${epoch} ${key}`;
const additionKey = (context, requestId) => keyOf(context, `new ${requestId}`);
const isSettled = (outcome) => outcome === "done" || outcome === "changed";

// A new item may have changed and changed back. For a versioned write,
// only its immediate successor tells us whether this change was stored.
export function versionOutcome(before, now, matches) {
  if (before !== null && now !== before + 1) return "overtaken";
  return matches ? "done" : "changed";
}

// A conflict can prove a different state. A success that doesn't show what
// was requested proves nothing, even if the reply otherwise looks complete.
function proofOf(reply, read, match) {
  const { state = null, outcome = state && match(state) } = read(reply) ?? {};
  if (!outcome || (reply.status < 300 && outcome !== "done")) {
    return { state: null, outcome: outcomeOf(reply) };
  }
  return { state, outcome };
}

// An answer belongs to the opening that asked, never to a newer dialog. Its
// effect on the ledger outlives that opening and can be told outside instead.
export function createDialog(
  id,
  { page, call, onResult, onStale, signIn, store },
  { describe, submit, tellAdded, itemOf = (state) => state },
) {
  const sheet = $(id);
  const fieldset = $(`${id}-fields`);
  const closeButton = $(`${id}-close`);
  const submitButton = $(`${id}-submit`);
  let session = null;
  const shown = (mine) => session === mine && sheet.open;
  const additions = new Additions(id, store);
  const changes = new Map(); // unanswered sends per version
  const known = new Map(); // what replaced each version, and the success reported for it
  const added = new Map(); // latest {state, isTold} under each new request ID
  const unsure = new Map(); // messages that a later answer may settle, by topic

  function render() {
    if (session === null) {
      return;
    }

    const { isLoaded, isBusy, isOver, isSignedOut, isSettling, status } = session;
    const { isReady, label, isPending } = describe();
    const locked = isBusy || isOver || !isLoaded;
    const stuck = page.isStuck;
    fieldset.disabled = locked;
    closeButton.disabled = isBusy && isLoaded;
    $(`${id}-status`).textContent =
      stuck && !isBusy ? t.dialog.stuck : status || (isPending && !isBusy ? t.dialog.pending : "");
    submitButton.disabled = !isSignedOut && (locked || isSettling || !isReady || stuck);
    submitButton.textContent = isSignedOut ? t.dialog.signIn : label;
  }

  function close() {
    const left = session;
    session = null;
    sheet.close();
    if (!left) return;
    for (const [topic, { key, label }] of left.warnings) {
      if (changes.has(key)) {
        unsure.set(topic, { key });
        onResult(topic, t.dialog.pendingOf(label), true);
      }
    }
    if (left.isStale && !left.isBusy) onStale();
  }

  function open(fields, context = { member: page.me.email, epoch: page.ledger.epoch }) {
    session = {
      context: { baseCurrency: page.ledger.baseCurrency, ...context },
      status: "",
      isLoaded: false,
      isBusy: false,
      isOver: false,
      isSignedOut: false,
      get isSettling() { return this.timer !== undefined; },
      isStale: false,
      warnings: new Map(),
      saved: [],
      ...fields,
    };
    closeButton.disabled = false;
    sheet.showModal();
  }

  // Compare the actual fields, not the parsed request: invalid or incomplete
  // input still belongs to the member, and reverting an edit is not a change.
  const valueOf = (field) => field.type === "radio" ? field.checked : field.value;
  function markClean() {
    session.saved = Array.from(fieldset.querySelectorAll("input, select"), (field) => [field, valueOf(field)]);
  }

  function begin(status = "") {
    session.status = status;
    session.isBusy = true;
    render();
  }

  async function ask(path, options = {}) {
    const mine = session;
    begin(mine.status);
    const reply = await call(path, mine.context, options);
    mine.isBusy = false;
    return { reply, isShown: shown(mine) };
  }

  function readList({ reply, isShown }, isValid, unread) {
    if (!isShown) {
      return null;
    }
    if (reply.status === 200 && isValid(reply.body)) {
      return reply.body;
    }
    const outcome = outcomeOf(reply);
    end(t.dialog.refusals[outcome] ?? unread, outcome);
    return null;
  }

  const isPending = (version) => changes.has(keyOf(session.context, version));

  // Saving the original fields can still stop an unanswered edit of this version.
  function describeEdit(content, isValid, isSame) {
    const { target } = session;
    const pending = target !== null && isPending(versionOf(target));
    return {
      isPending: pending,
      isReady: (target === null || pending || !isSame(target, content)) && isValid(content),
      label: target === null ? t.add : t.save,
    };
  }

  function sendEdit(path, content, proof) {
    const { target } = session;
    if (target === null) {
      return add(path, content, proof);
    }
    const row = `${path}/${target.id}`;
    return send({
      ...proof,
      key: versionOf(target),
      content,
      path: content === null ? `${row}?version=${target.version}` : row,
      options: content === null
        ? { method: "DELETE" }
        : { method: "PUT", body: JSON.stringify({ version: target.version, ...content }) },
    });
  }

  // Read once: a failed read cannot be mistaken for an empty slot. Claiming
  // checks it again in the same transaction that stores the request ID.
  async function nextAddition() {
    const mine = session;
    const { member, epoch } = mine.context;
    mine.isLoaded = false;
    render();
    let saved;
    try {
      saved = await additions.read(member);
    } catch {
      return shown(mine) ? null : undefined;
    }
    if (!shown(mine)) {
      return undefined;
    }

    if (!page.ledger || page.ledger.epoch !== epoch) {
      end(t.dialog.refusals.restored, "restored");
      return undefined;
    }

    const settled = [...unsure.values()].filter(({ attempt }) => attempt && saved.settled.has(attempt.key));
    unsure.clear();
    if (settled.some(({ attempt }) => attempt.epoch !== epoch || saved.settled.get(attempt.key).review)) {
      end(t.dialog.checkLast, "restored");
      return undefined;
    }

    const first = saved.attempts.find((attempt) => attempt.epoch === epoch);
    if (first) {
      const attempt = saved.attempts.findLast(({ key }) => key === first.key);
      unsure.set(first.key, { attempt });
      return attempt;
    }
    return { requestId: crypto.randomUUID(), content: null, addedId: settled.at(-1)?.attempt.requestId };
  }

  // A version can be replaced only once. Its successor decides every edit
  // sent against it, even ones whose dialogs are gone.
  function settle(key, state, topic, outcome) {
    const result = known.get(key) ?? { state };
    known.set(key, result);
    changes.delete(key);
    for (const [other, message] of unsure) {
      if (message.key !== key) {
        continue;
      }
      unsure.delete(other);
      if (other === topic || !message.match) {
        onResult(other, "", false);
      } else if (message.match(result.state) === "done") {
        result.reported = other;
        onResult(other, message.success, false);
      } else {
        onResult(other, message.refusal, true);
      }
    }
    if (outcome !== "done") return false;
    const wasReported = result.reported === topic;
    result.reported = topic;
    return wasReported;
  }

  function replaced(epoch, outcome, state) {
    const now = page.ledger?.epoch;
    return outcome === "restored" || (now !== epoch && (now !== undefined || state !== null));
  }

  async function send({ key: version, content, path, options, read, match, label }) {
    const mine = session;
    const key = keyOf(mine.context, version);
    const topic = `${key} ${JSON.stringify(content)}`;
    const answer = (outcome) => ({ key, topic, match, label, outcome, isShown: shown(mine) });
    if (page.isStuck) return answer("stuck");

    begin();
    changes.set(key, (changes.get(key) ?? 0) + 1);
    const reply = await call(path, mine.context, options);
    let { state, outcome } = proofOf(reply, read, match);
    mine.isBusy = false;

    // A refusal rules out only its own attempt.
    if (outcome !== "unknown") {
      const count = changes.get(key);
      if (count > 1) changes.set(key, count - 1);
      else changes.delete(key);
    }
    const previous = known.get(key)?.state;
    const possible = changes.has(key) || outcome === "unknown";
    if (replaced(mine.context.epoch, outcome, state)) {
      changes.delete(key);
      return { ...answer("restored"), isInDoubt: possible || previous !== undefined || outcome === "done" };
    }

    // A newer list can be useful to show, but only the immediate successor
    // proves which change was stored. An overtaken send can still be in doubt.
    if (previous !== undefined && outcome !== "done") {
      outcome = match(previous);
      state ??= previous;
    }
    const settled = isSettled(outcome);
    const isTold = settled ? settle(key, state, topic, outcome) : false;
    const isInDoubt = !settled && possible;
    if (!shown(mine)) {
      render(); // an outstanding version may no longer need a warning
    } else if (outcome === "unknown") {
      mine.warnings.set(topic, { key, label });
    }
    return { ...answer(outcome === "overtaken" ? "changed" : outcome), state, isInDoubt, isTold };
  }

  // Unlike an edit, an addition can be changed or deleted after it was
  // confirmed. A refusal or an older answer must never undo that news.
  function isNewer(state, previous, requestId) {
    const next = state && itemOf(state, requestId);
    return next && next.version > itemOf(previous, requestId).version;
  }

  function rememberAddition(key, state, clear = false) {
    added.set(key, { state, isTold: true });
    if (unsure.delete(key) || clear) onResult(key, "", false);
  }

  async function add(path, content, { read, match, label }) {
    const mine = session;
    const { context, requestId } = mine;
    const { member, epoch, baseCurrency } = context;
    const key = additionKey(context, requestId);
    const attempt = { key, epoch, baseCurrency, requestId, content, token: crypto.randomUUID() };
    const answer = (outcome) => ({ topic: key, attempt, label, outcome, isShown: shown(mine) });
    if (page.isStuck) return answer("stuck");

    begin();
    let failure;
    try {
      if (!(await additions.claim(member, attempt))) {
        failure = "occupied";
      } else if (page.isStuck) {
        failure = "stuck";
        await additions.withdraw(member, attempt);
      }
    } catch {
      failure ??= "unsaved";
    }
    if (failure) {
      mine.isBusy = false;
      return answer(failure);
    }

    // Another tab can settle this ID and clear the slot before the POST answers.
    if (!added.has(key)) unsure.set(key, { attempt });
    const reply = await call(path, context, { method: "POST", body: JSON.stringify({ requestId, ...content }) });
    let { state, outcome } = proofOf(reply, read, match);
    const stored = isSettled(outcome) || added.has(key);
    const refused = !stored && outcome !== "unknown" && outcome !== "signin";
    let saved;
    try {
      saved = await additions.finish(member, key, {
        stored,
        replaced: replaced(epoch, outcome, state),
        refused: refused ? attempt.token : undefined,
      });
    } catch {
      saved = { unreadable: true };
    }
    mine.isBusy = false;

    // Storage can yield to another answer or even a ledger replacement.
    const previous = added.get(key);
    const possible = saved.unreadable || saved.pending || saved.mark !== undefined || outcome === "unknown";
    if (replaced(epoch, outcome, state) || saved.mark?.review) {
      return { ...answer("restored"), isInDoubt: possible || previous !== undefined || outcome === "done" };
    }
    const usePrevious = previous !== undefined && !isNewer(state, previous.state, requestId);
    if (usePrevious) {
      state = previous.state;
      outcome = match(state);
    }
    const settled = isSettled(outcome);
    if (settled) rememberAddition(key, state, shown(mine) && outcome === "changed");
    else if (!possible) unsure.delete(key);
    return {
      ...answer(outcome),
      state,
      isTold: usePrevious && previous.isTold,
      isInDoubt: !settled && possible,
      isKept: saved.pending,
      tried: saved.tried ?? content,
    };
  }

  // Only a different ledger read *after* an attempt was kept can rule it out.
  // Capture the attempts before reading /ledger, not when the lists arrive.
  async function pending() {
    try {
      // A list can settle a notice even after another tab cleared the slot.
      // An unanswered form checks that tab's marker when reopened instead.
      const local = [...unsure.values()].flatMap(({ attempt, isReported }) => isReported ? [attempt] : []);
      const saved = await additions.snapshot(page.me.email);
      return [...local, ...saved.attempts];
    } catch {
      return []; // settle nothing; nextAddition still requires a successful read
    }
  }

  async function observeAdditions(items, stateOf, { epoch: now, attempts }) {
    if (page.ledger?.epoch !== now) return;

    const last = new Map(attempts.map((attempt) => [attempt.key, attempt]));
    // Keep the newest proof before yielding. The dialog may still own the
    // draft, so seeing that version doesn't mean it has been reported.
    const context = { member: page.me.email, epoch: now };
    for (const item of items) {
      const key = additionKey(context, item.requestId);
      const previous = added.get(key);
      if (!previous && !last.has(key) && !unsure.has(key)) continue;
      if (previous && item.version <= itemOf(previous.state, item.requestId).version) continue;
      added.set(key, { state: stateOf(item), isTold: false });
      if (previous?.isTold) onResult(key, "", false);
    }

    for (const [key, { epoch, baseCurrency, requestId, content }] of last) {
      const replaced = epoch !== now;
      if (!replaced && (session?.requestId === requestId || !added.has(key))) {
        continue;
      }
      let saved;
      try {
        saved = await additions.finish(page.me.email, key, { stored: !replaced, replaced });
      } catch {
        continue;
      }
      if (page.ledger?.epoch !== now) {
        continue;
      }
      let item = null;
      if (replaced || saved.mark?.review) {
        if (session?.requestId === requestId) continue; // the form still needs the review marker on reopening
        unsure.delete(key);
      } else {
        const { state, isTold } = added.get(key);
        if (isTold) continue;
        rememberAddition(key, state);
        item = itemOf(state, requestId);
      }
      onResult(key, ...tellAdded(saved.tried ?? content, item, baseCurrency));
    }
  }

  function report(answer, { done, possible, refused, check, reason } = {}) {
    const { key, topic, match, attempt, label, outcome, isInDoubt, isTold, isShown } = answer;
    if (t.dialog.notSent[outcome]) {
      // A failed retry has no answer to replace the news of an earlier send.
      onResult("unsent", t.about(t.dialog.notSent[outcome], label), true);
      return;
    }
    if (isTold && !isShown) {
      return;
    }

    unsure.delete(topic);
    if (attempt && isSettled(outcome)) {
      // A success can answer an earlier send, not the last correction.
      const tried = outcome === "done" ? answer.tried : attempt.content;
      onResult(topic, ...tellAdded(tried, itemOf(answer.state, attempt.requestId), attempt.baseCurrency));
    } else if (outcome === "done") {
      onResult(topic, t.about(done, label), false);
    } else if (isInDoubt) {
      const why = outcome === "restored" ? t.dialog.refusals.restored : t.dialog.noAnswer(possible);
      onResult(topic, t.join(t.about(why, label), check), true);
      if (outcome !== "restored") {
        const warning = attempt
          ? { attempt, isReported: true }
          : { key, match, success: t.about(done, label), refusal: t.about(refused, label) };
        unsure.set(topic, warning);
      }
    } else {
      onResult(topic, t.join(t.about(refused, label), reason), true);
    }
    if (outcome !== "member") {
      onStale();
    }
  }

  function end(text, outcome) {
    session.isOver = true;
    session.isSignedOut = outcome === "signin";
    session.isStale = true;
    session.status = session.isSignedOut ? t.join(text, t.dialog.beforeSignIn) : t.dialog.over(text);
    render();
  }

  function fail({ outcome, isInDoubt }, again) {
    if (t.dialog.notSent[outcome]) {
      end(t.dialog.notSent[outcome], outcome);
      return;
    }
    if (t.dialog.refusals[outcome] !== undefined) {
      end(t.dialog[isInDoubt ? "refusedInDoubt" : "refused"](t.dialog.refusals[outcome]), outcome);
      return;
    }
    session.isStale ||= outcome === "unknown" || isInDoubt;
    session.status = outcome === "unknown"
      ? t.dialog.unknown(again)
      : t.dialog[isInDoubt ? "rejectedInDoubt" : "rejected"];
    render();
  }

  function rest(duration = kSwapMs) {
    const mine = session;
    clearTimeout(mine.timer);
    mine.timer = setTimeout(() => {
      mine.timer = undefined;
      if (session === mine) {
        render();
      }
    }, duration);
  }

  $(`${id}-form`).addEventListener("submit", (event) => {
    event.preventDefault();
    if (session.isSignedOut) {
      signIn();
    } else if (!submitButton.disabled) {
      submit();
    }
  });
  guardEdits(id, () => session.saved.some(([field, value]) => valueOf(field) !== value), close);

  return {
    get session() {
      return session;
    },
    render, open, close, markClean, ask, readList, isPending, send, describeEdit, sendEdit,
    nextAddition, pending, observeAdditions, report, end, fail, rest,
  };
}
