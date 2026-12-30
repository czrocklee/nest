// One tab with the page open, used as a member uses it: by tapping what is
// visible and reading what is shown.

import { setTimeout as sleep } from "node:timers/promises";

import { getMonth } from "./gateway.mjs";
import { poll } from "./limits.mjs";

const kWaitMs = 8000;
const kEnter = "\uE007";
const kEscape = "\uE00C";
const kBackspace = "\uE003";

// Every script run in the page can use this: as a person sees it, not only laid out.
const kIsShown = "const isShown = (e) => e.checkVisibility({ visibilityProperty: true, opacityProperty: true });";

// A whole amount: ¥12 is neither −¥12 nor CN¥12, and 3元 is not the end of 1.3元.
const prefixed = /^[-−]?(?:[¥$€£]|CN¥)\d/;
const yuan = /^[-−]?[\d,.]+元$/;
const whole = (text) => {
  const before = prefixed.test(text) ? "(?<![-−]|CN)" : yuan.test(text) ? "(?<![-−\\d,.])" : "";
  return before + RegExp.escape(text) + (/\d$/.test(text) ? "(?![,.]?\\d)" : "");
};

const kDown = { type: "pointerDown", button: 0 };
const kUp = { type: "pointerUp", button: 0 };

const changeDay = (today) => {
  const RealDate = Date;
  window.Date = class extends RealDate {
    constructor(...args) {
      super(...(args.length === 0 ? [today ?? RealDate.now() + 24 * 60 * 60 * 1000] : args));
    }
  };
};

// Withholds the next opening of IndexedDB until finishOpening().
export const holdNextOpening = () => {
  const { open } = IDBFactory.prototype;
  IDBFactory.prototype.open = function (...args) {
    IDBFactory.prototype.open = open;
    const request = open.apply(this, args);
    const { set } = Object.getOwnPropertyDescriptor(IDBRequest.prototype, "onsuccess");
    Object.defineProperty(request, "onsuccess", {
      set: (listener) => set.call(request, (event) => (window.finishOpening = () => listener(event))),
    });
    return request;
  };
};

// The page's timers of one delay take another. A test asks wasRetimed() too: the
// delay it names may be no longer the one the page uses.
const retime = (from, to) => {
  const original = window.setTimeout;
  window.wasRetimed = false;
  window.setTimeout = (act, ms, ...rest) => {
    window.wasRetimed ||= ms === from;
    return original(act, ms === from ? to : ms, ...rest);
  };
};

export class Page {
  // Whether to stay when leaving the page asks for confirmation.
  staysWhenAsked = false;
  timesAsked = 0;
  #errors = [];

  static async open(app, userContext) {
    const page = new Page();
    page.app = app;
    page.userContext = userContext;
    page.context = (await app.firefox.command("browsingContext.create", { type: "tab", userContext })).context;
    app.stopListening.push(app.firefox.listen(page.context, ({ method, params }) => page.#onEvent(method, params)));
    await page.resize(390, 750);
    await page.activate();
    return page;
  }

  #onEvent(method, params) {
    if (method === "browsingContext.userPromptOpened") {
      this.timesAsked += 1;
      this.#command("browsingContext.handleUserPrompt", { accept: !this.staysWhenAsked }).catch(() => {});
    } else if (params.level === "error") {
      this.#errors.push(params.text);
      if (params.type === "javascript") {
        this.app.pageErrors.push(new Error(`Uncaught JavaScript in tab ${this.context}: ${params.text}`));
      }
    }
  }

  #command(method, params) {
    return this.app.firefox.command(method, { context: this.context, ...params });
  }

  // ---- the tab

  async load() {
    await this.#command("browsingContext.navigate", { url: `${this.app.gateway.origin}/`, wait: "complete" });
  }

  // Loads the page and waits until an entry can be typed.
  async open() {
    await this.load();
    await this.until(() => document.querySelectorAll("#categories button").length === 12);
    await this.unlocked();
  }

  // A second tab of the same browser, not loaded yet.
  secondTab = () => Page.open(this.app, this.userContext);

  // The page refreshes when it becomes visible.
  activate = () => this.#command("browsingContext.activate", {});

  close = () => this.#command("browsingContext.close", {});

  // As after switching to another app and back.
  comeBack = () => this.run(() => void document.dispatchEvent(new Event("visibilitychange")));

  // Reads all lists again, and waits for that.
  refresh = () => this.run(async () => (await import("/page.js")).app.refresh());

  hasRead = (epoch) => this.until(async (epoch) => (await import("/page.js")).page.ledger?.epoch === epoch, epoch);

  hasSent = () => this.until(async () => !(await import("/page.js")).page.isSending);

  // Make one refresh see the ledger on both sides of a change.
  async refreshAcrossChange({ before, after }, change) {
    const { gateway } = this.app;
    const reads = [
      gateway.hold(getMonth(`/api/${before}`), { at: "answer" }),
      ...after.map((name) => gateway.hold(getMonth(`/api/${name}`))),
    ];
    await this.comeBack();
    await Promise.all(reads.map(({ arrived }) => arrived));
    await change();
    await Promise.all(reads.map((read) => read.release()));
  }

  // Until leaving has asked for confirmation this often.
  asked = (times) => poll(kWaitMs, "leaving to ask for confirmation", () => this.timesAsked >= times);

  resize = (width, height) => this.#command("browsingContext.setViewport", { viewport: { width, height } });

  // Whether a part takes no taps at the moment the content of this one changes next.
  async isHeldOnChange(id, act, part = id) {
    await this.run(
      (id, part) => {
        window.wasHeld = null;
        new MutationObserver(() => (window.wasHeld ??= document.getElementById(part).closest("[inert]") !== null)).observe(
          document.getElementById(id),
          { childList: true },
        );
      },
      id,
      part,
    );
    await act();
    await this.until(() => window.wasHeld !== null);
    return this.run(() => window.wasHeld);
  }

  setToday = (day) => this.run(changeDay, `${day}T00:00:00+09:00`);
  passDay = () => this.run(changeDay);

  async loadAt(instant) {
    await this.preload(`() => (${changeDay})(${JSON.stringify(instant)})`);
    await this.load();
  }

  retime = (from, to) => this.run(retime, from, to);
  retimeOnLoad = (from, to) => this.preload(`() => (${retime})(${from}, ${to})`);
  wasRetimed = () => this.run(() => window.wasRetimed);

  // On every later load, what the browser says its member reads.
  speaks = (...languages) =>
    this.preload(`() => Object.defineProperty(Navigator.prototype, "languages", { get: () => ${JSON.stringify(languages)} })`);

  loadTomorrow = () => this.loadAt(Date.now() + 24 * 60 * 60 * 1000);

  // Runs script before the page does on every later load; returns how to stop it.
  async preload(script) {
    const { script: id } = await this.app.firefox.command("script.addPreloadScript", {
      functionDeclaration: String(script),
      contexts: [this.context],
    });
    return () => this.app.firefox.command("script.removePreloadScript", { script: id });
  }

  async run(script, ...args) {
    const expression = `(async () => { ${kIsShown} return JSON.stringify((await (${script})(...${JSON.stringify(args)})) ?? null); })()`;
    const { type, result, exceptionDetails } = await this.app.firefox.command("script.evaluate", {
      expression,
      target: { context: this.context },
      awaitPromise: true,
    });

    if (type === "exception") {
      throw new Error(exceptionDetails.text);
    }

    return JSON.parse(result.value);
  }

  // Returns what the condition returned, once that is something.
  async until(condition, ...args) {
    const end = Date.now() + kWaitMs;
    let error = null;

    while (Date.now() < end) {
      try {
        const result = await this.run(condition, ...args);

        if (result) {
          return result;
        }
      } catch (caught) {
        error = caught; // the page may be loading
      }

      await sleep(30);
    }

    const shown = await this.run(() => document.body.innerText).catch(() => "nothing");
    throw new Error(
      `waited in vain for ${condition} with ${JSON.stringify(args)}; the page shows:\n${shown}\n` +
        [error?.message, ...this.#errors].filter(Boolean).join("\n"),
    );
  }

  // ---- taps

  #touch(x, y, ...steps) {
    const actions = [{ type: "pointerMove", x, y }, ...steps];
    return this.#command("input.performActions", {
      actions: [{ type: "pointer", id: "finger", parameters: { pointerType: "touch" }, actions }],
    });
  }

  dragFrom = (x, y, dx, dy) =>
    this.#touch(x, y, kDown, { type: "pointerMove", x: x + dx, y: y + dy, duration: 220 }, kUp);

  // Taps this point, whatever is there now.
  tapAt = (x, y, gap = null) =>
    gap === null
      ? this.#touch(x, y, kDown, kUp)
      : this.#touch(x, y, kDown, kUp, { type: "pause", duration: gap }, kDown, kUp);

  // Waits for a visible, enabled element with this text or name, and taps its middle.
  // With a gap in ms, taps the same point again after it, whatever is there then.
  async tap(selector, text = null, gap = null) {
    const find = (selector, text, pattern) => {
      // An inert part cannot be tapped either: the page holds all of it for a
      // moment after a dialog closes, a little apart from the form's own hold.
      const matches = [...document.querySelectorAll(selector)].filter(
        (e) => isShown(e) && !e.matches(":disabled") && e.closest("[inert]") === null,
      );
      const target =
        text === null
          ? matches[0]
          : (matches.find((e) => e.textContent === text || e.ariaLabel === text) ??
            matches.find((e) => e.textContent.match(pattern)));

      if (target === undefined) {
        return null;
      }

      const middle = () => {
        const { x, y, width, height } = target.getBoundingClientRect();
        const point = [Math.round(x + width / 2), Math.round(y + height / 2)];
        return target.contains(document.elementFromPoint(...point)) ? point : null;
      };

      if (middle() === null) {
        target.scrollIntoView({ block: "center" });
      }

      return middle();
    };
    const pattern = text === null ? null : whole(text);
    const [x, y] = await this.until(find, selector, text, pattern);
    await this.tapAt(x, y, gap);
  }

  // For a tap that must land there whatever is shown by then.
  middleOf = (selector) =>
    this.run((selector) => {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
      return [Math.round(x + width / 2), Math.round(y + height / 2)];
    }, selector);

  // Scrolls as a person does, so not where the page does not allow it.
  async swipe(selector, deltaX) {
    const [x, y] = await this.middleOf(selector);
    await this.#command("input.performActions", {
      actions: [{ type: "wheel", id: "wheel", actions: [{ type: "scroll", x, y, deltaX, deltaY: 0 }] }],
    });
  }

  async pressKeys(keys) {
    const actions = [...keys].flatMap((value) => [
      { type: "keyDown", value },
      { type: "keyUp", value },
    ]);
    await this.#command("input.performActions", { actions: [{ type: "key", id: "keyboard", actions }] });
  }

  pressEnter = () => this.pressKeys(kEnter);

  pressEscape = () => this.pressKeys(kEscape);

  pressBackspace = () => this.pressKeys(kBackspace);

  isVisible = (id) => this.run((id) => isShown(document.getElementById(id)), id);

  isDisabled = (id) => this.run((id) => document.getElementById(id).matches(":disabled"), id);

  text = (id) => this.run((id) => document.getElementById(id).textContent, id);

  value = (id) => this.run((id) => document.getElementById(id).value, id);

  // ---- the three views

  isLooking = () => this.isVisible("overview");

  async look() {
    if (!(await this.isLooking())) {
      await this.tap("#show-overview");
    }
  }

  async goRecord() {
    if (!(await this.isVisible("entry"))) {
      await this.tap("#show-form");
    }
  }

  async goJournal() {
    if (!(await this.isVisible("journal"))) {
      await this.tap("#show-journal");
    }
  }

  // How the balance of the month listed comes about, by the name of each part.
  sum = () =>
    this.run(() =>
      Object.fromEntries(
        [...document.querySelectorAll("#sum dt")].map((e) => [e.textContent, e.nextSibling.textContent]),
      ),
    );

  // The months of the trend, and the one listed.
  trend = () =>
    this.run(() => ({
      months: [...document.querySelectorAll("#months button")].filter(isShown).map((e) => e.dataset.month),
      listed: document.querySelector("#months [aria-pressed=true]")?.dataset.month ?? null,
    }));

  tapMonth = (month) => this.tap(`#months [data-month="${month}"]`);

  // What the list says it is only about, or null when it is whole.
  filter = () =>
    this.run(() => {
      const filter = document.getElementById("filter");
      return isShown(filter) ? [...filter.firstElementChild.children].map((e) => e.textContent).join("|") : null;
    });

  // The rows of the spending in sight.
  spending = () =>
    this.run(() =>
      [...document.querySelectorAll("#spending summary, #spending .part")]
        .filter(isShown)
        .map((e) => e.textContent.replace(/\s+/g, " ")),
    );

  // ---- the search

  async openSearch() {
    await this.look();
    await this.tap("#show-search");
  }

  searchFor = (text) => this.put("search-text", text);

  found = () =>
    this.run(() =>
      [...document.querySelectorAll("#found li")]
        .filter(isShown)
        .map((row) => (row.firstElementChild?.matches(".item") ? [...row.firstElementChild.children] : [row]))
        .map((parts) => parts.map((e) => e.textContent).join("|")),
    );

  // ---- the history

  async openHistory() {
    await this.tap("#show-menu");
    await this.tap("#menu-history");
    await this.until(() => document.getElementById("history-status").textContent !== "正在读取…");
  }

  // Each change as [who, what it was about, ...what was done].
  changes = () =>
    this.run(() =>
      [...document.querySelectorAll("#changes .change")]
        .filter(isShown)
        .map((row) => [
          row.querySelector(".who").textContent.replace(/ \d\d:\d\d$/, ""),
          row.querySelector(".what").textContent.trim(),
          ...[...row.querySelectorAll("p")].map((line) => line.textContent),
        ]),
    );

  hasChanges = (count) => this.until((n) => document.querySelectorAll("#changes .change").length === n, count);

  // ---- the setup

  chooseStart = (month) => this.put("setup-month", month);

  chooseBase = (currency) => this.put("setup-currency", currency);

  setFirstBudget = (amount) => this.put("setup-budget", amount);

  // ---- the entry form

  // What the form says it holds, when the member did not start it there.
  mark = () =>
    this.run(() => {
      const mark = document.getElementById("mark");
      return isShown(mark) ? mark.textContent : null;
    });

  places = () => this.run(() => [...document.querySelectorAll("#categories button")].map((e) => e.textContent));

  async type(digits) {
    await this.goRecord();

    for (const digit of digits) {
      await this.tap("#keypad button", digit);
    }
  }

  async erase(count) {
    for (let i = 0; i < count; ++i) {
      await this.tap("#keypad button", "⌫");
    }
  }

  // Also one that is not among the most used.
  async pick(category) {
    await this.goRecord();
    // An entry can come back to be corrected before the lists are read and drawn.
    await this.until(() => document.querySelectorAll("#categories button").length > 0);
    const offered = await this.run(
      (pattern) => [...document.querySelectorAll("#categories button")].some((e) => e.textContent.match(pattern)),
      whole(category),
    );

    if (!offered) {
      await this.tap("#categories button", "更多");
    }

    await this.tap("#categories button", category);
  }

  pickRecent = (merchant) => this.tap("#recent button", merchant);

  submit = () => this.tap("#submit");

  // The date field opens the system's picker, which a test cannot use.
  put(id, value, event = "input") {
    return this.run(
      (id, value, event) => {
        const field = document.getElementById(id);
        field.value = value;
        field.dispatchEvent(new Event(event, { bubbles: true }));
      },
      id,
      value,
      event,
    );
  }

  async #fill(dialog, fields) {
    for (const [name, value] of Object.entries(fields)) {
      await this.put(`${dialog}-${name}`, value);
    }
  }

  setMerchant = (name) => this.put("merchant", name);

  // The one of the entry, whether it is marked in the row or written beside it.
  merchant = () =>
    this.run(() =>
      [document.querySelector("#recent [aria-pressed=true]")?.textContent, document.getElementById("merchant").value]
        .filter(Boolean)
        .join(),
    );

  setDate = (date) => this.put("date", date, "change");

  chooseCurrency = (code) => this.put("currency-code", code, "change");

  async record(digits, category = "其他") {
    await this.type(digits);
    await this.pick(category);
    await this.submit();
  }

  // For a single entry when the receipt itself is not under test. A slow
  // confirmation can be announced as synced instead of recorded.
  async recordAndWait(digits, text) {
    await this.record(digits);
    await this.listed(text);
    await this.waits(0);
  }

  // Records an entry and waits until the list has it.
  async make(digits, category) {
    await this.record(digits, category);
    await this.recorded(digits);
    await this.listed(`¥${digits}`);
  }

  amount = () => this.text("amount");

  button = () => this.text("submit");

  isLocked = () => this.run(() => document.getElementById("entry").disabled);

  unlocked = () => this.until(() => !document.getElementById("entry").disabled);

  #showsPattern = (id, pattern) =>
    this.until(
      (id, pattern) => {
        const element = document.getElementById(id);
        return isShown(element) && element.textContent.match(pattern) !== null;
      },
      id,
      pattern,
    );

  // Until this element is visible and has the text.
  shows = (id, text) => this.#showsPattern(id, whole(text));

  // Until the form can be sent and its button says this.
  offers = (text) =>
    this.until((pattern) => {
      const button = document.getElementById("submit");
      return isShown(button) && !button.matches(":disabled") && button.textContent.match(pattern) !== null;
    }, whole(text));

  // ---- the notice about the entry being recorded

  notice = () => this.text("notice-text");

  says = (text) => this.shows("notice-text", text);

  // A refund starts with a minus.
  // Only the time it took and a failed refresh are told after the amount.
  recorded = (amount) =>
    this.#showsPattern(
      "notice-text",
      `^已记：.* ${RegExp.escape(amount.replace(/^−?/, "$&¥"))}( · [0-9.]+ 秒)?(。|$)`,
    );

  // What the notice offers, once all of it can be tapped.
  async choices() {
    const find = () => {
      const buttons = [...document.querySelectorAll("#notice-actions button")].filter(isShown);
      return buttons.some((e) => e.matches(":disabled")) ? "" : buttons.map((e) => e.textContent).join();
    };
    await this.until(find);
    return this.run(find);
  }

  choose = (text) => this.tap("#notice-actions button", text);

  // ---- the list

  // An amount is looked for where the row shows it, not in a merchant or note.
  static #inRow(text) {
    const row = ":is(#entries, #preview, #days-list) .item:not(.pending)";
    if (prefixed.test(text)) return `${row} .money`;
    // Yuan can also be the original amount beside the category.
    return yuan.test(text) ? `${row} :is(.money, .kind)` : row;
  }

  listed = (text) =>
    this.until(
      (selector, pattern) =>
        [...document.querySelectorAll(selector)].some((e) => isShown(e) && e.textContent.match(pattern) !== null),
      Page.#inRow(text),
      whole(text),
    );

  #rows = (selector) =>
    this.run(
      (selector) =>
        [...document.querySelectorAll(selector)].map((row) => [...row.children].map((e) => e.textContent).join("|")),
      selector,
    );

  list = () => this.#rows("#entries .item");

  listHas = (count) => this.until((count) => document.querySelectorAll("#entries .item").length === count, count);

  toasts = () => this.text("toasts");

  toastSays = (text) => this.shows("toasts", text);

  noToast = () => this.until(() => document.getElementById("toasts").textContent === "");

  dismissToast = () => this.tap("#toasts button", "知道了");

  // ---- the dialog

  async openEntry(text) {
    await this.listed(text);
    await this.tap(Page.#inRow(text), text);
    await this.until(() => document.getElementById("editor").open);
  }

  fill = (fields) => this.#fill("editor", fields);

  // By the name on show, not the ID that the ledger has for it.
  async chooseCategory(name) {
    const id = await this.run((name) => {
      const { options } = document.getElementById("editor-category");
      return [...options].find(({ text }) => text.endsWith(` ${name}`))?.value;
    }, name);
    await this.fill({ category: id });
  }

  // Starts a refund of the entry with this text.
  async refund(text) {
    await this.openEntry(text);
    await this.tap("#editor-return");
    await this.closed();
  }

  tapEditor = (text) => this.tap("#editor button", text);

  // Two clicks before the page can answer the first; again() repeats it later.
  clickTwice = (id) =>
    this.run((id) => {
      window.again = () => document.getElementById(id).click();
      window.again();
      window.again();
    }, id);

  // Click again as soon as the reply changes the dialog, without a driver round trip.
  async repeatSubmitOnText(dialog, id, { initialClicks = 1 } = {}) {
    await this.run((dialog, id, initialClicks) => {
      const button = document.getElementById(`${dialog}-submit`);
      window.hasTapped = false;
      new MutationObserver((_, observer) => {
        if (document.getElementById(id).textContent !== "") {
          observer.disconnect();
          button.click();
          window.hasTapped = true;
        }
      }).observe(document.getElementById(dialog), { childList: true, subtree: true });
      for (let i = 0; i < initialClicks; ++i) button.click();
    }, dialog, id, initialClicks);
    await this.until(() => window.hasTapped);
  }

  status = () => this.text("editor-status");

  statusSays = (text) => this.shows("editor-status", text);

  closed = (id = "editor") => this.until((id) => !document.getElementById(id).open, id);

  canSave = () => this.until(() => !document.getElementById("editor-save").matches(":disabled"));

  confirmDiscard = () => this.tap("#decision #proceed", "放弃修改");

  // The browser can close even a dialog whose own close button is disabled.
  forceClose = (id) => this.run((id) => document.getElementById(id).close(), id);

  // ---- the monthly bills

  // Those of this month that are still to be recorded, with what their button says.
  bills = () => this.#rows("#bills .bill");

  hasBills = (...rows) =>
    this.until((wanted) => {
      const rows = [...document.querySelectorAll("#bills .bill")];
      return JSON.stringify(rows.map((row) => [...row.children].map((e) => e.textContent).join("|"))) === wanted;
    }, JSON.stringify(rows));

  async tapBill(text, gap = null) {
    if (await this.run(() => document.getElementById("bills").hidden)) {
      await this.tap("#show-bills");
    }
    await this.tap("#bills button", text, gap);
  }

  // The reminder of the entry with this text.
  async openBill(text) {
    await this.openEntry(text);
    await this.tap("#editor-bill");
    await this.until(() => document.getElementById("bill").open);
  }

  tapReminder = (text) => this.tap("#bill button", text);

  setBill = (amount) => this.put("bill-amount", amount);

  billSays = (text) => this.shows("bill-status", text);

  // ---- the dialog of the budget

  async openBudget() {
    await this.look();
    await this.tap("#show-budget");
    await this.until(() => document.querySelectorAll("#budget-changes button").length > 0);
  }

  setBudget = (month, amount) => this.#fill("budget", { month, amount });

  tapBudget = (text) => this.tap("#budget button", text);

  budgetSays = (text) => this.shows("budget-status", text);

  budgetList = () => this.#rows("#budget-changes button");

  // ---- the dialog of an adjustment

  async openAdjustment() {
    await this.look();
    await this.tap("#show-adjustment");
    await this.until(() => {
      const waiting =
        document.getElementById("adjustment-fields").disabled && !document.getElementById("adjustment-status").textContent;
      return document.getElementById("adjustment").open && !waiting;
    });
  }

  setAdjustment = (fields) => this.#fill("adjustment", fields);

  tapAdjustment = (text) => this.tap("#adjustment button", text);

  adjustmentSays = (text) => this.shows("adjustment-status", text);

  // ---- the dialog of the categories

  async openCatalog() {
    await this.goRecord();

    if (!(await this.run(() => document.getElementById("categories").classList.contains("rest")))) {
      await this.tap("#categories button:last-child");
    }

    await this.tap("#categories button", "管理分类");
    await this.until(() => document.querySelectorAll("#catalog-list button").length > 0);
  }

  setCategory = (name, icon) => this.#fill("catalog", { name, icon });

  tapCatalog = (text) => this.tap("#catalog button", text);

  catalogSays = (text) => this.shows("catalog-status", text);

  // ---- the entries this browser keeps until they are recorded

  waiting = (member = "a") =>
    this.run(async (member) => {
      const { Outbox } = await import("/pending.js");
      return (await Outbox.open(member)).read();
    }, `${member}@example.test`);

  // Until the page shows this many as waiting, in the header and above the list.
  waits = (count) =>
    this.until(
      (text, count) =>
        document.getElementById("unsent").textContent === text &&
        document.querySelectorAll("#waiting .item").length === count,
      count === 0 ? "" : `${count} 笔待同步`,
      count,
    );

  async openWaiting(text) {
    if (await this.run(() => document.getElementById("waiting").hidden)) {
      await this.tap("#unsent");
    }
    await this.tap("#waiting .item", text);
  }

  // The browser tells the page that the network is back.
  reconnect = () => this.run(() => void window.dispatchEvent(new Event("online")));

  // As if another tab had settled what is waiting, without this one knowing.
  settleElsewhere = () =>
    this.run(async (member) => {
      const { Outbox } = await import("/pending.js");
      const outbox = await Outbox.open(member);

      for (const entry of await outbox.read()) {
        await outbox.clear(entry);
      }
    }, "a@example.test");

  // Whitespace makes reserialization on retry detectable.
  addElsewhere = (amount) =>
    this.run(
      async (member, amount, spentOn) => {
        const { Outbox } = await import("/pending.js");
        const { epoch, baseCurrency, startMonth, timeZone } = await (await fetch("/api/ledger")).json();
        const requestId = crypto.randomUUID();
        const body = JSON.stringify({ requestId, amount, currency: baseCurrency, categoryId: 19, spentOn }, null, 2);
        const ledger = { epoch, baseCurrency, startMonth, timeZone };
        await (await Outbox.open(member)).add({ member, ...ledger, requestId, categoryName: "其他", body });
      },
      "a@example.test",
      amount,
      this.app.today,
    );

  // The next entry gets this request ID.
  useRequestId = (id) =>
    this.run((id) => {
      const original = crypto.randomUUID;
      crypto.randomUUID = () => {
        crypto.randomUUID = original;
        return id;
      };
    }, id);
}
