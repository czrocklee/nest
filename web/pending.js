// Writes that need the same request ID across tabs and reloads: the entries on
// their way to the ledger (§10.1), and additions to the settings (§10.3).

const kDatabase = "nest";
const kStore = "pending";
const kTimeoutMs = 5_000;
const kSnapshotMs = 250; // optional on refresh; a later list can settle the same requests

// A deadline ends the wait, not the transaction. Its changes may still land.
function inTime(work, timeoutMs = kTimeoutMs) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("the browser's storage does not answer")), timeoutMs);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open(kDatabase, 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore(kStore);
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error);
  });
}

// Share the connection, never the records. iOS can drop a background page's
// connection, and a page in the back-forward cache cannot answer versionchange.
let connection = null;

function disconnect() {
  connection?.close(); // transactions already started can still finish
  connection = null;
}

if (typeof window !== "undefined") {
  document.addEventListener("visibilitychange", () => document.hidden && disconnect());
  window.addEventListener("pagehide", disconnect);
}

const begin = (database) => database.transaction(kStore, "readwrite", { durability: "strict" });

function firstTransaction(database) {
  try {
    const transaction = begin(database);
    if (!connection && !document.hidden) {
      connection = database;
      database.onclose = database.onversionchange = database.onabort = () => {
        if (connection === database) disconnect();
      };
    }
    return transaction;
  } finally {
    if (database !== connection) database.close();
  }
}

function nextTransaction() {
  if (!connection) return null;
  try {
    return begin(connection);
  } catch (error) {
    // A closed handle can fail before its close event. Only then is it safe
    // to start over: no transaction has been created yet.
    disconnect();
    if (error.name !== "InvalidStateError") throw error;
    return null;
  }
}

// One readwrite transaction per change: IndexedDB runs them one at a time
// across every page of the origin. Returning the same record writes nothing.
class BrowserStore {
  update(key, change) {
    return inTime(this.#update(key, change));
  }

  async #update(key, change) {
    // Don't share a pending open: a stalled one must not block later attempts.
    const transaction = nextTransaction() ?? firstTransaction(await openDatabase());
    return new Promise((resolve, reject) => {
      const store = transaction.objectStore(kStore);
      const reading = store.get(key);
      let after = null;
      reading.onsuccess = () => {
        const before = reading.result ?? null;
        try {
          after = change(before);
          if (after === before) return;
          if (after === null) store.delete(key);
          else store.put(after, key);
        } catch (error) {
          transaction.abort();
          reject(error);
        }
      };
      transaction.oncomplete = () => resolve(after);
      transaction.onabort = () => reject(transaction.error ?? new Error("the pending entry was not saved"));
    });
  }
}

// Lasts as long as the page, for a browser that refuses storage.
export class MemoryStore {
  entries = new Map();

  async update(key, change) {
    const before = this.entries.get(key) ?? null;
    const after = change(before);
    if (after !== before) this.entries.set(key, after);
    return after;
  }
}

const kSettledMs = 30 * 24 * 60 * 60 * 1000;

// The transaction order, not the device clock, orders corrections. A refusal
// removes just its own attempt; a stored item settles every attempt of its ID.
export class Additions {
  #unsent = new Map(); // token → member, until a withdrawal commits

  constructor(kind, store = new BrowserStore()) {
    this.kind = kind;
    this.store = store;
  }

  async update(member, change) {
    const empty = { attempts: [], settled: new Map() };
    const unsent = new Set();
    const result = await this.store.update(`${this.kind} ${member}`, (record) => {
      const saved = record ?? empty;
      // Storage can fail again during withdrawal. Retry on the next read or
      // write by this page before deciding what is still in doubt.
      for (const [token, owner] of this.#unsent) {
        if (owner === member) unsent.add(token);
      }
      const attempts = unsent.size ? saved.attempts.filter(({ token }) => !unsent.has(token)) : saved.attempts;
      const after = change(attempts.length === saved.attempts.length ? saved : { ...saved, attempts });
      return after === empty ? null : after; // don't create a record just to read it
    });
    unsent.forEach((token) => this.#unsent.delete(token));
    return result ?? empty;
  }

  read(member) {
    return this.update(member, (saved) => saved);
  }

  snapshot(member) {
    return inTime(this.read(member), kSnapshotMs);
  }

  async claim(member, attempt) {
    let allowed;
    let expired = false;
    try {
      await this.update(member, (saved) => {
        const first = saved.attempts.find(({ epoch }) => epoch === attempt.epoch);
        allowed = first === undefined || first.key === attempt.key;
        // Replaying a known ID can fetch the current version, but losing that
        // response must never bring an already settled addition back to life.
        if (expired || !allowed || saved.settled.has(attempt.key)) {
          return saved;
        }
        return { ...saved, attempts: [...saved.attempts, attempt] };
      });
      return allowed;
    } catch (error) {
      // The timeout can precede the read or follow the commit. In the first
      // case skip the write; in the second withdraw just this unsent attempt.
      expired = true;
      if (allowed) {
        await this.withdraw(member, attempt);
      }
      throw error;
    }
  }

  withdraw(member, { token }) {
    this.#unsent.set(token, member);
    return this.read(member);
  }

  // A replacement rules out future writes, not inclusion in the snapshot.
  // Keep that distinction for refusals still on their way to other tabs.
  async finish(member, key, { stored, replaced, refused }) {
    let tried;
    const { attempts, settled } = await this.update(member, (saved) => {
      tried = saved.attempts.findLast((attempt) => attempt.key === key)?.content;
      if (!stored && !replaced) {
        return refused === undefined
          ? saved
          : { ...saved, attempts: saved.attempts.filter(({ token }) => token !== refused) };
      }
      const recent = new Map(saved.settled);
      const now = Date.now();
      for (const [id, { at }] of recent) {
        if (at < now - kSettledMs) {
          recent.delete(id);
        }
      }
      const others = saved.attempts.some((attempt) => attempt.key === key && attempt.token !== refused);
      if (stored || others || recent.has(key)) {
        recent.set(key, { at: now, review: replaced || recent.get(key)?.review });
      }
      return { attempts: saved.attempts.filter((attempt) => attempt.key !== key), settled: recent };
    });
    return { tried, pending: attempts.some((attempt) => attempt.key === key), mark: settled.get(key) };
  }
}

export const isSame = (a, b) => a.member === b.member && a.epoch === b.epoch && a.requestId === b.requestId;

// A refusal rules out only one attempt. A previous send may still land.
export const isUnsettled = ({ review }) => review === undefined || review.kind === "refused";

// A background tab may still be reopening IndexedDB when a receipt arrives
// elsewhere. Announce replacement immediately; IndexedDB holds the decision.
const replacementKey = (epoch) => `nest-replaced:${epoch}`;
function replacement(epoch) {
  try {
    return window.localStorage.getItem(replacementKey(epoch));
  } catch {
    return null;
  }
}

export function watchReplacement({ epoch }) {
  const before = replacement(epoch);
  return () => replacement(epoch) !== before;
}

// A second restore can invalidate a decision even when the finding stays
// "restored", or returns to it after another one. So whatever follows a finding
// about a ledger counts on from it. The first finding has no revision.
export const sameReview = (a, b) => a.review?.kind === b.review?.kind &&
  a.review?.epoch === b.review?.epoch && a.review?.revision === b.review?.revision;
const nextRevision = ({ review }) => (review?.revision ?? 0) + (review?.epoch ? 1 : 0);
function withReview(entry, review) {
  const revision = nextRevision(entry);
  return { ...entry, review: revision ? { ...review, revision } : review };
}
// Whether whoever holds seen may settle what is held now. That it was abandoned is
// no news to whoever has just done that, unless a restore came between.
export const hasSeenReview = (seen, held) => sameReview(seen, held) ||
  (held.review?.kind === "abandoned" && (held.review.revision ?? 0) === nextRevision(seen));
const restored = (entry, current) => withReview(entry, { kind: "restored", ...(current && { epoch: current }) });

// Each tab observes the ledger independently. Compare with the last observation
// in shared storage, including a return to the original ledger between restores.
function observe(entry, { retired, current }) {
  if (isUnsettled(entry)) return retired.has(entry.epoch) ? restored(entry, current) : entry;
  if (entry.review.kind !== "restored") {
    // A final finding for the correction does not settle a predecessor.
    const left = current ? current !== entry.epoch : retired.has(entry.epoch);
    return entry.previous && left ? restored(entry, current) : entry;
  }
  const previous = entry.review.epoch;
  if (previous === current || (!current && !retired.has(previous))) return entry;
  return restored(entry, current);
}

// One member's entries that are not known to be recorded, the oldest first. An
// entry is a frozen request (entry.js) with what its row needs in any ledger:
// {member, epoch, requestId, body, categoryName, baseCurrency, startMonth, timeZone,
// previous}. previous holds the earlier requests of a correction that a restore
// left unresolved. Any may have reached the server, so only its word takes one
// out. Once it has said that an entry can never be stored, or not as it is, review
// holds why and a person has to settle it: {kind: "restored", epoch, revision},
// {kind: "conflict", expense}, {kind: "refused", code} or {kind: "abandoned"}, the
// last three also with the revision once they follow a restore.
export class Outbox {
  #retired = new Set();
  #pending = new Set();
  #observations = new Set();

  constructor(store, member, isVolatile = false) {
    this.store = store;
    this.member = member;
    this.isVolatile = isVolatile;
  }

  // Fails when the storage cannot be read. That may pass, and entries may be
  // there, so only the member may decide to go on without them.
  static async open(member, store = new BrowserStore()) {
    const outbox = new Outbox(store, member);
    await outbox.read();
    return outbox;
  }

  static inMemory(member) {
    return new Outbox(new MemoryStore(), member, true);
  }

  // All return the entries as they are afterwards, but clear.
  async #update(change) {
    let publishing;
    const after = await this.store.update(`expense ${this.member}`, (saved) => {
      const before = saved ?? [];
      // A receipt may already have been waiting for this transaction when we
      // learnt of a replacement. Publish before deciding what it can settle.
      publishing = [...this.#observations];
      let reviewed = before;
      for (const observation of publishing) {
        // A second transaction can run before the first caller resumes. Never
        // apply that observation to a later arrival or a newer decision.
        const originals = observation.originals ?? new Map();
        const next = reviewed.map((entry) => {
          const key = `${entry.epoch}:${entry.requestId}`;
          if (observation.originals && (!originals.has(key) || !sameReview(originals.get(key), entry))) return entry;
          const updated = observe(entry, observation);
          if (updated !== entry) originals.set(key, entry);
          return updated;
        });
        observation.originals = originals;
        if (next.some((entry, i) => entry !== reviewed[i])) reviewed = next;
      }
      const after = change(reviewed);
      return after === before ? saved : after.length === 0 ? null : after;
    });
    for (const item of publishing) this.#observations.delete(item);
    const entries = after ?? [];
    this.#pending = new Set(entries.filter(isUnsettled).map(({ epoch }) => epoch));
    return entries;
  }

  pendingEpochs() {
    return new Set(this.#pending);
  }

  // Only epochs known before asking for the ledger can be superseded by it.
  // Serving the original database again allows new sends, not a new ID for
  // an old send. Its finding stays until the member settles it.
  retire(epochs, current) {
    this.#retired.delete(current);
    const retired = new Set();
    for (const epoch of epochs) {
      if (this.#retired.has(epoch) && !this.#pending.has(epoch)) continue;
      this.#retired.add(epoch);
      retired.add(epoch);
      try {
        window.localStorage.setItem(replacementKey(epoch), crypto.randomUUID());
      } catch {
        // With local storage disabled, only the shared transaction is available.
      }
    }
    if (current || retired.size) this.#observations.add({ retired, current });
    return this.read();
  }

  isRetired(epoch) {
    return this.#retired.has(epoch);
  }

  read() {
    return this.#update((entries) => entries);
  }

  // The entry this one corrects goes in the same step. Returns null, and adds
  // nothing, when another page has taken that one out or claimed a bill.
  async add(entry, corrected = null, canAdd = () => true) {
    let isAdded = true;
    const after = await this.#update((entries) => {
      const others = corrected === null ? entries :
        entries.filter((held) => !isSame(held, corrected) || !sameReview(held, corrected));
      isAdded = (corrected === null || others.length < entries.length) && canAdd(others);
      return isAdded ? [...others, entry] : entries;
    });
    return isAdded ? after : null;
  }

  // A late answer cannot revise a finding. A member who has seen a restore
  // can, however, settle it with the original ledger when that returns.
  setReview(entry, review) {
    return this.#update((entries) =>
      entries.map((held) => {
        const checked = entry.review?.kind === "restored" && !this.isRetired(entry.epoch);
        const open = isUnsettled(held) || (checked && sameReview(held, entry));
        return isSame(held, entry) && open ? withReview(held, review) : held;
      }),
    );
  }

  // Takes the entry out and returns whether it did. Not when another page has
  // done so, or has found something for a person to look at that the caller has
  // not seen: a late answer from before a restore must not settle that.
  async clear(entry, replaced) {
    let isCleared = false;
    await this.#update((entries) => {
      if (replaced?.()) {
        return entries.map((held) => isSame(held, entry) && isUnsettled(held) ? restored(held) : held);
      }
      const after = entries.filter((held) => !isSame(held, entry) || !hasSeenReview(entry, held));
      isCleared = after.length < entries.length;
      return isCleared ? after : entries;
    });
    return isCleared;
  }
}
