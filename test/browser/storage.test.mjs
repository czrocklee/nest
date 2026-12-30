// A browser whose storage fails or is slow.

import assert from "node:assert/strict";
import { test } from "node:test";

import { get, restore, send } from "./gateway.mjs";
import { start, startWithUnsent } from "./harness.mjs";
import { within } from "./limits.mjs";
import { holdNextOpening } from "./page.mjs";

async function startWithoutStorage(t) {
  const { app, page, gateway } = await start(t, { isOpen: false });
  await page.preload(() => {
    IDBFactory.prototype.open = () => {
      throw new Error("no storage");
    };
  });
  await page.load();
  return { app, page, gateway };
}

test("without storage the page asks first, warns, and still retries safely", async (t) => {
  const { app, page, gateway } = await startWithoutStorage(t);
  await page.says("读不到这台设备的存储");
  assert.ok(await page.isLocked());
  await page.choose("仍然继续");
  await page.unlocked();
  gateway.loseAnswer(send);
  await page.record("81");
  await page.says("关闭或刷新就会丢失");
  assert.doesNotMatch(await page.notice(), /留在这台设备/);
  await page.waits(1);
  gateway.heal();
  await page.reconnect();
  await page.says("已补上");
  assert.equal(app.count(81), 1);
});

test("switching languages cannot reload the only copy of a pending entry", async (t) => {
  const { app, page, gateway } = await startWithoutStorage(t);
  await page.choose("仍然继续");
  await page.unlocked();
  gateway.lose(send);
  await page.record("63");
  await page.waits(1);
  await page.tap("#show-menu");
  await page.tap("#languages button", "English");
  await page.shows("decision-title", "请先处理待同步的账目");
  await page.tap("#proceed", "知道了");
  await page.waits(1);
  gateway.heal();
  await page.reconnect();
  await page.says("已补上");
  assert.equal(app.count(63), 1);
});

test("without storage signing in happens in another tab, and leaving asks while an entry waits", async (t) => {
  const { app, page, gateway } = await startWithoutStorage(t);
  await page.choose("仍然继续");
  await page.unlocked();
  await page.run(() => {
    window.isSamePage = true;
  });
  gateway.signOut();
  await page.record("82");
  await page.says("登录已过期。1 笔账只保存在这一页。请在新标签页登录，不要关闭或刷新这一页");
  gateway.heal();
  await gateway.asks(get("/"), () => page.choose("去登录"));
  await page.until(() => document.hidden);
  await page.activate();
  await page.says("已补上");
  assert.equal(app.count(82), 1);
  assert.ok(await page.run(() => window.isSamePage));

  gateway.lose(send);
  await page.record("85");
  await page.waits(1);
  page.staysWhenAsked = true;
  await page.run(() => void setTimeout(() => location.reload()));
  await page.asked(1);
  assert.ok(await page.run(() => window.isSamePage));
});

test("a change of member during a drop never reloads the only copy of the outbox", async (t) => {
  const { app, page, gateway } = await startWithoutStorage(t);
  await page.choose("仍然继续");
  await page.unlocked();
  gateway.lose(send);
  await page.record("11");
  await page.waits(1);
  await page.record("22");
  await page.waits(2);
  await page.openWaiting("¥11");
  await page.choose("改一下");
  await page.offers("¥11");
  await page.tap("#mark");
  await page.openWaiting("¥11");
  gateway.member = "b";
  await page.choose("不要了");
  await page.says("2 笔账只保存在这一页。请在新标签页登录原账号，不要关闭或刷新这一页");
  assert.equal(app.entries().length, 0);
  page.staysWhenAsked = true;
  await page.run(() => void setTimeout(() => location.reload()));
  await page.asked(1);
  gateway.member = "a";
  gateway.heal();
  await page.reconnect();
  await page.listed("¥22");
  await page.openWaiting("¥11");
  await page.says("没有记上");
  assert.deepEqual(app.entries().map(({ amount, created_by }) => [amount, created_by]), [[22, "a@example.test"]]);
});

test("an empty ledger needs no pending writes and one open connection serves the next entry", async (t) => {
  const { app, page } = await start(t, { isOpen: false });
  await page.preload(() => {
    window.opens = 0;
    window.writes = [];
    const { open } = IDBFactory.prototype;
    IDBFactory.prototype.open = function (...args) {
      ++window.opens;
      return open.apply(this, args);
    };
    for (const method of ["put", "delete"]) {
      const write = IDBObjectStore.prototype[method];
      IDBObjectStore.prototype[method] = function (...args) {
        window.writes.push([method, args.at(-1), this.transaction.durability]);
        return write.apply(this, args);
      };
    }
  });
  await page.open();
  assert.deepEqual(await page.run(() => window.writes), []);
  await page.make("38", "外食");
  assert.equal(app.count(38), 1);
  assert.deepEqual(await page.run(() => window.writes), [
    ["put", "expense a@example.test", "strict"],
    ["delete", "expense a@example.test", "strict"],
  ]);
  assert.equal(await page.run(() => window.opens), 1);
});

test("a connection that closed without warning is reopened before the write", async (t) => {
  const { app, page } = await start(t);
  await page.run(() => {
    const { transaction } = IDBDatabase.prototype;
    IDBDatabase.prototype.transaction = function (...args) {
      IDBDatabase.prototype.transaction = transaction;
      this.close(); // explicit close gives the page no close event
      return transaction.apply(this, args);
    };
  });
  await page.make("39", "外食");
  assert.equal(app.count(39), 1);
  assert.equal(app.audits("expense.create"), 1);
});

async function assertReleased(page) {
  assert.equal(await page.run(() => {
    try {
      window.departing.transaction("pending");
      return "open";
    } catch (error) {
      return error.name;
    }
  }), "InvalidStateError");
}

test("a hidden tab releases both its existing connection and one opened while hidden", async (t) => {
  const { page } = await start(t);
  await page.run(() => {
    const { transaction } = IDBDatabase.prototype;
    IDBDatabase.prototype.transaction = function (...args) {
      window.departing = this;
      return transaction.apply(this, args);
    };
  });
  await page.waiting();
  await page.secondTab();
  await page.until(() => document.hidden);
  await assertReleased(page);
  await page.waiting();
  await assertReleased(page);
});

test("leaving the page releases the connection without interrupting a write", async (t) => {
  const { page, gateway } = await start(t);
  gateway.lose(send);
  await page.run(() => {
    const { put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.put = function (...args) {
      IDBObjectStore.prototype.put = put;
      window.departing = this.transaction.db;
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
      return put.apply(this, args);
    };
  });
  await page.record("40");
  await page.waits(1);
  await assertReleased(page);
  const [kept] = await page.waiting();
  assert.equal(JSON.parse(kept.body).amount, 40);
});

test("the open page does not block an upgrade of the waiting list", async (t) => {
  const { page } = await start(t);
  const upgraded = page.run(async () => {
    const { version } = (await indexedDB.databases()).find(({ name }) => name === "nest");
    return new Promise((resolve, reject) => {
      const upgrade = indexedDB.open("nest", version + 1);
      upgrade.onerror = () => reject(upgrade.error);
      upgrade.onsuccess = () => {
        upgrade.result.close();
        resolve();
      };
    });
  });
  await within(5_000, "the waiting list to upgrade", upgraded);
});

test("a failed first read does not open the form beside a waiting entry", async (t) => {
  const { app, page, gateway } = await start(t);
  gateway.loseAnswer(send);
  await page.record("41");
  await page.waits(1);
  gateway.heal();
  const stop = await page.preload(() => {
    const { open } = IDBFactory.prototype;
    IDBFactory.prototype.open = function () {
      IDBFactory.prototype.open = open;
      throw new DOMException("failed once", "AbortError");
    };
  });
  await page.load();
  await page.says("读不到这台设备的存储");
  assert.ok(await page.isLocked());
  await stop();
  await page.load();
  await page.says("已补上");
  assert.equal(app.count(41), 1);
});

test("storage that opens late for one member shows nothing to the other", async (t) => {
  const { page, gateway } = await startWithUnsent(t, "51");
  gateway.heal();
  await page.preload(() => {
    // Reports what is ever shown, also by a page loaded later.
    new MutationObserver(() => {
      if (/¥51/.test(document.body?.textContent)) {
        sessionStorage.setItem("wasShown", "yes");
      }
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  await page.preload(`() => {
    if (sessionStorage.getItem("wasHeld") !== null) return;
    sessionStorage.setItem("wasHeld", "yes");
    (${holdNextOpening})();
  }`);
  await page.load();
  await page.until(() => window.finishOpening !== undefined);
  await gateway.idle();
  gateway.member = "b";
  await page.comeBack();
  await gateway.idle();
  await page.run(() => window.finishOpening());
  await page.unlocked();
  await gateway.idle();
  assert.equal(await page.run(() => sessionStorage.getItem("wasShown")), null);
});

test("an entry that is stored too late locks the page until it is loaded again", async (t) => {
  const { app, page, gateway } = await start(t);
  app.sql("INSERT INTO bill (category_id, merchant) VALUES (6, '游泳')");
  await page.comeBack();
  await page.hasBills("🎨 游泳 课外班|填金额");
  const earlier = gateway.hold(send);
  await page.record("83");
  await earlier.arrived;
  await page.run(() => {
    const property = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, "oncomplete");
    Object.defineProperty(IDBTransaction.prototype, "oncomplete", {
      ...property,
      set(listener) {
        property.set.call(this, (event) =>
          setTimeout(() => {
            listener(event);
            window.lateCompletions = (window.lateCompletions ?? 0) + 1;
          }, 5500),
        );
      },
    });
  });
  await page.record("123", "超市日用");
  await page.says("没能及时读写");
  assert.ok(await page.isLocked());
  await page.until(() => window.lateCompletions > 0); // the late success arrives
  assert.ok(await page.isLocked());

  // Neither news nor a tap takes away what it asks for.
  await earlier.release();
  await page.openWaiting("¥83");
  await page.tapBill("填金额");
  await gateway.idle();
  assert.equal(await page.choices(), "重新加载");
  assert.equal(await page.amount(), "¥123");
  await page.choose("重新加载");
  await page.says("已补上 2 笔");
  assert.equal(await page.amount(), "¥0");
  assert.deepEqual([app.count(83), app.count(123)], [1, 1]);
});

test("a deletion undo after a storage lock leaves reload reachable", async (t) => {
  const { app, page, gateway } = await start(t, { isOpen: false });
  app.record(456);
  await page.open();
  gateway.lose(send);
  await page.record("83");
  await page.waits(1);
  await page.openEntry("¥456");
  await page.tapEditor("删除");
  await page.toastSays("已删除");
  await page.openWaiting("¥83");
  await page.run(() => {
    IDBObjectStore.prototype.delete = () => { throw new DOMException("write failed", "AbortError"); };
  });
  await page.choose("不要了");
  await page.says("没能及时读写");
  assert.ok(await page.isLocked());
  await page.tap("#toasts button", "撤销");
  assert.equal(await page.isVisible("editor"), false);
  await gateway.asks(get("/"), () => page.choose("重新加载"));
  await page.unlocked();
  assert.equal(gateway.sent(restore).length, 0);
  assert.equal(app.count(456), 0);
});

test("a background read that ends after the form locked cannot start a send", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "55");
  await gateway.idle();
  const sent = gateway.sent(send).length;
  gateway.heal();
  await page.run(async () => {
    const { outbox, sendWaiting } = await import("/sending.js");
    const read = outbox.read.bind(outbox);
    outbox.read = async () => {
      outbox.read = read;
      const saved = await read();
      await new Promise((done) => { window.resume = done; });
      return saved;
    };
    window.round = sendWaiting();
  });
  await page.until(() => window.resume !== undefined);
  await page.run(() => {
    // Withhold the foreground commit notification until the storage deadline.
    const property = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, "oncomplete");
    Object.defineProperty(IDBTransaction.prototype, "oncomplete", {
      ...property,
      set(listener) {
        Object.defineProperty(IDBTransaction.prototype, "oncomplete", property);
        property.set.call(this, () => { window.committed = true; });
      },
    });
  });
  await page.record("44");
  await page.says("没能及时读写");
  assert.ok(await page.run(() => window.committed));
  await page.run(async () => { window.resume(); await window.round; });
  assert.equal(gateway.sent(send).length, sent);
  assert.equal(app.entries().length, 0);
});

test("storage that fails while sending is tried again", async (t) => {
  const { app, page, gateway } = await startWithUnsent(t, "124");
  gateway.heal();
  await page.run(() => {
    const { get } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.get = function (...args) {
      IDBObjectStore.prototype.get = get;
      const request = get.apply(this, args);
      this.transaction.abort();
      window.hasFailed = true;
      return request;
    };
  });
  await page.reconnect();
  await page.until(() => window.hasFailed);
  assert.equal(await page.isLocked(), false);
  await page.says("已补上");
  assert.equal(app.count(124), 1);
});

test("a failed replacement retains the original request and its finding across reload", async (t) => {
  const { app, page } = await startWithUnsent(t, "81");
  await page.openWaiting("¥81");
  await page.choose("改一下");
  await page.offers("¥81");
  const [original] = await page.waiting();
  assert.equal(original.review.kind, "abandoned");
  await page.type("1");
  await page.offers("¥811");
  await page.run(() => {
    const { put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.put = function (value, key) {
      if (key.startsWith("expense ")) {
        throw new DOMException("full", "QuotaExceededError");
      }
      return put.call(this, value, key);
    };
  });
  await page.submit();
  await page.says("这台设备没能存下这笔");
  await page.load();
  await page.unlocked();
  assert.deepEqual(await page.waiting(), [original]);
  assert.equal(app.entries().length, 0);
});

for (const error of ["QuotaExceededError", "InvalidStateError"]) {
  test(`a write that fails with ${error} leaves the draft for a manual retry`, async (t) => {
    const { app, page, gateway } = await start(t);
    await page.run((error) => {
      const { put } = IDBObjectStore.prototype;
      IDBObjectStore.prototype.put = function () {
        IDBObjectStore.prototype.put = put;
        throw new DOMException("write failed", error);
      };
    }, error);
    await page.record("84", "外食");
    await page.says("没有记上：这台设备没能存下这笔");
    await page.offers("记 🍜 外食 ¥84");
    assert.equal(gateway.sent(send).length, 0);
    await page.submit();
    await page.recorded("84");
    assert.equal(app.count(84), 1);
  });
}
