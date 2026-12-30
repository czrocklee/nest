// The words of the page: that every language has them all, and that the page asks
// for no others and has none of its own.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

// Not that of the machine, which Node goes by.
Object.defineProperty(globalThis, "localStorage", { value: { getItem: () => "en" }, configurable: true });
const { kLanguages, longDay, longMonth, pickLanguage, shortDay, shortMonth, t, weekdayOf } =
  await import("../../web/text.js");

const kWeb = new URL("../../web/", import.meta.url);
const read = (name) => readFileSync(new URL(name, kWeb), "utf8");
const scripts = readdirSync(kWeb).filter((name) => name.endsWith(".js") && !["zh.js", "en.js"].includes(name));

// Every entry as [path, value], where a list counts as one.
const entriesOf = (words, path = "") =>
  Object.entries(words).flatMap(([name, value]) =>
    value.constructor === Object ? entriesOf(value, `${path}${name}.`) : [[path + name, value]],
  );
const shapeOf = (words) =>
  entriesOf(words)
    .map(([path, value]) => `${path} ${Array.isArray(value) ? `[${value.length}]` : typeof value} ${value.length > 0 && typeof value === "function" ? value.length : ""}`)
    .toSorted();

test("every language has the same entries, which take the same", () => {
  for (const [code, words] of Object.entries(kLanguages)) {
    assert.deepEqual(shapeOf(words), shapeOf(kLanguages.zh), code);
  }
});

// What stands for the arguments must come back out, or something is not told.
test("no text leaves out what it is given", () => {
  const kCases = {
    "session.signedOut": [2, true],
    "entry.kept": ["A", true],
    "twin.question": ["A", 7, "C"],
    "timings.summary": [11, 12, "13", true],
    "form.missing": [["A", "B"]],
  };

  for (const [code, words] of Object.entries(kLanguages)) {
    for (const [path, value] of entriesOf(words)) {
      if (typeof value !== "function" || path === "join") {
        continue;
      }

      const given = kCases[path] ?? Array.from({ length: value.length }, (_, i) => `<${i}>`);
      const text = value(...given);
      given.flat().forEach((it) => it === true || assert.ok(text.includes(String(it)), `${code} ${path}: ${text}`));
      assert.doesNotMatch(text, /undefined|null|NaN/, `${code} ${path}`);
    }

    assert.equal(words.join("a", undefined, "", "b").match(/a|b/g).length, 2);
  }
});

test("yuan keeps both decimal places in English and preserves digits still being typed in either language", () => {
  const { zh, en } = kLanguages;
  assert.equal(en.yuan("12", ".80"), "CN¥12.80");
  assert.equal(zh.yuan("12", ".80"), "12.8元");
  assert.equal(en.yuan("12.00"), "CN¥12.00");
  assert.equal(zh.yuan("12.00"), "12.00元");
});

test("only a page holding the sole copy warns against closing it", () => {
  for (const [code, words] of Object.entries(kLanguages)) {
    const newTab = code === "en" ? /new tab/ : /新标签页/;
    const loss = code === "en" ? /clos(e|ing)/i : /关闭/;
    for (const count of [1, 2]) {
      const warning = words.session.signedOut(count, true);
      assert.match(warning, newTab);
      assert.match(warning, loss);
      assert.match(words.session.switchBack(count), newTab);
      assert.doesNotMatch(words.session.signedOut(count, false), loss);
    }
    assert.doesNotMatch(words.session.signedOut(0, true), loss);
    assert.match(words.entry.kept("A", true), loss);
    assert.doesNotMatch(words.entry.kept("A", false), loss);
  }
  assert.match(t.session.signedOut(2, true), /2 entries/);
});

test("the page names only entries that exist, and all of them", () => {
  const known = new Set(entriesOf(t).map(([path]) => path));
  const parents = new Set([...known].flatMap((path) => path.split(".").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("."))));
  const used = new Set();
  const use = (path, where) => {
    assert.ok(known.has(path) || parents.has(path), `${where}: ${path}`);
    used.add(path);
  };

  for (const name of scripts) {
    const code = read(name);

    for (const [, path] of code.matchAll(/\bt\.(\w+(?:\.\w+)*)/g)) {
      // What follows a text or a list is a method of it.
      const names = path.split(".");
      const end = names.findIndex((_, i) => known.has(names.slice(0, i + 1).join(".")));
      use(end < 0 ? path : names.slice(0, end + 1).join("."), name);
    }

    // t.dialog[isInDoubt ? "refusedInDoubt" : "refused"]
    for (const [, parent, choice] of code.matchAll(/\bt\.(\w+(?:\.\w+)*)\[([^\]]*\?[^\]]*)\]/g)) {
      for (const [, name] of choice.matchAll(/[?:]\s*"(\w+)"/g)) {
        use(`${parent}.${name}`, name);
      }
    }

    // const { other: kOther } = t.catalog
    for (const [, names, parent] of code.matchAll(/const \{ ([^}]*) \} = t\.(\w+)/g)) {
      names.split(", ").forEach((it) => use(`${parent}.${it.split(":")[0]}`, name));
    }
  }

  for (const [, path] of read("index.html").matchAll(/data-(?:text|placeholder|label)="([^"]*)"/g)) {
    assert.ok(known.has(path), path);
    used.add(path);
  }

  const kByCode = ["rejections", "dialog.refusals", "dialog.notSent", "editor.refusals", "editor.done"];
  const isUsed = (path) => used.has(path) || kByCode.some((parent) => path.startsWith(`${parent}.`));
  assert.deepEqual([...known].filter((path) => !isUsed(path)), ["tag", "name"].filter((path) => !used.has(path)));
});

test("no words stand outside the languages", () => {
  for (const name of [...scripts, "index.html"]) {
    const code = read(name).replaceAll("元?$/", ""); // which may be typed
    assert.doesNotMatch(code, /\p{Script=Han}|[，。：（）“”]/u, name);
  }

  assert.doesNotMatch(read("en.js"), /\p{Script=Han}/u);
});

test("the language is the one chosen, or else the first of the device that the page has", () => {
  assert.equal(pickLanguage(["zh", "en-US"]), "zh");
  assert.equal(pickLanguage([null, "en-US", "zh-CN"]), "en");
  assert.equal(pickLanguage([null, "ja-JP", "zh-Hans-JP", "en"]), "zh");
  assert.equal(pickLanguage([null, "ja-JP", "EN"]), "en");
  assert.equal(pickLanguage([null, "ja-JP"]), "zh");
  assert.equal(pickLanguage(["constructor"]), "zh");
});

test("every refusal that is final has a reason", () => {
  for (const [code, { rejections }] of Object.entries(kLanguages)) {
    const [, listed] = /const kRejections = new Set\(\[([^\]]*)\]/.exec(read("entry.js"));
    const codes = [...listed.matchAll(/"\d+ (\w+)"/g)].map(([, name]) => name);
    assert.deepEqual(Object.keys(rejections).toSorted(), [...codes, "not_found"].toSorted(), code);
  }
});

test("a date reads as it does in the language", () => {
  assert.equal(t.tag, "en");
  assert.deepEqual(
    [weekdayOf("2027-01-03"), shortDay("2027-01-03"), shortMonth("2027-01"), longMonth("2026-12")],
    ["Sun", "Jan 3", "Jan", "Dec 2026"],
  );
});

test("yesterday keeps its name on New Year's Day, and older days get their year", async () => {
  const { nameOfAnyDay } = await import("../../web/page.js");
  const days = ["2027-01-01", "2026-12-31", "2026-12-30", "2026-12-29"];
  const names = [...t.days, longDay("2026-12-29")];
  assert.deepEqual(days.map((day) => nameOfAnyDay(day, "2027-01-01")), names);
  assert.match(names[3], /2026/);
  assert.equal(nameOfAnyDay("2027-01-01", "2027-01-09"), shortDay("2027-01-01"));
});
