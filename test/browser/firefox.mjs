// A headless Firefox driven over WebDriver BiDi, one for each test file.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { atExit, within } from "./limits.mjs";

const kStartMs = 30_000;
const kCommandMs = 20_000;

const kPreferences = {
  // The tests compare the Chinese words; language.test.mjs changes this.
  "intl.accept_languages": "zh-CN, en",
  // A tap that a busy machine draws out is still a tap: by default one of more
  // than 300 ms makes no click.
  "apz.max_tap_time": 20_000,
  "ui.click_hold_context_menus.delay": 20_000,
  "app.normandy.enabled": false,
  "browser.shell.checkDefaultBrowser": false,
  "browser.startup.homepage_override.mstone": "ignore",
  "datareporting.policy.dataSubmissionEnabled": false,
  "network.proxy.type": 0,
};

export class Firefox {
  #socket;
  #lastId = 0;
  #waiting = new Map();
  #listeners = new Map(); // by context

  static async start() {
    const firefox = new Firefox();
    firefox.directory = mkdtempSync(join(tmpdir(), "nest-firefox-"));
    atExit(() => firefox.stop());
    const profile = join(firefox.directory, "profile");
    mkdirSync(profile);
    writeFileSync(
      join(profile, "user.js"),
      Object.entries(kPreferences)
        .map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${JSON.stringify(value)});\n`)
        .join(""),
    );
    const args = ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", "0", "about:blank"];
    // Its own process group, so that its child processes end with it.
    firefox.process = spawn(process.env.FIREFOX ?? "firefox", args, {
      detached: true,
      env: { ...process.env, HOME: firefox.directory },
      stdio: ["ignore", "ignore", "pipe"],
    });
    await within(
      kStartMs,
      "Firefox to start",
      firefox.#address().then((address) => firefox.#connect(address)),
    );
    return firefox;
  }

  stop() {
    this.#socket?.close();

    try {
      process.kill(-this.process.pid, "SIGKILL");
    } catch {
      // It has ended already.
    }

    rmSync(this.directory, { recursive: true, force: true, maxRetries: 10 });
  }

  #address() {
    return new Promise((resolve, reject) => {
      let output = "";
      this.process.on("error", (error) => reject(new Error(`cannot start Firefox: ${error.message}`)));
      this.process.on("exit", () => reject(new Error(`Firefox ended:\n${output}`)));
      this.process.stderr.on("data", (data) => {
        output += data;
        const match = /WebDriver BiDi listening on (ws:\S+)\s/.exec(output);

        if (match !== null) {
          resolve(match[1]);
        }
      });
    });
  }

  async #connect(address) {
    this.#socket = new WebSocket(`${address}/session`);
    await new Promise((resolve, reject) => {
      this.#socket.onopen = resolve;
      this.#socket.onerror = reject;
    });
    // Without this a crash would leave every test waiting forever.
    this.#socket.onclose = () => {
      this.#waiting.forEach(({ reject }) => reject(new Error("Firefox is gone")));
      this.#waiting.clear();
    };
    this.#socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);

      if (message.type === "event") {
        const context = message.params.context ?? message.params.source?.context;
        this.#listeners.get(context)?.(message);
        return;
      }

      const { resolve, reject } = this.#waiting.get(message.id);
      this.#waiting.delete(message.id);

      if (message.type === "error") {
        reject(new Error(`${message.error}: ${message.message}`));
      } else {
        resolve(message.result);
      }
    };
    await this.command("session.new", {
      capabilities: { alwaysMatch: { unhandledPromptBehavior: { beforeUnload: "ignore" } } },
    });
    await this.command("session.subscribe", {
      events: ["log.entryAdded", "browsingContext.userPromptOpened"],
    });
  }

  command(method, params) {
    if (this.#socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Firefox is gone"));
    }

    const id = ++this.#lastId;
    const { promise, resolve, reject } = Promise.withResolvers();
    this.#waiting.set(id, { resolve, reject });
    this.#socket.send(JSON.stringify({ id, method, params }));
    return within(kCommandMs, `Firefox to answer ${method}`, promise);
  }

  listen(context, listener) {
    this.#listeners.set(context, listener);
    return () => this.#listeners.delete(context);
  }
}
