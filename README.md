# Nest

A household budget ledger for two: one monthly budget, quick expense entry from a phone, carry-over between months, and an audit trail of who recorded or changed what.

> **Use synthetic data only.** [Phone trials and encrypted backups](doc/design.md#14-implementation-plan) are still pending. [Updating a test instance](#updating-a-test-instance) may require a fresh database.

The page runs in Chinese or English, with no JavaScript build step. Tap or swipe between views without losing a draft:

- **Record** expenses and refunds in yen or yuan. An open page keeps unsent entries on the device and retries when the network returns. The server converts yuan at the ECB reference rate for the spending date.
- **Month** shows the balance, spending by category and merchant, and the twelve-month trend. Preview a budget change or make a one-off adjustment.
- **Log** groups entries by day. Review monthly reminders and possible duplicates, edit or restore entries, and search across months. The menu opens category settings and the change history.

The C++26 server uses Crow and one SQLite connection with serialized transactions. The [API](doc/design.md#9-rest-api) uses `requestId` to make retries safe and lets a member abandon a pending request. The app and the separate `/healthz` listener bind only to `127.0.0.1`. Startup fails if either port, the schema or the web root is unusable.

## Family memories

In **Month**, leave a shared note or open **Month in review**. Both members can edit the note. Search finds it later, and a dot marks the month in the trend. **More → Year in review** puts the notes, events and monthly totals on one timeline. There you can also turn off **On this day**, which brings back an earlier entry with a note or an event in the log.

For a trip or a move, use **More → Life events → New event**. Link existing entries by month, or choose an event when editing an entry. During the event, tap **Record into this event on this device** to link new purchases. Tap the event banner while entering a purchase to skip just that one, or on an empty form to stop linking. The event groups spending across months without changing categories or balances.

Notes and events are shared ledger data, including in the change history. Save them online. A purchase queued offline keeps the event chosen when it was recorded.

## Updating a test instance

1. **Close every tab and installed app window on both members' devices before updating.** An old page goes on with the old code, which may not understand what a new one keeps on the device.
2. **Recreate older test databases.** Pre-release builds edit schema v1 in place. A file without `month_memory`, `life_event` or `expense.event_id` fails to open even with `user_version=1`. Files with missing or outdated indexes still open, but opening a database does not add or rebuild its indexes. A ledger keeps the default categories it was set up with.
3. To rebuild, stop the instance and move the database and any `-wal` and `-shm` files aside together. Run the new `nest-admin` as the instance user with the [setup options below](#run-locally). Choose a start month at least one month back. On NixOS the default test user is `nest-test` and the path is `/var/lib/nest/test/nest.sqlite`.
4. Start the instance and reopen the app. Check the start month and balance. A fresh setup changes the ledger epoch: **review old requests instead of retrying them against the new ledger**. Only an update that keeps the ledger and epoch can resume outstanding requests.

## Build

```bash
nix develop
cmake -S . -B build -G Ninja
cmake --build build
ctest --test-dir build --output-on-failure
```

or `nix build .#nest`.

Neither command runs the page in Firefox. After the local CMake build, run `node --test test/browser/*.test.mjs` with Firefox on `PATH` (or set `FIREFOX` to its executable). The tests use disposable ledgers and the test programs in `build/`. To check the packaged page with those programs, set `NEST_WEB` to the absolute path of `result/share/nest/web`.

## Run locally

Only the static page and `/healthz` work without Cloudflare Access. For API access, replace the example team domain, application audience, origin and member email with your test configuration. There is no unauthenticated mode.

`nest-admin setup` creates the ledger, initial budget and audit record in one transaction. Skip it to set up the ledger on the first authenticated visit instead.

```bash
state=$(mktemp -d)
./build/nest-admin --db "$state/nest.sqlite" setup --start-month 2025-01 --budget 100000 --actor you@example.com
echo '{"you@example.com": "You"}' > "$state/members.json"
./build/nest-server --db "$state/nest.sqlite" --web-root web --port 8470 --health-port 9470 \
  --access-team-domain household.cloudflareaccess.com --access-audience 'TEST_AUD' --members "$state/members.json" \
  --public-origin https://nest.example.com
```

The server [verifies](doc/design.md#6-security) `Cf-Access-Jwt-Assertion` (RS256, this instance's audience, 60 s clock skew). A missing or invalid assertion returns 401, a verified non-member gets 403, and unavailable signing keys return 503. Keys are fetched on first use and cached.

## NixOS

The module gives each instance its own system user, state directory and hardened systemd service.

```nix
{
  imports = [nest.nixosModules.default];
  services.nest = {
    enable = true;
    access.teamDomain = "<team>.cloudflareaccess.com";
    users = { "a@example.com" = "A"; "b@example.com" = "B"; };
    instances.test = { port = 8471; healthPort = 9471; publicOrigin = "https://nest-test.example.com"; access.audience = "<test application AUD>"; };
  };
}
```

## License

The [MIT License](LICENSE) covers Nest's code and documentation, with one exception: the [brand artwork and design notes](asset/brand/README.md) and the app icons (`web/icon.svg` and `web/icon-*.png`) belong to YANG LI and are not licensed under MIT.

The [brand asset license](asset/brand/LICENSE.txt) lets you serve the unmodified assets with Nest and redistribute them with Nest or a derivative. Include that notice with any distribution containing them. Modifying the assets or reusing them separately requires written permission.

The Nix package lists both licenses because it ships the icons. The flake allows `nest` in its own package set. If you use the overlay with a separate Nixpkgs instance, add `"nest"` to its `config.allowUnfreePackages`.
