// Stands in for Cloudflare Access between the browser and nest-test-server: adds
// the assertion of the member signed in, and the network faults a test asks for.

import { once } from "node:events";
import http from "node:http";

import { poll, within } from "./limits.mjs";

const kWaitMs = 10_000;
export const kPublicOrigin = "https://nest.example.test";

const isRequest = (method, pattern) => (request) => request.method === method && pattern.test(request.url);

// What a fault applies to.
export const send = isRequest("POST", /^\/api\/expenses$/);
export const sendOf = (amount) => (request) => send(request) && JSON.parse(request.body).amount === amount;
export const abandon = isRequest("POST", /\/abandon$/);
export const restore = isRequest("POST", /\/restore$/);
export const remove = isRequest("DELETE", /^\/api\/expenses\//);
export const save = isRequest("PUT", /^\/api\/expenses\//);
export const change = (request) => save(request) || remove(request) || restore(request);
export const get = (path) => (request) => request.method === "GET" && request.url.split("?")[0] === path;
export const getMonth = (path, month = null) => (request) =>
  get(path)(request) && new URL(request.url, kPublicOrigin).searchParams.get("month") === month;
export const preview = isRequest("POST", /^\/api\/budget-changes\/preview$/);
export const saveBudget = isRequest("PUT", /^\/api\/budget-changes\//);
export const removeBudget = isRequest("DELETE", /^\/api\/budget-changes\//);
export const addCategory = isRequest("POST", /^\/api\/categories$/);
export const saveCategory = isRequest("PUT", /^\/api\/categories\//);
export const addAdjustment = isRequest("POST", /^\/api\/adjustments$/);
export const saveAdjustment = isRequest("PUT", /^\/api\/adjustments\//);
export const removeAdjustment = isRequest("DELETE", /^\/api\/adjustments\//);
export const saveBill = isRequest("PUT", /^\/api\/bills$/);
export const removeBill = isRequest("DELETE", /^\/api\/bills\//);
export const saveMemory = isRequest("PUT", /^\/api\/memories\//);
export const saveEvent = isRequest("PUT", /^\/api\/events\//);
export const removeEvent = isRequest("DELETE", /^\/api\/events\//);
export const setUp = isRequest("POST", /^\/api\/ledger$/);
const anyCall = (request) => request.url.startsWith("/api/");

export class Gateway {
  member = "a";
  #rules = [];
  #requests = [];
  #open = 0; // requests without an answer, held ones left out
  #lastChange = 0;
  #server;

  // What went wrong here rather than in the page. The page sees only a lost
  // connection, which a test may well expect, so the harness fails the test.
  errors = [];

  constructor(targetPort, assertions) {
    this.targetPort = targetPort;
    this.assertions = assertions;
  }

  async listen() {
    this.#server = http.createServer((incoming, response) => this.#handle(incoming, response));
    await once(this.#server.listen(0, "127.0.0.1"), "listening"); // rejects on an error
    this.origin = `http://127.0.0.1:${this.#server.address().port}`;
  }

  // Lets the requests under way finish first, since they may still fail.
  async close() {
    await poll(kWaitMs, "the last answers", () => this.#open === 0).catch((error) => this.errors.push(error));
    this.#server.close();
    this.#server.closeAllConnections();
  }

  sent(matches) {
    return this.#requests.filter(matches);
  }

  // Runs act and waits until it has led to such a request.
  async asks(matches, act) {
    const count = this.sent(matches).length;
    await act();
    await poll(kWaitMs, `a request for ${matches}`, () => this.sent(matches).length > count);
  }

  // Until the page has asked for nothing for a while. Only for checking that
  // something does not happen; anything else has a condition to wait for.
  async idle() {
    this.#lastChange = Date.now();
    const isQuiet = () => this.#open === 0 && Date.now() - this.#lastChange >= 300;
    await poll(kWaitMs, "the page to stop asking", isQuiet);
  }

  // ---- faults; the latest one that matches applies, until heal()

  heal() {
    this.#rules = [];
  }

  // The request never arrives.
  lose(matches, options) {
    this.#add(matches, options, ({ cut }) => cut());
  }

  // The request is carried out, but its answer never arrives.
  loseAnswer(matches, options) {
    this.#add(matches, options, async ({ forward, cut }) => {
      await forward();
      cut();
    });
  }

  refuse(matches, status, code) {
    const body = JSON.stringify({ error: { code, message: code } });
    this.#add(matches, {}, ({ reply }) => reply({ status, headers: { "content-type": "application/json" }, body }));
  }

  redirect(matches, location) {
    this.#add(matches, {}, ({ reply }) => reply({ status: 307, headers: { location }, body: "" }));
  }

  // Access answers for the server, with its login page.
  signOut() {
    const answer = { status: 401, headers: { "content-type": "text/html" }, body: "<html>login</html>" };
    this.#add(anyCall, {}, ({ reply }) => reply(answer));
  }

  rewrite(matches, edit, options) {
    this.#add(matches, options, async ({ forward, reply }) => {
      const { status, headers, body } = await forward();
      const { "content-length": _, ...rest } = headers;
      reply({ status, headers: rest, body: JSON.stringify(edit(JSON.parse(body))) });
    });
  }

  // Stops the next such request on its way until release(), which returns the
  // server's answer. at: "request" before it reaches the server, "answer" on the
  // way back. isLost tells the page at once that there is no answer.
  hold(matches, { at = "request", isLost = false } = {}) {
    const arrival = Promise.withResolvers();
    const gate = Promise.withResolvers();
    const done = Promise.withResolvers();
    const pass = async ({ forward, reply, cut }) => {
      const early = at === "answer" ? await forward() : null;

      if (isLost) {
        cut();
      }

      this.#open -= 1;
      arrival.resolve();
      await gate.promise;
      this.#open += 1;
      const answer = early ?? (await forward());

      if (!isLost) {
        reply(answer);
      }

      done.resolve(answer);
    };
    this.#add(matches, { once: true }, async (actions) => {
      try {
        await pass(actions);
      } catch (error) {
        arrival.reject(error);
        done.reject(error);
        throw error;
      }
    });
    // A test that does not wait for these learns of the error from the harness.
    arrival.promise.catch(() => {});
    done.promise.catch(() => {});
    return {
      get arrived() {
        return within(kWaitMs, `a request for ${matches}`, arrival.promise);
      },
      release() {
        gate.resolve();
        return within(kWaitMs, `the answer to ${matches}`, done.promise);
      },
    };
  }

  #add(matches, { once = false } = {}, act) {
    this.#rules.push({ matches, once, act });
  }

  async #handle(incoming, response) {
    let chunks;

    try {
      chunks = await incoming.toArray();
    } catch {
      return; // the page has gone
    }

    const { method, url, headers } = incoming;
    const request = { method, url, headers, body: Buffer.concat(chunks).toString() };
    const rule = this.#rules.findLast(({ matches }) => matches(request));

    if (rule?.once) {
      this.#rules.splice(this.#rules.indexOf(rule), 1);
    }

    this.#requests.push(request);
    this.#open += 1;
    this.#lastChange = Date.now();
    const reply = ({ status, headers, body }) => response.writeHead(status, headers).end(body);
    // A connection that closes without an answer would make the browser send
    // the request again by itself.
    const cut = () => {
      response.writeHead(200, { "content-type": "application/json", "content-length": 1000 });
      response.write("{", () => setTimeout(() => response.destroy(), 20));
    };
    const forward = () => this.#forward(request);

    try {
      await (rule === undefined ? reply(await forward()) : rule.act({ forward, reply, cut }));
    } catch (error) {
      this.errors.push(error);
      response.destroy();
    } finally {
      this.#open -= 1;
      this.#lastChange = Date.now();
    }
  }

  #forward({ method, url, headers, body }) {
    const { origin: _, ...rest } = headers;
    const forwarded = {
      ...rest,
      "cf-access-jwt-assertion": this.assertions[this.member],
      ...(method !== "GET" && { origin: kPublicOrigin }),
    };
    return new Promise((resolve, reject) => {
      const options = { host: "127.0.0.1", port: this.targetPort, path: url, method, headers: forwarded };
      const outgoing = http.request(options, (answer) => {
        const { statusCode: status, headers } = answer;
        answer.toArray().then((chunks) => resolve({ status, headers, body: Buffer.concat(chunks) }), reject);
      });
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  }
}
