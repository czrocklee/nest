// Gives every test its own ledger, server, gateway and browser storage. Usage:
//
//   test("name", async (t) => {
//     const { app, page } = await start(t);

import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { shiftMonth } from "../../web/entry.js";
import { Firefox } from "./firefox.mjs";
import { Gateway, kPublicOrigin, send } from "./gateway.mjs";
import { atExit, undoAll, within } from "./limits.mjs";
import { Page } from "./page.mjs";

const kRoot = fileURLToPath(new URL("../..", import.meta.url));
const kBuild = process.env.NEST_BUILD ?? join(kRoot, "bazel-bin");
const kWebRoot = process.env.NEST_WEB ?? join(kRoot, "web");
const kAudience = "test-aud";

export const monthName = (month) => `${month.slice(0, 4)}年${Number(month.slice(5, 7))}月`;

const run = (name, ...args) => execFileSync(join(kBuild, name), args, { encoding: "utf8", timeout: 20_000 }).trim();

const directory = mkdtempSync(join(tmpdir(), "nest-browser-"));
atExit(() => rmSync(directory, { recursive: true, force: true, maxRetries: 10 }));

const membersPath = join(directory, "members.json");
writeFileSync(membersPath, JSON.stringify({ "a@example.test": "A", "b@example.test": "B" }));
run("nest-test-access", "keygen", directory);
const assertions = Object.fromEntries(
  ["a", "b"].map((name) => [name, run("nest-test-access", "sign", directory, `${name}@example.test`, kAudience)]),
);

const firefox = await Firefox.start();
after(() => firefox.stop());

const servers = new Set();
atExit(() => servers.forEach((server) => server.kill("SIGKILL")));

async function freePorts() {
  const sockets = [net.createServer(), net.createServer()];

  try {
    for (const socket of sockets) {
      await once(socket.listen(0, "127.0.0.1"), "listening"); // rejects on an error
    }

    return sockets.map((socket) => socket.address().port);
  } finally {
    sockets.forEach((socket) => socket.close());
  }
}

const ratePathOf = (databasePath) => `${databasePath}.rate`;

async function startServer(databasePath, undo, timeZone, attempts = 3) {
  const [port, healthPort] = await freePorts();
  const server = spawn(
    join(kBuild, "nest-test-server"),
    [
      ["--test-jwks", join(directory, "jwks.json")],
      ["--db", databasePath],
      ["--web-root", kWebRoot],
      ["--time-zone", timeZone],
      ["--port", port],
      ["--health-port", healthPort],
      ["--access-team-domain", "household.cloudflareaccess.com"],
      ["--access-audience", kAudience],
      ["--members", membersPath],
      ["--public-origin", kPublicOrigin],
    ].flat(),
    { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, NEST_TEST_RATE: ratePathOf(databasePath) } },
  );
  let output = "";
  server.stderr.on("data", (data) => (output += data));
  servers.add(server);
  undo.push(async () => {
    const ended = once(server, "exit");

    if (server.exitCode === null && server.signalCode === null) {
      server.kill("SIGKILL");
      await within(5000, "nest-test-server to end", ended);
    }
    servers.delete(server);
  });

  for (let i = 0; i < 200 && server.exitCode === null; ++i) {
    if (
      await fetch(`http://127.0.0.1:${healthPort}/healthz`, { signal: AbortSignal.timeout(1000) }).then(
        ({ ok }) => ok,
        () => false,
      )
    ) {
      return port;
    }

    await sleep(25);
  }

  // Another process can take a port after freePorts() has let it go.
  if (/cannot (listen|bind)/.test(output) && attempts > 1) {
    return startServer(databasePath, undo, timeZone, attempts - 1);
  }

  throw new Error(`nest-test-server did not start:\n${output}`);
}

class App {
  firefox = firefox;
  pageErrors = [];
  stopListening = [];

  constructor(timeZone) {
    this.today = new Intl.DateTimeFormat("sv-SE", { timeZone }).format();
    this.thisMonth = this.today.slice(0, 7);
    this.lastMonth = shiftMonth(this.thisMonth, -1);
    this.startMonth = shiftMonth(this.thisMonth, -2);
  }

  // The ledger itself, for checking it and for changes by someone else.
  sql(query, ...values) {
    return this.database.prepare(query).all(...values);
  }

  entries = () => this.sql("SELECT * FROM expense WHERE deleted_at IS NULL ORDER BY id DESC");

  count = (amount) => this.entries().filter((entry) => entry.amount === amount).length;

  // How many changes are on record, by their command or a pattern of it.
  audits = (pattern) => this.sql("SELECT count(*) AS n FROM audit_log WHERE command LIKE ?", pattern)[0].n;

  // The other member changes the entry with this amount.
  changeElsewhere = (amount, fields) =>
    this.sql(`UPDATE expense SET ${fields}, version = version + 1 WHERE amount = ?`, amount);

  // The other member recorded this so many minutes ago.
  record(amount, { category = "外食", merchant = "静的店", minutes = 0, by = "b", day = this.today } = {}) {
    const at = new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d+/, "");
    const member = `${by}@example.test`;
    this.sql(
      `INSERT INTO expense (request_id, request_hash, amount, currency, category_id, merchant, spent_on, created_by,
       created_at, updated_by, updated_at) SELECT ?, '', ?, (SELECT base_currency FROM ledger), id, ?, ?, ?, ?, ?, ?
       FROM category WHERE name = ?`,
      crypto.randomUUID(), amount, merchant, day, member, at, member, at, category,
    );
  }

  // The other member puts money in or takes it out today.
  adjust = (amount, reason) =>
    this.sql(
      `INSERT INTO adjustment (request_id, amount, reason, made_on, created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, ?, ?, 'b@example.test', 't', 'b@example.test', 't')`,
      crypto.randomUUID(), amount, reason, this.today,
    );

  // Returns the ID of the new event.
  addEvent(title, startsOn = this.today, endsOn = startsOn) {
    const id = crypto.randomUUID();
    this.sql("INSERT INTO life_event (id, title, starts_on, ends_on) VALUES (?, ?, ?, ?)", id, title, startsOn, endsOn);
    return id;
  }

  // Applies to any requested currency pair. Null simulates a rate service outage.
  setRate = (rate) => (rate === null ? rmSync(this.ratePath) : writeFileSync(this.ratePath, rate));

  // Move the ledger and its sole budget together.
  moveStartTo(month) {
    this.sql("UPDATE ledger SET start_month = ?", month);
    this.sql("UPDATE budget_change SET effective_month = ?", month);
  }

  replaceLedger = (currency = null) =>
    this.sql("UPDATE ledger SET epoch = ?, base_currency = COALESCE(?, base_currency)", crypto.randomUUID(), currency);
}

// Without a ledger the database is new, as on the first day.
export async function start(t, { isOpen = true, hasLedger = true, baseCurrency = "JPY", timeZone = "Asia/Tokyo" } = {}) {
  const app = new App(timeZone);
  const undo = []; // filled as things start, since any of the steps may fail
  t.after(async () => {
    // Keep all tabs' listeners through user context removal, even for tabs closed by the test.
    const errors = [...(await undoAll(undo)), ...app.pageErrors, ...(app.gateway?.errors ?? [])];
    for (const stop of app.stopListening) stop();

    if (errors.length > 0) {
      throw new AggregateError(errors, `the test environment failed: ${errors.map(String).join("; ")}`);
    }
  });
  const { userContext } = await firefox.command("browser.createUserContext", {});
  undo.push(() => firefox.command("browser.removeUserContext", { userContext }));
  const databasePath = join(mkdtempSync(join(directory, "ledger-")), "nest.sqlite");

  if (hasLedger) {
    const setup = ["setup", "--start-month", app.startMonth, "--budget", "100000", "--actor", "a@example.test"];
    run("nest-admin", "--db", databasePath, "--time-zone", timeZone, ...setup, "--currency", baseCurrency);
  }

  app.ratePath = ratePathOf(databasePath);
  app.setRate("24.091");
  const port = await startServer(databasePath, undo, timeZone);
  app.database = new DatabaseSync(databasePath, { timeout: 5000 });
  undo.push(() => app.database.close());
  app.gateway = new Gateway(port, assertions);
  undo.push(() => app.gateway.close());
  await app.gateway.listen();
  const page = await Page.open(app, userContext);

  if (isOpen) {
    await page.open();
  }

  return { app, page, gateway: app.gateway };
}

// Expense submissions keep missing the server until gateway.heal().
export async function startWithUnsent(t, digits, category) {
  const session = await start(t);
  session.gateway.lose(send);
  await session.page.record(digits, category);
  await session.page.waits(1);
  return session;
}

// The ledger has this entry, but the page does not know.
export async function startWithLostAnswer(t, digits) {
  const session = await start(t);
  session.gateway.loseAnswer(send);
  await session.page.record(digits);
  await session.page.waits(1);
  const [entry] = await session.page.waiting();
  return { ...session, entry };
}
