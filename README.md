<p align="center">
  <a href="asset/brand/README.md"><picture>
    <source media="(max-width: 700px)" srcset="asset/brand/NestForest.svg">
    <img src="asset/brand/NestForestWide.svg" width="100%" alt="Nest. We build. We share. We remember.">
  </picture></a>
</p>

<p align="center">
  <strong>A self-hosted household ledger for two.</strong><br>
  Record a purchase on your phone. See what’s left this month. Look back years later.
</p>

<p align="center">
  <a href="doc/screenshots/record.png"><img src="doc/screenshots/record.png" width="32%" alt="Record: a $12.80 purchase at the bakery, ready to save"></a>
  <a href="doc/screenshots/month.png"><img src="doc/screenshots/month.png" width="32%" alt="Month: $677.00 left in December, with a note about the first snow"></a>
  <a href="doc/screenshots/log.png"><img src="doc/screenshots/log.png" width="32%" alt="Log: a note from December 26, 2025 above the entries for December 26, 2026"></a>
</p>

You open the log to check yesterday’s groceries. **On this day** brings back a Ferris wheel ride from exactly a year ago. Next to the $21 fare, you’d written down what your child said at the top:

> “Look, the sea has lights too!”

The screenshots show a fictional household with a USD ledger and custom category names. Tap any screen to see it at full size.

> **Use synthetic data only.** [Real-phone trials and encrypted backups](doc/design.md#14-implementation-plan) are still pending. [Updating a test instance](#updating-a-test-instance) may require a fresh database.

## One budget, two phones

You share one monthly budget. Categories tell you where the money went, not how much you’re allowed to spend. Whatever’s left carries over. Spend $30 over budget and you start next month with $30 less.

- **Record.** Enter an amount, pick a category and confirm. The merchant is optional.
- **Month.** Check the balance, compare twelve months of spending, or open a category to see its merchants. Preview a budget change or make a one-off adjustment.
- **Log.** Browse by day, search across months, check possible duplicates, edit entries and restore deleted ones. Open the change history to see who changed what and when.

For a recurring bill, open a purchase in **Log** and tap **Monthly reminder**. The purchase needs a merchant and must be in the ledger currency. Leave the amount blank if it varies. Reminders never record payments automatically.

Nest follows your device’s language preferences, defaulting to Chinese if neither English nor Chinese is listed. The default categories have Chinese names; you can rename them for both of you. Swiping between views keeps your draft. Changing the language in the **⋯** menu at the top right reloads the page. Nest asks before discarding drafts and blocks the switch if this page holds the only copy of an unsynced entry.

You need a connection to open Nest. If you lose the signal, Nest queues entries on this device and retries while the app is open and online. Retrying the same request won’t record it twice. **If Nest warns that entries are stored only on this page, don’t close or reload it until they sync.** If needed, sign back in as the original member in another tab.

## Choose your currency

Choose **USD, EUR, GBP, JPY or CNY** when you [set up the ledger](doc/screenshots/setup.png). That choice is permanent: both phones use it for budgets, bills, balances and reports.

Paying in another currency? Choose its code beside the amount. When a rate is available, the [Record button shows the original amount and an estimate](doc/screenshots/foreign.png). Tap **⇌** to switch back. New entries return to the ledger currency the next day. An unfinished entry keeps its currency.

Nest keeps the original amount and fixes the conversion when it saves the entry. It uses an [ECB reference rate](doc/design.md#76-foreign-currency-entries) from the spending date or up to seven days earlier. If no usable rate is available, the entry waits even if you’re online. Keep Nest open so it can retry. In the screenshot, €12.80 counts as $14.08 against the budget at an example rate of $1.10 per euro.

## Family memories

*First snow. We kept a snowball in the cabin freezer.*

In **Month**, either of you can write or edit a shared note. A dot marks the month on the chart. Search for a word like *snowball* to find it again, or open **Month in review**.

**⋯ → Year in review** puts notes, events and spending on one timeline. You can turn off **On this day** for this device at the bottom of that view.

For a trip or a move, open **⋯ → Life events → New event**. Link unassigned entries by month within the event dates. For an advance booking or a later refund, edit the individual entry instead. Each entry can belong to one event without changing its category or the balance.

Tap **Record into this event on this device** to link new purchases automatically. Both today and the spending date must fall within the event. Monthly reminders don’t use this setting. Tap the banner while entering a purchase to skip just that one, or on an empty form to stop linking. A purchase queued offline keeps the event you chose.

You need to be online to save notes and events. Both members can read them, including earlier versions in the change history.

## Build and test

The C++26 server uses Crow and serializes transactions on a single SQLite connection. Each ledger change and its audit record commit together. The web app needs no JavaScript build step.

On x86-64 or Arm64 Linux with Nix flakes enabled, run `nix build .#nest` to build the package with GCC 16.2.0 and run CTest. To work from a local build instead:

```bash
nix develop
cmake -S . -B build -G Ninja
cmake --build build
ctest --test-dir build --output-on-failure
```

To try the parallel Bazel build, use its own development shell instead. It supplies Bazel 9.2.0 and the same GCC and C++ dependencies as the CMake build. The first build needs network access for Bazel modules. The default Nix package and NixOS module still use CMake.

```bash
nix develop .#bazel
bazel build //:nest-server //:nest-admin
bazel test //...
```

The Bazel programs are in `bazel-bin/`. The four test targets cover the C++ cases (`//:core_tests`, `//:app_tests`), CLI integration (`//:cli`) and Node suites (`//:web_tests`).

The CLI suite uses disposable SQLite files. On a busy disk, a slow flush can exceed the HTTP or startup deadline. The suite uses a nonempty `TEST_TMPDIR` first. Otherwise it tries `/dev/shm` if at least 16 MiB is free, then falls back to Python’s default temporary directory. Bazel sets `TEST_TMPDIR` itself. To choose a private scratch directory on tmpfs or exercise a specific disk, run `TEST_TMPDIR=/path/to/scratch ctest --test-dir build -R integration.cli --output-on-failure` or `bazel test --test_tmpdir=/path/to/scratch --nocache_test_results //:cli`.

For Clang 23.1.3, use `nix develop .#clang` for CMake or `nix develop .#bazel-clang` for Bazel. Both use the same libstdc++ as GCC. Start each shell outside the others. CMake caches the compiler: use a separate directory such as `build/clang` instead of `build` when switching compilers, or configure with `cmake --fresh`.

On x86-64 Linux, run the toolchain’s default LLVM checks and all [aobus-tidy](https://github.com/czrocklee/aobus-tidy) checks from outside the other shells:

```bash
nix develop .#lint -c bazel test //:lint --keep_going --jobs=4
```

The first run fetches and builds the pinned plugin. `//:lint` treats warnings as errors and applies the same checks to production and test code, including headers. `--keep_going` checks the remaining files after a failure. Neither `bazel test //...` nor the Nix packages run `//:lint`.

Firefox tests run separately, using disposable ledgers and no Cloudflare account. Put Firefox on `PATH` or set `FIREFOX` to its executable. For reproducible wide-font refund tests, make DejaVu Sans available to Firefox. Otherwise Firefox uses Verdana or the default sans-serif, which may be too narrow to reveal when the amount shrinks below the minimum size.

Run the command for your local build:

```bash
# After CMake
node --test test/browser/*.test.mjs

# After bazel test //...
NEST_BUILD="$PWD/bazel-bin" node --test test/browser/*.test.mjs
```

If you chose a different CMake build directory, set `NEST_BUILD` to its absolute path. To test the packaged page with either set of programs, set `NEST_WEB` to the absolute path of `result/share/nest/web`.

The [design](doc/design.md) explains [balance calculations](doc/design.md#8-budget-and-carry-over-semantics), the [REST API](doc/design.md#9-rest-api) and how `requestId` lets you [retry or abandon a pending request](doc/design.md#101-entry-and-the-entries-that-wait).

### Offline Bazel package

On x86-64 or Arm64 Linux, prepare the build inputs while online, then build in the Nix sandbox:

```bash
nix develop .#nest-bazel -c true
nix build --offline .#nest-bazel
```

The first command prepares the fixed-output Bazel dependencies as well as the compiler, SDKs and test tools. The second runs the four Bazel test targets and repeats the CLI checks against the installed programs and page. Add `--rebuild` to the second command to rerun them if the package is already in the store.

See the [Nix build notes](doc/design.md#13-nix--deployment) to supply local archives or refresh a platform’s vendor hash.

## Run locally

**Cloudflare Access is required for the API.** Without it you can load the static page and check `/healthz`, but you can’t use the ledger. There’s no unauthenticated mode. In the [Tunnel deployment](doc/design.md#5-architecture-and-deployment-topology), the database lives on your server and HTTPS terminates at Cloudflare, so Cloudflare can see the traffic.

The commands below use the CMake build. For Bazel, replace `./build/` with `./bazel-bin/`. For either Nix package, use `./result/bin/` and `--web-root ./result/share/nest/web`.

Replace the example team domain, application audience, public origin and member emails with your test configuration. Set `--time-zone` on both `nest-admin` and `nest-server` to your household’s IANA time zone (default `Asia/Tokyo`). It determines when days and months change on both phones, regardless of currency or device settings.

`nest-admin setup` creates the ledger, initial budget and audit record in one transaction. **The CLI and API take integer minor units**: `--currency USD --budget 150000` means $1,500.00. Use whole units for JPY and hundredths for the other four currencies. The CLI defaults to JPY if you omit `--currency`. The confirmation shows the ledger status, start month, monthly budget in major units (`USD 1500.00` here) and epoch. Check the currency and amount before recording entries. Skip the `nest-admin` command to choose the currency and budget in the app on the first authenticated visit instead.

```bash
state=$(mktemp -d)
echo '{"a@example.com": "A", "b@example.com": "B"}' > "$state/members.json"
./build/nest-admin --db "$state/nest.sqlite" --time-zone Etc/UTC setup \
  --start-month 2025-01 --currency USD --budget 150000 --actor a@example.com
./build/nest-server --db "$state/nest.sqlite" --web-root web --time-zone Etc/UTC \
  --port 8470 --health-port 9470 --members "$state/members.json" \
  --access-team-domain household.cloudflareaccess.com --access-audience 'TEST_AUD' \
  --public-origin https://nest.example.com
```

Both listeners bind only to `127.0.0.1`. Check `http://127.0.0.1:9470/healthz` for HTTP 200. Route the tunnel to `http://127.0.0.1:8470`, never to the health port. Startup fails if either port, the schema or the web root is unusable.

The server [verifies](doc/design.md#6-security) `Cf-Access-Jwt-Assertion` (RS256, this instance’s audience, 60 seconds of clock skew). A missing or invalid assertion returns 401, a verified non-member gets 403, and unavailable signing keys return 503.

Allow outbound HTTPS to your Access team domain for signing keys (cached after first use) and to `api.frankfurter.dev` for foreign exchange rates. Rate requests include the currency pair and spending date, not the amount, merchant or member.

If a phone shows no home screen icon, [allow unauthenticated icon requests](doc/design.md#13-nix--deployment) in Access **only** for `/icon-180.png`, `/icon-192.png` and `/icon-512.png`.

## NixOS

Add `inputs.nest.url = "github:czrocklee/nest";` to your flake. With `nest` in scope, import the [module](nix/module.nix) and set the Access values for your test application. All local users can read member emails and display names in the Nix store.

```nix
{
  imports = [nest.nixosModules.default];
  services.nest = {
    enable = true;
    timeZone = "Etc/UTC";
    access.teamDomain = "<team>.cloudflareaccess.com";
    users = { "a@example.com" = "A"; "b@example.com" = "B"; };
    instances.test = {
      port = 8471;
      healthPort = 9471;
      publicOrigin = "https://nest-test.example.com";
      access.audience = "<test application AUD>";
    };
  };
}
```

Each instance gets its own system user, state directory and hardened systemd service. Give each one distinct ports and its own Access application. [Configure the tunnel and DNS separately](doc/design.md#13-nix--deployment).

## Updating a test instance

1. **On both members’ devices**, save or copy drafts, wait for pending entries to sync and check any changes awaiting confirmation. Then close every Nest tab and installed app window so old and new pages don’t share device storage.
2. Stop the instance and install the new server, web app and `nest-admin`. Choose one path below.

**Keep a compatible ledger.** Start the instance with the existing database. Don’t run setup. The ledger keeps its categories and epoch, so pending requests can resume. Reopening the database won’t create or update indexes or triggers.

**Replace an outdated test ledger.** Pre-release builds change schema v1 in place. Even with `user_version=1`, a database missing `ledger.base_currency`, `month_memory`, `life_event` or `expense.event_id` won’t open. If you see `database does not match schema 1`, first check that you’re using the right database and that it contains only test data.

With the instance stopped, move the database and any `-wal` and `-shm` files aside together. Run the new `nest-admin` as the instance user with the [setup options above](#run-locally) and a start month at least one month back. On NixOS the default test user is `nest-test` and the database is `/var/lib/nest/test/nest.sqlite`. Start the instance. A fresh ledger has a new epoch: **review any old requests instead of retrying them against it**.

In either case, reopen Nest and check the start month, currency and balance.

## License

The [MIT License](LICENSE) covers Nest’s code and documentation, with one exception: the [brand artwork, taglines and design notes](asset/brand/README.md) and the app icons (`web/icon.svg` and `web/icon-*.png`) belong to YANG LI and are not licensed under MIT.

The [brand asset license](asset/brand/LICENSE.txt) lets you serve the unmodified assets with Nest and redistribute them with Nest or a derivative. Include that notice with any distribution containing them. You need written permission to modify the assets, reuse them separately or use them as another product’s name, logo or trade dress. Don’t imply endorsement or affiliation.

The Nix package lists both licenses because it ships the icons. The flake allows `nest` in its own package set. If you use the overlay with a separate Nixpkgs instance, add `"nest"` to its `config.allowUnfreePackages`.

<p align="center">
  <a href="asset/brand/README.md"><img src="asset/brand/NestScroll.svg" width="380" alt="Nest · 同棲一枝，共記四時。"></a>
</p>
