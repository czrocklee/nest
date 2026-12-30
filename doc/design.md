# Nest — Household Ledger: Design and Implementation Plan

> Status: M0 through M2 and M4 are implemented. The M4 phone trial and M3 (backup, restore and release) are pending. **Use synthetic data only** until the pre-launch checks pass (§15).
> Date: 2026-12-22
> Domains, members and merchants are examples. Currency and time zone settings describe the software, not where it is deployed.
> The page speaks Chinese and English (§10.2, *Language*). UI strings quoted below need not be its exact words.

---

## 1. Motivation

- Two people (members A and B) want one **shared** record of everyday spending, mostly entered on a phone on the spot.
- **A total budget is set per month**; the month's spending draws it down and the remainder (including overspending) carries into the next month. The aims:
  - **Audit**: who recorded or changed each entry, and what changed, is traceable;
  - **Visibility**: at any time, how much is left this month and where the money went.
- Existing tools (Actual's Envelope and Tracking modes both budget per category; Firefly III is heavy; ezBookkeeping's budgets are weak) all need workarounds. Building our own is justified only because the requirements are small, can match the members' habits, and fit a NixOS/Cloudflare setup. The phone trial (§14, M4) uses a notes app as the baseline. Launch requires both members to accept the finished page on their phones (§§14–15).

## 2. Goals / Non-goals

### Goals
1. With the page ready, from the first digit, category or merchant tapped until the phone has the entry (§10.1), **median ≤ 3 seconds**, measured on real phones (§14).
2. One monthly total budget; remainders and overspending carry over continuously.
3. Month shows the amount available, spent and remaining. No allowance per day: it reads as a warning every time.
4. Every entry records who made it; every business command writes one audit record in the same transaction. Expenses and refunds are soft-deleted and can be restored. Deleted adjustments and life events cannot (§§7.7, 7.9).
5. Reports: spending by category, month-to-date versus available, 12-month trend.
6. Self-hosted on NixOS, reachable through Cloudflare Tunnel + Access.
7. Before real use, demonstrate that **the ledger can be restored from cloud snapshots even if the host is lost** (§12).

### Non-goals (MVP)
Income, multiple accounts or double-entry bookkeeping; per-category budgets; changing the ledger currency after setup or keeping separate balances per currency (foreign payments are converted, §7.6); bank or payment sync; native apps; opening the page without a network (one that is open keeps what is recorded, §10.1); live push; multiple households.

## 3. Decision record

| # | Decision | Rationale |
|---|---|---|
| D1 | Build our own; compare entry speed with a notes app and require both members' approval in the M4 phone trial before launch | Existing tools all use per-category budget semantics |
| D2 | Named **Nest**; production `nest.example.com`, test `nest-test.example.com` | — |
| D3 | One total budget; change points persist; negative carry-over; refunds booked on the day received | Product rules P1–P5 (§8.1) |
| D4 | Categories describe "where it was spent"; one purchase is never split | Under a total budget, categories are only for insight |
| D5 | C++ backend (Crow + glaze + SQLiteCpp + jwt-cpp + cpp-httplib) | A thin backend using existing libraries |
| D6 | Bazel + Nix flake | One build for local development, the offline package and the NixOS module |
| D7 | SQLite, one connection, each request's transaction serialized | Two-person scale; simplest correct choice |
| D8 | Self-host the ledger | The database stays on the server; HTTPS terminates at Cloudflare's edge, so traffic is visible to Cloudflare |
| D9 | Cloudflare Tunnel (**locally managed**) + Access (email OTP) | No inbound port; routing is declared in Nix |
| D10 | Plain JS + hand-written SVG; no bundler, no CDN | Fewest dependencies |
| D11 | Use a common C++ style (§11) | Consistent naming and error handling |
| D12 | Build on the target host from a public flake input | No deploy key needed; keep member emails, AUD and credentials in private deployment configuration |
| D13 | Planned backups (M3): Online Backup → age encryption → rclone to Google Drive | Off-site; the server holds only the public key |
| D14 | `ledger.epoch`: created at setup and changed on restore; every subsequent write carries and checks it | A restore makes IDs, versions and revisions reappear; old pages must not write to the restored data |
| D15 | Choose one immutable base currency at setup. Convert foreign payments at the spending date's ECB reference rate and keep the original amount and rate | Budgets and balances share one unit; the conversion is an estimate, not a reconciliation of card fees |
| D16 | Requests that write or settle an entry name the member the page acts for (`X-Nest-Member`); the server refuses a mismatch | Only the server sees the identity a request is actually sent with; a browser that changed member must not record under the wrong name |
| D17 | Choosing a category and recording are separate taps | One more tap, but an unfinished entry cannot be recorded by accident |

## 4. Categories and merchants

New databases start with [Chinese category names](../lib/Migration.cpp) in both UI languages. Members can change names and icons for the whole ledger. In seed order, the English meanings are: 🛒 Groceries and daily goods, 🏪 Convenience stores, 🍜 Dining out, 🚃 Transport, 🏫 School, 🎨 Classes, 🎒 Kids, 🏥 Medical, 💡 Utilities and phone, 📺 Subscriptions, 👕 Clothes, 🛋️ Appliances and furniture, 🎡 Leisure, 🧳 Travel, 🎁 Gifts, ☂️ Insurance, 🏡 Taxes and fees, 💴 Pocket cash, 📌 Other. They overlap, so there are rules:

- **First what the money was spent for, then where.** There is none for online shopping, which is a way to buy and not a purpose. Convenience stores are the one exception, since what is bought there is rarely worth telling apart.
- What is used up is Groceries and daily goods, what lasts is Appliances and furniture.
- A toy purchase goes under Kids, a clinic visit under Medical, tuition under School and optional lessons under Classes. The last two stay apart, because one is a must and the other a choice.
- Travel is what has at least one night away, with its tickets; a commute or a day out is Transport and Leisure.
- Presents, treating others and what it costs to send something are Gifts.
- **Stored value is recorded once, when it is topped up, never when it is spent**: a transport card, cash from the machine (Pocket cash), a gift card that pays for subscriptions (Subscriptions, with the shop as the merchant).
- What is withheld from a salary is not recorded. Housing is outside the budget; tuition is inside.

Categories are flat. The second level is the merchant (Groceries + the supermarket, School + the school, Travel + the hotel): reports open a category into its merchants. There are no tags: they would cost a tap for every entry. A category that proves too coarse is split into another flat one.

- Every expense **stores its own category and merchant**, and nothing else does: the merchants a category offers are those of its entries. A merchant can belong to several categories (a railway to Transport and Travel), so **the category is chosen first and offers its merchants; a merchant never chooses a category**.
- Offered are all merchants of the category, the latest first, without usage counts. Deleting or changing an entry changes what is offered.
- **Categories are added and changed, never removed**: two people with some twenty categories have no need for it, and one added by mistake can be renamed and used for something else.

## 5. Architecture and deployment topology

```
Phone PWA
   │ HTTPS (terminated at Cloudflare's edge)
   ▼
Cloudflare Access: the two members' emails only (OTP), 30-day session
   │ injects Cf-Access-Jwt-Assertion
   ▼
Cloudflare Tunnel (the host connects out; no inbound port)
   ▼
Host: cloudflared (local configuration generated by NixOS)
       nest.example.com      → http://127.0.0.1:8470   nest-prod.service  (/var/lib/nest/prod)
       nest-test.example.com → http://127.0.0.1:8471   nest-test.service  (/var/lib/nest/test)
       anything else          → http_status:404
     Health checks: 127.0.0.1:9470 / 9471 (separate listeners, not in the ingress)
```

- **Locally managed tunnel**: routes are defined only in NixOS `services.cloudflared.tunnels.<id>.ingress` (the pinned nixpkgs module generates per-hostname rules plus a fallback and runs `tunnel --config=… run` with `credentials.json`). No Public Hostname is configured in the dashboard. DNS records point at the tunnel separately (proxied CNAME → `<tunnel-id>.cfargotunnel.com`).
- **Publishing order**: the Access application and policy first, then the DNS record.
- The tunnel needs no changes to existing services or inbound firewall rules.
- Test and production: same binary, separate ports, separate data directories, separate Access applications (different AUD) and, in M3, separate backup prefixes.

## 6. Security

1. **Edge**: Cloudflare Access stops unauthenticated requests.
2. **Backend JWT verification** (trusting no source):
   - `Cf-Access-Jwt-Assertion`, RS256 only; checks `iss`, `aud` (each instance's own AUD), and `exp`/`nbf` with 60 seconds of skew. `exp` is required.
   - Keys from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`: cached for 1 hour; an unknown `kid` triggers a refresh; fetch attempts are at least a minute apart, which also merges concurrent refreshes; a failed refresh keeps the unexpired cache, and a cache older than 24 hours is unusable; with no trusted key → 503, never a downgrade. Keys are fetched on first use, so startup never waits on the network.
   - The `email` claim must be on the local whitelist (email → display name), otherwise 403.
3. **No identity bypass**: shipped binaries have no development identity option, and the server refuses to start without the Access options. The tests use separate executables (`nest-test-server`, `nest-test-access`) that read the signing keys from a local file but verify assertions the same way; they are built only with the tests and never installed.
4. **Cross-site writes**: only `Content-Type: application/json` is accepted; if an `Origin` header is present it must **equal the instance's configured full origin** (for example `https://nest-test.example.com`, as a browser serializes it: lowercase, without the default port; server option `--public-origin`, module option `publicOrigin`; both required); otherwise 403 `origin_mismatch`.
5. **Caching**: `/api/*` responses carry `Cache-Control: no-store`.
6. **API and the Access session**: every frontend API request sends `X-Requested-With: XMLHttpRequest`. Without a session, Access then answers 401 with an HTML body instead of a login redirect. Verify the same behavior on actual session expiry before launch (§15).
7. **systemd hardening**: one static system user per instance, `nest-prod` / `nest-test` (see §12), `StateDirectory`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `NoNewPrivileges`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`. **Listening on loopback only is the hard requirement.** The service needs outbound HTTPS for Access signing keys and foreign exchange quotes (§7.6), so `IPAddressDeny` is not used. Verify both under the deployed policy.
8. **Separate concern**: the deployment host's firewall is reviewed and hardened separately, outside Nest's scope. `cloudflared` initiates the tunnel connection. Nest listens only on loopback and does not rely on host inbound rules.

## 7. Data model (SQLite, `STRICT`)

Setup fixes the ledger's `baseCurrency`: one of the ISO codes `JPY` (default when omitted), `CNY`, `USD`, `EUR` or `GBP`. Stored and API amounts are integers in the corresponding currency's minor units: 1 per major unit for JPY, 100 for the other four. Budgets, adjustments, bills, stored expense amounts, balances and reports use the base currency. An expense can be paid in any of the five (§7.6).

Timestamps are UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SSZ`). Dates and months follow the server's configured `timeZone` (default `Asia/Tokyo`). The browser uses that zone for calendar days, not the device zone. Neither currency nor UI language selects the time zone.

### 7.1 Ranges
| Quantity | Range |
|---|---|
| Expense `amount` | `-10,000,000 ≤ amount ≤ 10,000,000`, `≠ 0` (negative = refund) |
| Monthly budget | `0 ≤ amount ≤ 100,000,000` |
| Adjustment | `-100,000,000 ≤ amount ≤ 100,000,000`, `≠ 0` |
| Foreign `original_amount` | Nonzero, up to 10,000,000 minor units in either direction for JPY or 50,000,000 for any other payment currency; the converted `amount` must also satisfy the expense range (§7.6) |
| Amount of a monthly bill | `1 ≤ amount ≤ 10,000,000`, or none (§7.8) |
| Arithmetic | `int64`. JSON/JS `Number` stays exact only while cumulative absolute values are < 2^53: this is a **real-world scale assumption** (two people), not a guarantee derived from the per-entry limit; the server range-checks cumulative results and returns 500 with a log entry when out of range |

### 7.2 DDL

Migration flow in §7.5: connection-level PRAGMAs are set outside the transaction; the DDL below runs in **one transaction**, with `user_version` set **last** in that transaction.

```sql
CREATE TABLE ledger (                         -- single row: setup + budget revision
  id              INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  start_month     TEXT    NOT NULL CHECK (start_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  base_currency   TEXT    NOT NULL CHECK (base_currency IN ('JPY', 'CNY', 'USD', 'EUR', 'GBP')),
  budget_revision INTEGER NOT NULL DEFAULT 1,
  epoch           TEXT    NOT NULL,             -- random UUID: generated at setup, changed only by a restore
  restored_from   TEXT,                         -- nullable: snapshotId of the latest restore
  restored_at     TEXT,                         -- nullable
  created_by      TEXT    NOT NULL,
  created_at      TEXT    NOT NULL
) STRICT;

CREATE TABLE budget_change (                  -- change point: applies from this month on; month is immutable
  effective_month TEXT    NOT NULL PRIMARY KEY CHECK (effective_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  amount          INTEGER NOT NULL CHECK (amount BETWEEN 0 AND 100000000),
  set_by          TEXT    NOT NULL,
  set_at          TEXT    NOT NULL
) STRICT;

CREATE TABLE category (
  id          INTEGER NOT NULL PRIMARY KEY,
  request_id  TEXT    UNIQUE,                 -- NULL for the default ones
  name        TEXT    NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 32),
  icon        TEXT    NOT NULL CHECK (length(icon) BETWEEN 1 AND 16),
  sort_order  INTEGER NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
) STRICT;

CREATE TABLE month_memory (
  month   TEXT    NOT NULL PRIMARY KEY CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  text    TEXT    NOT NULL CHECK (length(text) <= 500),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
) STRICT;

CREATE TABLE life_event (
  id         TEXT    NOT NULL PRIMARY KEY CHECK (id GLOB '????????-????-????-????-????????????'
                     AND length(replace(id, '-', '')) = 32 AND id NOT GLOB '*[^0-9a-f-]*'),
  title      TEXT    NOT NULL CHECK (length(title) BETWEEN 1 AND 64),
  note       TEXT    NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  starts_on  TEXT    NOT NULL CHECK (starts_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  ends_on    TEXT    NOT NULL CHECK (ends_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  version    INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  deleted_at TEXT,
  CHECK (starts_on <= ends_on)
) STRICT;

CREATE TABLE expense (
  id           INTEGER NOT NULL PRIMARY KEY,
  request_id   TEXT    NOT NULL UNIQUE,       -- client UUID, idempotency key
  request_hash TEXT    NOT NULL,              -- SHA-256 of canonical form v1 (§7.3)
  amount       INTEGER NOT NULL CHECK (amount <> 0 AND amount BETWEEN -10000000 AND 10000000),  -- base currency
  currency     TEXT    NOT NULL CHECK (currency IN ('JPY', 'CNY', 'USD', 'EUR', 'GBP')),  -- as entered
  original_amount INTEGER CHECK (original_amount <> 0 AND original_amount BETWEEN -50000000 AND 50000000
                                 AND (currency <> 'JPY' OR original_amount BETWEEN -10000000 AND 10000000)),
  rate_micro   INTEGER CHECK (rate_micro BETWEEN 1 AND 1000000000),  -- base per payment major unit × 1,000,000
  rate_date    TEXT    CHECK (rate_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),  -- ECB date of that rate
  category_id  INTEGER NOT NULL REFERENCES category(id),
  event_id     TEXT    REFERENCES life_event(id),
  merchant     TEXT    CHECK (merchant IS NULL OR length(merchant) BETWEEN 1 AND 64),  -- no merchant = NULL, never ''
  note         TEXT    NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  spent_on     TEXT    NOT NULL CHECK (spent_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  version      INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by   TEXT    NOT NULL,
  created_at   TEXT    NOT NULL,
  updated_by   TEXT    NOT NULL,              -- last member to change it; equals created_by on creation
  updated_at   TEXT    NOT NULL,
  deleted_at   TEXT,                          -- nullable; soft delete
  CHECK ((original_amount IS NULL) = (rate_micro IS NULL)
         AND (rate_micro IS NULL) = (rate_date IS NULL)),
  CHECK (original_amount IS NULL OR (original_amount > 0) = (amount > 0))
) STRICT;
CREATE TRIGGER expense_currency_insert BEFORE INSERT ON expense
WHEN (NEW.currency = (SELECT base_currency FROM ledger)) IS NOT (NEW.original_amount IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'expense conversion does not match the ledger currency');
END;
CREATE TRIGGER expense_currency_update BEFORE UPDATE OF currency, original_amount ON expense
WHEN (NEW.currency = (SELECT base_currency FROM ledger)) IS NOT (NEW.original_amount IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'expense conversion does not match the ledger currency');
END;
CREATE INDEX expense_spent_on ON expense(spent_on, id, amount) WHERE deleted_at IS NULL;
CREATE INDEX expense_created ON expense(created_at) WHERE deleted_at IS NULL;
CREATE INDEX expense_rate ON expense(currency, rate_date DESC, updated_at DESC) WHERE rate_date IS NOT NULL;
CREATE INDEX expense_event ON expense(event_id, amount)
  WHERE event_id IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX expense_merchant ON expense(category_id, merchant COLLATE NOCASE)
  WHERE merchant IS NOT NULL AND deleted_at IS NULL;

CREATE TABLE adjustment (                     -- money put in or taken out beside the budget (§7.7)
  id         INTEGER NOT NULL PRIMARY KEY,
  request_id TEXT    NOT NULL UNIQUE,         -- client UUID, idempotency key
  amount     INTEGER NOT NULL CHECK (amount <> 0 AND amount BETWEEN -100000000 AND 100000000),
  reason     TEXT    NOT NULL CHECK (length(reason) BETWEEN 1 AND 64),
  made_on    TEXT    NOT NULL CHECK (made_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  version    INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by TEXT    NOT NULL,
  created_at TEXT    NOT NULL,
  updated_by TEXT    NOT NULL,
  updated_at TEXT    NOT NULL,
  deleted_at TEXT                             -- nullable; soft delete, so a late request never adds it again
) STRICT;

CREATE TABLE bill (                           -- what comes every month (§7.8)
  id            INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,  -- bills are really deleted; an old page must not hit a new one
  category_id   INTEGER NOT NULL REFERENCES category(id),
  merchant      TEXT    NOT NULL COLLATE NOCASE CHECK (length(merchant) BETWEEN 1 AND 64),
  amount        INTEGER CHECK (amount BETWEEN 1 AND 10000000),  -- nullable: it differs each month
  skipped_month TEXT    CHECK (skipped_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  UNIQUE (category_id, merchant)
) STRICT;

CREATE TABLE abandoned_request (              -- request IDs closed without an expense (§7.3)
  request_id   TEXT NOT NULL PRIMARY KEY,
  actor        TEXT NOT NULL,
  abandoned_at TEXT NOT NULL
) STRICT;

CREATE TABLE audit_log (                      -- one row per business command
  id          INTEGER NOT NULL PRIMARY KEY,
  at          TEXT    NOT NULL,
  actor       TEXT    NOT NULL,
  command     TEXT    NOT NULL CHECK (command IN (
                'ledger.setup', 'ledger.restore',
                'budget.put', 'budget.delete',
                'expense.create', 'expense.abandon', 'expense.update', 'expense.delete', 'expense.restore',
                'category.create', 'category.update',
                'adjustment.create', 'adjustment.update', 'adjustment.delete',
                'bill.put', 'bill.delete',
                'memory.put', 'event.put', 'event.delete', 'event.assign')),
  entity_id   TEXT    NOT NULL,
  before_json TEXT,
  after_json  TEXT,
  extra_json  TEXT                            -- side effects: budget revision before/after
) STRICT;
CREATE INDEX audit_expense_created ON audit_log(at, after_json ->> 'categoryId')
  WHERE command = 'expense.create' AND after_json ->> 'amount' > 0;

PRAGMA user_version = 1;                       -- last statement in the same transaction
```

**Storage does not do all validation**: `STRICT` rejects `1.5` and NULL, but the string `'100'` is losslessly converted to an integer and `2027-02-30` passes the `GLOB`. The API layer therefore owns strict JSON types (an amount must be a JSON integer; a numeric string → 400), calendar validity (`std::chrono::year_month_day::ok()`), and fixed formats.

### 7.3 Idempotency and concurrency control

**Creating an expense (`expense.create`)**, in order:
1. Authenticate (JWT + whitelist), then check the **member** and the origin (§6 item 4). `X-Nest-Member` must name the authenticated member, otherwise 409 `member_mismatch` with nothing read or written (see *Acting member* below).
2. Parse and run **format-only validation** (types, ranges, calendar, a well-formed `X-Nest-Epoch`). Apply rules that depend on the ledger's base currency only for a matching epoch. A replacement ledger cannot tell whether the payment was foreign in the original ledger.
3. **Epoch**: with no ledger, 409 `ledger_not_initialized`; otherwise `X-Nest-Epoch` must equal `ledger.epoch`, or 409 `ledger_restored`. This comes before any replay answer, so a page from before a restore never gets a request confirmed by the restored database and always goes through human review (§10.1).
4. Compare `request_hash`, the SHA-256 of **canonical form v1**: the fields `nest.expense.v1`, actor, payment currency (the base if omitted), amount as entered, categoryId, merchant (empty when there is none), note and spentOn, in this order, each written as `<byte length>:<UTF-8 bytes>,`. Append `billId` if present (§7.8), then, only for an event link, the literal `eventId` and its UUID. Each appended field uses the same format. An entry without either appends nothing. The hash is stored, so this format never changes once real entries exist; a new one gets a new first field. It uses the resolved currency but no exchange rate and is computed before the transaction, so the lock is held for less time.
5. Look up `request_id`:
   - abandoned (see *Abandoning a waiting entry* below) → nothing written: 409 `request_abandoned` when this actor abandoned it, 409 `request_id_conflict` when another did.
   - exists with the same hash → **replay**: 200 with the original entry's **current state** (`id`, `version`, `spentOn`, `deletedAt`, `modified: version>1`). The replay itself writes **zero rows, zero audit, zero side effects**: it does not undelete or revert edits, and it does not re-check creation-only conditions such as a date still in range.
   - exists with a different hash (including a different actor) → 409 `request_id_conflict`.
   - absent → step 6.
6. Check the creation conditions (ledger initialized and started, `spent_on` within P5, category exists, any `eventId` names a live event, any `billId` still due for that month) and convert any foreign payment (§7.6); a failure is answered without writing anything. Otherwise insert the expense, write the audit record → 201.

Steps 3 to 6 are one transaction. The server looks up a foreign payment’s rate **before** the transaction because it may need to contact another server. It reports a lookup failure only if it reaches step 6 and needs the rate (§7.6). No rate is looked up for a `requestId` already stored or abandoned.

**Acting member**: every write request carries `X-Nest-Member`, the email the page was loaded for (`/api/me`); emails compare as on the whitelist. The JWT alone decides who the actor is; the header only lets the server refuse. Without it, a page left open while another member signs in on the same browser would resend an entry that never reached the server, and it would be recorded under the wrong name: the request hash cannot catch this, because nothing is stored to compare with.

**Conflict reply**: every 409 `request_id_conflict` carries the current state of what the `requestId` names, under the field of its resource: for an expense `expense`, the entry stored under this `request_id`, or `null` when there is none because another member abandoned it; for a category `categories`, every category (as all category writes answer); for an adjustment `adjustment`, the one stored under it.

**Order of checks on a write**: Access, then the member, origin and epoch headers, and only then the body or query is parsed (400) and the database is consulted. Nest does not parse the body of a request from the wrong page or site. The JSON decoder rejects bodies larger than 16 KiB. Crow buffers the body before invoking the handler, so this is not a transport limit. Enforce any upload limit at ingress.

**Header errors**: a missing or empty `X-Nest-Member`, or an `X-Nest-Epoch` that is missing or not a canonical UUID, is 400 `invalid_input`. Setup (`POST /api/ledger`) carries the member but no epoch.

**Abandoning a waiting entry** (`POST /api/expenses/by-request/{requestId}/abandon`, with `X-Nest-Epoch` and `X-Nest-Member`): the only way to give up or correct an entry that has been sent, since a send without an answer may still land. In one transaction, in this order: the epoch check (409 `ledger_restored` with the refusing ledger's `epoch` from that transaction); if an expense or an abandonment with this `request_id` belongs to another actor, 409 `request_id_conflict`; if this actor's expense exists, answer 200 `{status: "stored", expense}` and write nothing; if this actor already abandoned it, answer 200 `{status: "abandoned"}`; otherwise insert into `abandoned_request`, write an `expense.abandon` audit record and answer 200 `{status: "abandoned"}`. Creation checks `abandoned_request` in its transaction (step 5), so a late original either landed before the abandon (which then reports it) or is refused after it. Time never settles an unknown send: a proxy timeout bounds waiting for a response, not whether SQLite committed.

**Update / delete / restore an expense**: the request carries `version`, and the current state is checked too (update and delete require not deleted; restore requires deleted). An **updated** `spent_on` must also satisfy P5. Version and state are read in the same `BEGIN IMMEDIATE` transaction that writes, so no other writer comes between; a difference → 409 `version_conflict` (with the current entry). Success increments `version` and sets `updated_by`/`updated_at` (shown only in the audit view, not in the entry list).

**Categories**: per-row `version`, as above; an update replaces name and icon together. A name is unique among all categories (409 `category_name_taken`). Adding one carries a `requestId`: the same request again adds nothing, also when the category was renamed and its old name is free; if what it added is no longer as this request wants it, 409 `request_id_conflict`. A new category comes last; the order cannot be changed yet. The checks come in this order: epoch, `requestId` or category exists, version, name. The API limits the length of an icon; that it is one symbol is checked by the page alone, for its layout.

**Budget change points**: all change points share `ledger.budget_revision`.
- `GET /api/budget-changes` returns `{revision, changes[]}`. The budget dialog sends the epoch it opened under so it never reads a replacement ledger's amounts in the old currency.
- `PUT` / `DELETE` must carry `expectedRevision` (required). It is compared with `ledger.budget_revision` in the same `BEGIN IMMEDIATE` transaction that writes; a difference → 409 `budget_revision_conflict` (with the latest list); otherwise apply the change, increment the revision and write the audit record. So sending the same change again never applies it twice.
- The checks come in this order: epoch, revision, whether the ledger allows the change, `expectedAsOfMonth`. Use the local month after taking the SQLite write lock: waiting for another writer can outlast the preview. The budget of a ledger that has not started can be changed too.
- So "B deletes and recreates" and "B inserts an adjacent change point" both invalidate A's old form.
- A change point's month is immutable and there is no "move"; changing the effective month = delete + add, each checking the revision.

**Restore epoch**: after setup, **every write request** (including the budget preview) must carry `X-Nest-Epoch`. A write first compares it with `ledger.epoch` in the same transaction; a mismatch → 409 `ledger_restored` and nothing is written; `GET /api/ledger` supplies the current epoch. Restore details are planned for M3. The frontend must not retry an old command with the new epoch; it reloads and a person reviews. A normal process restart keeps the epoch. This protects against "the whole database went back in time", complementing row `version` and `budget_revision`, whose values may reappear after a restore.

**Connection model**: one SQLite connection per process; one mutex spans each request's transaction (a read request runs all its queries in one read transaction, so aggregates come from a consistent snapshot). Crow reserves one thread for accepting connections. Nest uses four Crow threads so that a rate lookup and an idle connection need not occupy every worker. The separate health listener has two workers. Neither pool scales with the host’s CPU count. Database access stays serialized. Other processes use their own connections: `nest-admin` and, in M3, the read-only backup process. `busy_timeout` is set for them.

### 7.4 Audit rules
- **One business command, one audit record**, committed in the same transaction as the change.
- `before_json` / `after_json` snapshot the main entity; side effects (the budget revision before/after) go in `extra_json`.
- Idempotent replays and all GETs write no audit records.

`GET /api/ledger` reads the ledger row and the greatest audit ID from one SQLite snapshot, counting the commands the History filter hides. Audit records are only ever appended and a restore changes the epoch, so two reads that agree on the epoch, audit ID and server day prove that nothing was written between them. Totals cannot prove that: an adjustment can move between months and leave them equal. The page relies on this whenever it reads its lists (§10.2, *Reading*).

### 7.5 Migration and ledger setup
- Before production, schema v1 changes in place. [Recreate outdated test databases](../README.md#updating-a-test-instance); opening an existing v1 file checks the required tables and columns but does not rebuild indexes or triggers. Once production launches with real data, never edit an applied migration, including v1. Add a new step for every schema change.
- Identify the file through a read-only SQLite connection first, including any committed WAL frames. A writable connection can recover a hot rollback journal on its first read or checkpoint a WAL on close, even for a file Nest refuses. If identification needs a rollback, stop for [offline recovery](../README.md#updating-a-test-instance). SQLite can still create or update shared-memory files.
- Create a missing file exclusively, with mode 0600 or less if the umask is stricter. SQLite gives the `-wal` and `-shm` files the same mode. Leave the mode of an existing file alone.
- Check again on the writable connection. Set `busy_timeout` and `foreign_keys=ON` outside any transaction. Require `application_id=0` and either the current schema or an empty version-0 database. Enable `journal_mode=WAL` only after verifying or creating the schema.
- For an empty database, take `BEGIN IMMEDIATE` and check the application ID, version and schema again. If another Nest process completed the migration, verify its schema. If the file is still empty, apply the §7.2 DDL and default category seed, then `PRAGMA user_version=1` and `COMMIT`. A rollback leaves version 0. A process crash before commit can leave a hot journal that needs offline recovery first.
- Setup (`ledger.setup`): one transaction writes `ledger` (with the immutable `base_currency` and a random `epoch`), the first `budget_change`, and the audit record including `baseCurrency`.
- Planned for M3 (`ledger.restore`): `nest-admin restore-epoch --snapshot <snapshotId>` runs on the restored database and, in one transaction, replaces `epoch`, writes `restored_from/at` and the audit record; only then may the entry point be reattached (§12).

### 7.6 Foreign-currency entries
- **Input**: the page sends the payment `currency` and `amount` in its minor units. The API defaults an omitted `currency` to the ledger's base currency. Only a different payment currency needs conversion.
- **Rate**: `https://api.frankfurter.dev/v1/<spent_on>?base=<payment>&symbols=<ledger>` returns the latest ECB reference rate dated on or before the spending date. Frankfurter's `base` is the **source**, not the ledger currency. Before publication or on a non-business day, the quote can be from an earlier business day. Parse the decimal rate without floating point: `rateMicro` is base major units per payment major unit × 1,000,000, rounded to an integer in the range 1 to 1,000,000,000.
- **Conversion**: let `B` and `P` be the minor units per major unit of the base and payment currencies (§7). Compute `original_amount × rate_micro × B / (1,000,000 × P)` using integer arithmetic, rounding once to the nearest minor unit, ties away from zero. Keep the sign and a minimum magnitude of one minor unit. For example, a EUR 2.50 payment (`250`) at `rateMicro = 1,050,000` in a USD ledger gives `263` cents; a refund gives `−263`. A result outside the expense range (§7.1) is 400. The page uses the same calculation for its estimate.
- **Storage**: the ledger must exist before an expense can be inserted. The store records the payment `currency` and the base `amount`. It requires `original_amount`, `rate_micro` and `rate_date` together for foreign payments and none for base payments. The converted amount is fixed once stored and is not hand-corrected.
- **Cache and failure**: the server caches rates in memory by ordered currency pair and requested date: for good when the rate is that of the day itself, otherwise for an hour. A late response never displaces a more recent quote. A failed fetch, including a malformed response, a base other than one unit of the requested source currency, or a quote outside the seven-day window, pauses requests for that pair for a minute. The server can still use a cached rate for the requested date.
- **Stored fallback**: if neither the provider nor the cache supplies a rate, the server selects the latest quote for the same pair whose `rate_date` is on or before the requested date and at most seven days older. No match means 503 `unavailable` with nothing written. The selected quote must be valid on the original payment date and reproduce the stored amount from the original amount using the same rounding rule. If either check fails, return 500 `storage` rather than silently using an older quote. The page keeps the entry in both cases, but treats the outcome of a 500 as unknown (§10.1).
- **Edits**: the page edits the original amount in its payment currency. The API also allows a change of currency: PUT replaces the entry's content, and an omitted `currency` means the base, even on a previously foreign entry. An unchanged foreign currency, original amount and date keep the stored rate and converted amount without a lookup. Switching to the base clears the three conversion fields. Other foreign payments resolve the rate as on creation.
- The outbound quote request includes the currency pair and date, not the amount, merchant or member.

### 7.7 Adjustments

An adjustment puts money into the ledger once, or takes some out: a bonus, savings set aside. It changes the balance from its month on and is carried over like the rest, but it is neither spending nor part of the monthly budget, so both of these stay true to their meaning. (Two budget changes around one month would do the same sum, but are easily forgotten and say nothing about the reason; a negative expense would falsify the spending.)

- It has an amount (positive in, negative out), a reason, which is required, and a date with the rule of an expense (P5). Either member may change or delete any.
- `requestId` makes adding it safe to repeat. The same request returns the adjustment. Different content, a different member or a deletion gives 409 `request_id_conflict` with its current state.
- Changes and deletions carry `version` as for an expense. A deletion is soft, so that a late request never adds the adjustment again; there is no restore.

The page keeps what it is adding until the ledger has settled it (§10.3).

### 7.8 Monthly bills

A bill is an expense that comes every month: a course, electricity. It is known by its category and merchant, and has an amount unless that differs each month. Fixed amounts and one-tap payments use the ledger currency. A bill is only a reminder: **nothing is ever recorded without a tap**, and a bill counts nowhere in the balance.

- Any positive, undeleted expense that month with the same category and merchant settles the reminder, even a manual entry in another currency. Neither the amount nor the member has to match.
- One tap records a fixed amount dated today. The page checks for payments on their way in the same transaction that queues it. The request carries `billId`: after checking for replay, the server checks that the reminder still has that category, merchant and base-currency amount, and is neither skipped nor paid for the month of `spentOn`. Otherwise it returns 409 `bill_not_due` without writing. This check and the insert share a transaction, so two devices cannot both pay the same outstanding bill. The expense has no link to the reminder afterwards.
- A bill without an amount fills the form. Ordinary entries have no `billId` and may repeat, even with the very same content.
- A reminder holds one skipped month (`skipped_month`), not a history of skips. Replacing or clearing it can make a delayed one-tap payment for the earlier month eligible again.
- Reminder changes carry the member and epoch but neither a `requestId` nor a version. PUT adds or replaces by category and merchant. Repeating an identical PUT without an intervening change, or deleting an absent reminder, writes nothing, not even an audit record. With intervening changes the last write wins, including a retry after a lost answer. The page rereads the list after a write rather than publishing a possibly out-of-order reply. Only a confirmed change to the same reminder can supersede an unanswered change. A refused retry does not settle the first attempt. A skip names the month in view: if the month changes before the tap, reopen the reminder first. If it changes while the request is in flight, report the month actually skipped and do not offer a next-month undo.

### 7.9 Shared memories

Each ledger month through the current one has at most one shared note. An event has a client-generated UUID, a title and an optional story (send an empty string for none). Its inclusive date range starts no earlier than the ledger and can extend into the future. Both notes and stories accept line breaks. The caller sends version 0 to create and the last read version to change or delete. A mismatch returns 409 `version_conflict` with the checked `epoch` and `current`: just the note or event being edited, or null if absent or deleted. A matching write with unchanged content does nothing. Clearing a note keeps its row and increments its version. Deleting an event closes the UUID permanently. Even a soft-deleted expense prevents deletion of its event, since restoring the expense must restore its link.

An expense may name one event independently of its category. Dates guide automatic linking, not manual edits: an advance booking or a later refund can belong to the trip. Moving the event dates does not change links. Omitting `eventId` on an expense replacement removes the link. A batch links 1–200 distinct, live, unlinked expenses to an event. If any expense is missing, already linked, deleted or at another version, the whole batch fails with 409 `version_conflict`. Success updates each expense's version, actor and time, and writes one `event.assign` audit row with the event ID and the resulting expense IDs and versions. Neither links nor memories enter the balance calculation.

## 8. Budget and carry-over semantics

### 8.1 Product rules (confirmed)
| # | Rule |
|---|---|
| P1 | **Setup**: on first start a setup page sets `start_month`, the permanent base currency and the initial monthly amount (= the first change point). Before setup, entry endpoints answer 409 `ledger_not_initialized`. While `start_month` is later than the current month in the configured time zone the ledger is "not started": summary/trend return `{epoch, status:"not_started", startMonth}` and entry endpoints answer 409 `ledger_not_started`. |
| P2 | **Change points persist**: setting an amount in month `m` makes it the amount for `m` and every later month until the next change point. Editing or deleting a change point alters later balances (see the P2 preview). The first change point cannot be deleted, and none can be added before `start_month`. |
| P2 preview | Before saving, show: the affected range `[m, next change point)`, each month's `Δbase` in it, and `Δremaining` as of `asOfMonth` (the current month in the configured time zone at preview time), using **absolute months** and explicitly labeling both figures as changes, not totals ("Balance change as of Jan 2027: +$200.00"). Submit carries `expectedAsOfMonth`; if the current month differs when processed → 409 `preview_stale` and preview again. |
| P3 | **Negative carry-over**: overspending reduces the next month's available amount. |
| P4 | **Refunds**: negative amounts, booked on the day received, never back-dated to the original month. |
| P5 | **Date range**: `first day of start_month ≤ spent_on ≤ today` ("today" is the date in the configured time zone **when the server processes the creation**; replays do not re-check). |

### 8.2 Computation
```
base(m)      = amount of latest budget_change with effective_month ≤ m
spent(m)     = Σ amount of non-deleted expense with spent_on in m      (net, including refunds)
adjusted(m)  = Σ amount of non-deleted adjustment with made_on in m
remaining(m) = Σ_{k=start..m} (base(k) + adjusted(k)) − Σ_{k=start..m} spent(k)
carryover(m) = remaining(m−1)    (0 when m = start)
available(m) = base(m) + carryover(m) + adjusted(m)
```
Computed month by month from `start_month`; **every GET is read-only**; derived values are never stored.

### 8.3 Invariants (table-driven tests)
1. `remaining(m) = Σ effective monthly budgets(start..m) + Σ non-deleted adjustments(start..m) − Σ non-deleted net spending(start..m)`.
2. No sequence of GETs changes database contents, audit records or computed results.
3. One creation command produces exactly one `expense.create`. Replaying it N times (across days, after the original was modified or soft-deleted, after its category was renamed) writes **zero rows, zero audit, zero side effects** and returns the current state from before the replay (for example, an edited date).
4. Of two expense updates based on the same `version`, at most one succeeds; of two budget changes based on the same `budget_revision`, at most one succeeds.
5. With expenses unchanged, budget changes satisfy `Δremaining(m) = Σ_{k≤m} Δbase(k)`; for the same `asOfMonth`, the P2 preview equals the actual difference for that month after saving (comparing only the difference caused by the budget change, not spending others recorded meanwhile).
6. No write request with an old `epoch` writes anything or is answered as a replay; data created after a restore cannot be modified or deleted by pages opened before the restore.
7. Once a `request_id` is abandoned, no expense is ever created for it; an abandon issued after the expense was created reports it and writes nothing.

### 8.4 Examples (test cases)

These examples use a USD ledger. Bare amounts are cents, so 100k means $1,000.00. Calendar boundaries use the configured time zone.

| Scenario | Input | Expected |
|---|---|---|
| Months nobody visits | Setup 2027-01 at $1,000.00/month; January spending $800.00; nothing in February or March | `remaining(2027-03) = 220,000` |
| Change points persist | January 100k; from March 120k | `base`: Jan 100k, Feb 100k, Mar 120k, Apr 120k |
| Add a February change point | As above, plus 120k from February (March change point kept), no spending | `Δbase`: only February +20k; `Δremaining`: Feb, Mar, Apr all +20k (April balance 440k → 460k); a preview made in February shows "Only Feb 2027 · monthly budget change: +$200.00. Balance change as of Feb 2027: +$200.00" |
| Old form (delete and recreate) | A reads revision=r; B deletes March and recreates it at 90k (revision → r+2); A submits 125k with r | A gets 409 `budget_revision_conflict` with the latest list; March stays 90k |
| Old form (adjacent insert) | A reads revision=r and previews a March change; B adds an April change point; A submits with r | 409, preview again |
| Negative carry-over | January budget 100k, spending 130k | `remaining(Jan) = −30,000`; `available(Feb) = 70,000` |
| Money put in | January budget 100k, adjustment +50k in January, spending 30k | `spent(Jan)` = 30k; `remaining(Jan)` = 120,000; `available(Feb)` = 220,000 |
| Refund | January spending 10k; refund −10k on February 5 | `spent(Jan)` unchanged; `spent(Feb)` −10k |
| Delete a refund | Delete the refund above | February balance **drops** by 10k |
| Month boundary | Created at UTC `2027-01-31T15:30Z` (Feb 1 00:30 at the default UTC+09:00 offset) with the default date | `spent_on = 2027-02-01` |
| Replay across days | Submitted successfully at local time Jan 31 23:59, response lost; resent unchanged with the same requestId on Feb 1 | 200 replay, original `spent_on = 2027-01-31`, a single entry |
| Soft delete/restore | Delete → restore | Balance rises, then returns; 3 audit records |
| Numeric string | `{"amount":"100"}` | 400 |
| Late original request | A times out before being stored; the phone resends A unchanged; the late A then arrives | Exactly one entry of $12.80 (one 201, one 200) |
| Replay after an edit | A is created, then its date is changed to Jan 19; A is replayed | 200 with date Jan 19; 2 expense audit records (1 create + 1 update); the replay writes nothing |
| Midnight preview | At local time Jan 31 23:59, preview raising January's 100k to 120k (`asOfMonth=2027-01`, +20k); submit at Feb 1 00:01 | 409 `preview_stale`; the new preview shows "as of 2027-02 +$400.00" |
| Old page after a restore | After a snapshot, B is added (id=2, v=1) and its edit page is open on a phone; restore the snapshot and change the epoch; add C (id=2, v=1); the old page deletes B | 409 `ledger_restored`; C unchanged |
| Edited date out of range | Move an entry before the start month or into the future | 400 |

### 8.5 Display rules
- **Shortfall**: when `remaining < 0`, the header, month and breakdown label the balance as over budget and keep the minus sign (e.g. `−$74.10`). The balance and any visible progress bar use the warning color.
- **Progress bar**: `min(spent / available, 100%)` only when `available > 0` and `spent ≥ 0`; otherwise numbers only. (Example: `available=-5,000` with net refunds `spent=-8,000` → `remaining=+3,000`: no shortfall, no progress bar.)
- **Breakdown**: the overview (§10.2) shows how the `remaining` of the month listed comes about: `carryover + base + adjusted − spent`, with each adjustment by its reason. For a past month the result is called what was left (or short) at the end of that month and carried into the next, since it is no longer there to spend.
- Query range: `start_month ≤ month ≤ current month`; outside → 400; not started: see P1.

## 9. REST API

JSON; amounts are integer minor units (§7); identity comes from the JWT; write requests use `Content-Type: application/json`; every request sends `X-Requested-With: XMLHttpRequest`; after setup every write request (including preview) sends `X-Nest-Epoch`; every write request sends `X-Nest-Member` (§7.3). Errors are `{"error":{"code":"...","message":"..."}}`. A `ledger_restored` refusal also carries the refusing ledger's `epoch` beside `error`, and other conflicts the current state named below and in §7.3.

In a list response, `epoch` identifies the ledger in the same SQLite snapshot as the rows, even for an empty list or an older page of history. It is null for lists available before setup. The epoch in a `ledger.setup` audit record is historical and need not match the current one. The budget list is the exception: it returns a revision instead of an epoch. Send `X-Nest-Epoch` to read it for a particular ledger (§7.3).

| Method | Path | Description |
|---|---|---|
| GET | `/api/me` | `{email, name}` |
| GET | `/api/ledger` | `{status: "uninitialized"\|"not_started"\|"active", timeZone, startMonth?, baseCurrency?, epoch?, lastAuditId?, serverLedgerDay?}`. Includes all fields once initialized, even before the start month. `lastAuditId` is a decimal string; `serverLedgerDay` is `YYYY-MM-DD` in the ledger time zone. |
| POST | `/api/ledger` | `{startMonth, initialBudget, baseCurrency?}` (default `JPY`; immutable), with the member and no epoch → 201, as GET / 409 `ledger_initialized` |
| GET | `/api/summary?month=` | `epoch, status, month, base, carryover, adjusted, available, spent, remaining`. What each category took is added up from the entries. |
| GET | `/api/trend` | `{epoch, status: "active", months[{month, base, spent}]}`: the latest twelve months of the ledger, or all there are, the oldest first. Not started: see P1 |
| GET | `/api/search?q=` | `{epoch, count, amount, expenses[]}`: non-deleted entries across all months. Each word must occur in the merchant, entry note or category name. `count` and `amount` cover all matching entries; `expenses` holds the newest 100. `q` is percent-encoded UTF-8 (at most 256 bytes decoded), with space-separated words; only A–Z match in either case. The page searches memories separately (§10.2). |
| GET | `/api/expenses?month=&includeDeleted=` | `{epoch, month, expenses[]}`, newest first; each entry carries `createdBy` and `createdByName` (the whitelist name). `amount` is in base minor units; `currency` is the payment currency. Only foreign payments have non-null `originalAmount` (payment minor units), `rateMicro` and `rateDate`. `month` defaults to the current month in `timeZone`, here and in the summary; `includeDeleted=true` includes soft-deleted ones |
| POST | `/api/expenses` | `{requestId, amount, currency?, categoryId, merchant?, note?, spentOn, billId?, eventId?}` (`amount` in payment minor units; `currency` defaults to the base and must be the base with `billId`) → 201 created / 200 replay / 409 `request_id_conflict` \| `request_abandoned` \| `bill_not_due` \| `ledger_restored` / 503 `unavailable` (no rate) |
| POST | `/api/expenses/by-request/{requestId}/abandon` | No request body. Give up a waiting entry (§7.3): 200 `{status: "stored", expense}` / 200 `{status: "abandoned"}` / 409 `ledger_restored` \| `request_id_conflict` |
| PUT | `/api/expenses/{id}` | `{version, amount, currency?, categoryId, merchant?, note?, spentOn, eventId?}` (full replacement; `currency` defaults to the base, see §7.6) → 200 / 409 `version_conflict` / 503 `unavailable` (no rate) |
| DELETE | `/api/expenses/{id}?version=` | Soft delete → 200 / 409 |
| POST | `/api/expenses/{id}/restore` | `{version}` → 200 / 409 |
| GET | `/api/memories` | `{epoch, notes[], events[], months[{month,count,amount}], totals[{eventId,count,amount}], anniversary}`. One total per month and per event with live entries, in base minor units with refunds deducted. The event detail groups its own entries by category. `anniversary` is null or `{spentOn,merchant,note,eventId,amount}`. |
| PUT | `/api/memories/{month}` | `{text,version}` → 200 with the saved note including its month (§7.9) |
| PUT / DELETE | `/api/events/{uuid}` | `{title,note,startsOn,endsOn,version}` / `?version=` → 200 with the event and its new version; deletion with linked entries → 400 |
| GET | `/api/events/{uuid}/expenses` | `{epoch, expenses[]}`: all live entries linked to this event, newest first |
| POST | `/api/event-assignments` | `{eventId,expenses[{id,version}]}` → 200 `{count}`; all or none (§7.9) |
| GET | `/api/exchange-rate?date=&currency=` | `{baseCurrency, rateMicro, rateDate}`: quote from the specified payment currency to `baseCurrency` (§7.6). `currency` is required. Before setup: 409 `ledger_not_initialized`. Before the start month: 409 `ledger_not_started`. A date outside the active ledger’s range (P5) or a `currency` that is the ledger's own gives 400; no available rate gives 503 `unavailable` |
| GET | `/api/categories` | `{epoch, categories[{id, requestId, name, icon, version}], byUse[id], lately[id]}`: all in their own order; their IDs, the most used first; those with two entries or more recorded in the last 24 hours (§10.2) |
| POST / PUT | `/api/categories[/{id}]` | `{requestId, name, icon}` → 201, also for the same request again; `{version, name, icon}` → 200. Both answer with every category, as do 409 `request_id_conflict` \| `version_conflict` \| `category_name_taken` |
| GET | `/api/merchants` | `{epoch, merchants[{name, categoryId}]}`: those of the entries, latest first; one used with several categories is there once for each |
| GET | `/api/adjustments?month=` | `{epoch, month, adjustments[{id, requestId, amount, reason, madeOn, version, createdBy, createdByName, deletedAt}]}`, latest first, without deleted ones |
| POST | `/api/adjustments` | `{requestId, amount, reason, madeOn}` → 200 / 409 `request_id_conflict` (with `adjustment`) |
| PUT / DELETE | `/api/adjustments/{id}` | `{version, amount, reason, madeOn}` / `?version=` → 200 / 409 `version_conflict` (with `adjustment`) |
| GET | `/api/bills` | `{epoch, month, bills[{id, categoryId, merchant, amount, skippedMonth, isRecorded}]}`, `month` being the current one, which `isRecorded` is about (§7.8) |
| PUT / DELETE | `/api/bills`, `/api/bills/{id}` | `{categoryId, merchant, amount?, skippedMonth?}` / no body → 200 with every bill |
| GET | `/api/budget-changes` | `{revision, changes[{effectiveMonth, amount, setBy, setByName, setAt}]}`. If the optional `X-Nest-Epoch` differs from the ledger's, 409 `ledger_restored` |
| POST | `/api/budget-changes/preview` | `{expectedRevision, op: "put"\|"delete", month, amount?}` → `{asOfMonth, affectedFrom, affectedUntil, deltaBase, deltaRemainingAsOf}`, `affectedUntil` being the next change point (not affected itself) or null; read-only, revision mismatch → 409 |
| PUT | `/api/budget-changes/{month}` | `{expectedRevision, expectedAsOfMonth, amount}` → 200 `{revision, changes[]}` / 409 `budget_revision_conflict` \| `preview_stale` |
| DELETE | `/api/budget-changes/{month}?expectedRevision=&expectedAsOfMonth=` | As above; deleting the first change point → 400, one that does not exist → 404 |
| GET | `/api/audit?before=&includeRecording=` | `{epoch, entries[{id, at, actor, actorName, command, entityId, before, after}], hasOlder}`: 50 commands, newest first. Use the audit row’s `id` for `before`; `entityId` is the text key of the object the command changed. `before` and `after` are the records of §7.4 as they were written, or null. `expense.create` and `expense.abandon` are there only with `includeRecording=true` |
| GET | `/api/status` | Planned for M3: backup status (§12) |

The health check is not on the API port: a separate loopback port serves `GET /healthz` and is not in the tunnel ingress.

HTTP mapping: validation failure 400 (`invalid_input`), unauthenticated/invalid JWT 401 (`unauthenticated`), not whitelisted or a foreign origin 403 (`forbidden`, `origin_mismatch`), not found 404 (`not_found`), conflicts 409 (`request_id_conflict`, `request_abandoned`, `bill_not_due`, `version_conflict`, `budget_revision_conflict`, `preview_stale`, `category_name_taken`, `ledger_restored`, `ledger_initialized`, `ledger_not_initialized`, `ledger_not_started`, `member_mismatch`), wrong method 405 (`method_not_allowed`), internal or storage failure 500 (`internal`, `storage`; the details are only in the log), JWKS or exchange rate unavailable 503 (`unavailable`), database busy 503 (`busy`). The client treats the outcome of any 5xx as unknown. Each conflict has its own `code`, since the client acts on it; a generic `conflict` is never sent for these cases. **A bad request is always 4xx and never ends the process.**

## 10. Frontend (PWA)

No build step: `index.html`, ES modules, style sheets, `manifest.webmanifest`, and the icon for the home screen (`icon.svg`, and as PNG for the manifest and for iOS). The built-in category symbols have matching illustrations; other symbols display as entered.

A phone may fetch the icon without the browser's session and get the Access login page instead. If the home screen icon is missing, see the Cloudflare steps in §13.

`app.js` reads the lists and puts the page together. Modules never import each other in a circle: what those below need from above, such as reading the lists anew, `app.js` gives them as `app` of `page.js`. Another module can read an imported variable but not set it, so each has one owner: `page.js` holds what the server said, `form.js` the drafts, `sending.js` the entries that wait. `entry.js` has the rules that need neither the page nor the server, where unit tests reach them.

### 10.1 Entry, and the entries that wait
```
┌──────────────────────────────┐
│ Left      Month Record Log  ⋯ │  ← three views; Record starts in the middle
│ $568.00                       │  ← the current balance opens this month
│ 🛒 🏪 🍜 🚃                   │
│ 🏫 🎨 🎒 🏥                   │  ← a tap chooses, in any order
│ 💡 📺 👕 ⋯                    │  ← ⋯: the other categories, and managing them
│ [Shop A] [Shop B] [＋Merchant]│  ← optional; the merchants of the chosen category
│ Today ▾ [Refund ✕] [USD] 12.80│  ← payment currency; the mark tells of a draft that did not begin here
│ [ keypad ]                    │
│ [ Record 🛒 Groceries Shop A $12.80 ] ← the only way to submit
├──────────────────────────────┤
│ Recorded: Shop A $12.80  Undo │
│ Today Thu       2      $17.60 │  ← totals cover the day, not just this preview
│ 🛒 Shop A Groceries me $12.80 │
│ 🍜 Dining out       B   $4.80 │
└──────────────────────────────┘
```

**Keypad**: the page has its own number keys above the Record button, because the phone's keyboard would cover them; only a new merchant name opens the phone's keyboard. Receipts appear below the Record button, and choices are redrawn only when they change, so no key moves or is replaced during an entry. After each entry its message shows the seconds from the first digit, category or merchant tapped until the device has the entry, which is when the member is done with it, for the phone test of M4. The page keeps these per member and tab. Erasing the amount does not restart the clock. Clearing the timings asks before discarding unfinished drafts, including those set aside. A correction with an existing timing sample keeps it. A separate entry started from a correction gets its own, and the original keeps its time if the ledger turns out to have it. An entry given up counts as failed, and the verdict uses the exact median.

**Messages** travel with the active view, in the page rather than over navigation or keys. The receipt is separate from news of changes made in a list or dialog, and from outstanding duplicate checks. Tap a confirmed receipt to edit that entry; Undo deletes it as in its dialog. New actions take no taps for 400 ms. Success messages go after six seconds, though not while the page is hidden, a dialog is open or an entry is being sent. A problem stays until settled or dismissed. Starting the next entry clears its predecessor's receipt and any warning that lists could not be read; it does not dismiss a warning that an earlier entry has been changed or deleted.

**Entry**: the amount, category, merchant and date are filled in any order, and "Record" submits. It requires an amount, a category and a date in the ledger’s range. The button says what to correct and otherwise shows the category, merchant, amount and, when not today, the date it will record; only a long merchant is cut off. Tapping a category never submits: in an early trial on a phone it was taken for a choice, and a half-typed amount would have been recorded. The merchant is optional: once a category is chosen, the row below offers its merchants, the latest first, and a tap fills one in or takes it back. The row can be swiped to the older ones; the field for another one stands after it, small until it is used, and shows only a merchant the row does not. It is put together when a category is chosen or something is typed, starting from the latest again, and never because a refresh brought news, so that no merchant moves under a finger; a double tap in it counts once. While a merchant is typed, the row offers those that start like it, the category's own first and then those of other categories; names are compared as SQLite's `NOCASE` does. When another category is chosen, a merchant picked from the row goes unless it is known there too; one that was typed, or that came with a refund or an entry given back, stays. The row keeps its height when empty. A recorded entry's merchant is offered at once, since the next entry may come before the refresh. "Today ▾" offers today, yesterday, the day before and a picker for any date from the first day of the start month to today (back-dating). An empty form follows the date in the server's `timeZone`; once begun, a draft keeps its date across midnight. If midnight passed since the last key and the page has not refreshed, the first tap on Record updates the date label instead of recording. A refund starts from the entry it is about: "Refund" in that entry's dialog fills the form with its amount (negative), category and merchant, dated today. The amount can be lowered for a part. It is an entry of its own, without a link to the first; a mark beside the amount shows that it is a refund. The dialog does not turn an expense into a refund or back: next to "Refund", that was easily taken for the way to record one, and changed the balance by twice the amount. Money back for something never recorded is an adjustment (§7.7).

**Payment currency**: choose any supported currency or toggle between the ledger currency and the current secondary currency. The device remembers the choice for that day. Other tabs for the same member and ledger follow the choice when the form is empty, including when the last digit is erased. An empty form returns to the base the next day. A draft keeps its currency and spending date, even if the member picked a category before typing any digits. The keypad takes whole units for JPY and up to two decimal places for the other currencies. Reserve bare `¥` for JPY. Show CNY as `元` in Chinese and `CN¥` in English. Passing through JPY with the arrow keys does not discard cents when selecting another decimal currency. The picker shows cached estimates immediately and waits for a pause before requesting a quote, so it skips currencies passed over in quick succession.

For a foreign payment the Record button shows both sums ("€2.50 ≈ $2.63"); without a quote it shows the payment alone and the entry can still be queued. The page checks the target currency before caching a quote: the server may have switched ledgers since the request left. A quote dated before the entry day is provisional. The page asks again on return or reconnection, or on the next estimate after a minute. The previous estimate for that pair and date stays visible until a new quote arrives, even offline. A conversion outside the ledger range cannot be recorded. The list counts the base amount and shows the original in small print; the dialog edits the original amount.

**Waiting entries.** Recording is done for the member once the device has the entry: the form is free for the next one at once, and the page sends by itself. Every member has a list of waiting entries in IndexedDB, under their email. An entry holds the exact request body (`requestId`, `currency`, the signed amount in payment minor units, category, merchant, and `spentOn`, which is fixed at the tap), the member, the epoch, the ledger's base currency, start month and time zone, the category's name for display and, when a person has to decide, a **finding**. A receipt can arrive before the ledger is read. Use its saved currency and calendar to display the entry, set the date bounds and check replies to edits. Every change of the list is one readwrite transaction that re-reads it first: IndexedDB runs those one at a time across all pages of the origin and reports when the change is stored. A Safari tab and the installed app may have separate storage, so they may not share a list; between devices only the ledger reconciles.

**Any waiting entry may be in the ledger already**, since an answer can be lost at any time, also with the page. Two things follow. Sending one again is always right, because the server records a `requestId` once (§7.3): every page may send whatever waits, without asking first. And only the server's word that it is recorded in the ledger it still serves, or a member who drops or corrects it after the server has given it up for good, takes one out of the list. Once an entry has to wait, the page asks the browser not to clear the list away to save space.

- **Sending**: one entry at a time, oldest first, with the exact body saved at the tap. Without any answer the round ends there, as the others would only wait as long. While visible, the page retries delayed entries after 5, 15, 30 and then every 60 seconds, even if already online. It also retries when the network returns, a new entry is recorded or the page is shown again. Closing Nest stops retries until it reopens.
- **Checking a receipt**: a success can cross a restore on its way back. After it arrives, read `/api/ledger` and settle the entry only if the epoch is still its own. Without an answer the entry goes on waiting and is sent again under the same ID; under another epoch it gets the finding *restored*. The same goes for a stored entry found by an abandon, also when it is the earlier request kept with a correction: neither recording nor dropping the correction goes on until the member has seen the new ledger. A correction dropped although the earlier ID stands for another entry, or was cancelled by the other member, needs the same check, since nothing else keeps it. If the session has expired, ask to sign in. A restore after this check loses the entry like any other recorded since the snapshot.
- **What is shown**: "Recorded" as soon as the receipt has been checked. If the first send fails or takes more than 2 seconds, the page shows a single notice and counts the entry separately. A delay need not mean the device is offline: a foreign payment may be waiting for a quote (§7.6). Tap the count to open the waiting list. Entries still on their way to this ledger appear on their spending day too, once that month is loaded. An entry from another ledger is shown without its event and category icon: the same IDs can stand for others here. A message about a recorded entry of another ledger gives its category by ID. Neither the balance nor daily totals include them. Entries that got through later are told together, unless one of them needs the member: that is told instead.
- **A tap on a waiting entry** offers to send it now, to correct it or to give it up. The last two first ask the server to abandon it (§7.3), so that a late original can never land beside the corrected one. If the server has it after all, the page says that it is recorded; a correction already edited in the form stays there, and recording it as well takes a separate choice. **Without a network an entry can therefore be neither corrected nor given up**; the page says so and it goes on waiting. An entry that comes back to be corrected stays in the list, unseen while it is in the form, until the corrected one takes its place in one transaction: signing in, a reload or a closed page in between loses nothing, and of two pages that correct it only one replaces it. The other must choose to start a separate entry before Record can add anything.

What an answer to a send means:

| Answer | Then |
|---|---|
| 201 / 200 JSON with this `requestId` | Out of the list once the receipt is checked. If it was deleted or changed since (`deletedAt`, `modified`), the page says so and identifies the original request without appending the later version's converted amount |
| 409 `request_abandoned` | Finding *abandoned*. The answer to giving it up was lost or is still on its way, or another page has just done it; the member may have wanted to correct it, so it is offered again |
| 503 `unavailable`, no answer, a timeout, another 5xx, anything that is not a reply of Nest | It goes on waiting |
| 400, 403, 409 `ledger_not_initialized` / `ledger_not_started` / `bill_not_due` | Finding *refused*, with the `code` |
| 409 `ledger_restored` | Finding *restored*. It is never sent under the new epoch by itself: the member looks through the list and records it again, as a new entry, or drops it. The replacement rejects sends under the old epoch (§7.3 step 3) |
| 409 `request_id_conflict` | Finding *conflict*, with what holds the `requestId`. Only a bug leads here; it is logged. No send of this entry was or will be stored (§7.3 step 5) |
| 401 | Sending stops. "Sign in" loads the whole page anew and so leads through the login (in another tab when the list is only in memory); the entries are sent after that |
| 409 `member_mismatch` | Sending stops: another member has signed in. The entries wait for their own |

An entry with a finding is not sent any more. The waiting list counts it as not recorded, the page shows it when it is loaded, and it can be corrected or dropped: *refused* after an abandon, since an earlier send may still land, the others after asking `/api/me` whether the member is still the one signed in. The first finding stays: no later answer, not even a 201 from before a restore, takes the decision away. Only *refused* gives way, to one that is final: after a restore the abandon is refused as well.

A replacement ledger puts the outstanding batch from the previous epoch up for review. Only epochs known before the ledger read can be ruled out by its answer. When a current list or search first sees a different epoch, or a write to the current ledger returns `ledger_restored`, mark the previous epoch for review before reloading the ledger. A decision to drop or re-enter a payment applies only to the ledger the member checked. Two tabs observing the same replacement share one finding. Record the observed epoch with the finding in IndexedDB: if the original ledger returns and is then replaced again, even by the same snapshot, the old decision has expired. The revision outlives the finding: an abandonment in between does not start it again. Keep the edited draft and ask for another check. Recheck the finding and its revision before giving an entry back to the form, and again inside the storage transaction that would remove or replace it. Where local storage is available, a marker for the old epoch also warns other tabs while IndexedDB is reopening. A late success proves nothing about the restored ledger.

An uninitialized database has no epoch and is not evidence of a replacement. If the original database comes back, it can take new entries immediately. An existing *restored* finding still needs a decision. Before dropping or replacing that request, check the original ID through the abandon operation (§7.3), even if the cached ledger is different or is still loading. A stored entry must not be added again. A refusal permits local removal only if its `epoch` identifies the ledger the member reviewed. A later ledger read cannot prove this. Dropping the local copy makes no promise about the contents of another ledger. If the result is uncertain, keep the request.

The ledger can change again after an abandon decision but before a correction reaches the server. Keep earlier unresolved request IDs and bodies with the correction until settlement. They are evidence, not extra sends. Before re-entering a correction on an earlier ledger, check that ledger’s original ID. If it was already recorded, show the member and do not submit a second payment. If that ID stands for another entry, or the other member cancelled it, say so and keep the correction. Dropping it then takes a second tap, which asks the ledger again.

**Who may send**: a different member signed in on the same browser neither sees, sends nor drops the entries of the other. The page cannot see a change of member by itself, so the server enforces this through `X-Nest-Member` (§7.3). The page keeps the member it was loaded for. If the member changes while a note or event has unsaved edits, keep the dialog open for copying. On closing it, suspend entry until the page has checked the member again. If the page holds the only copy of waiting entries, a change of member never reloads it. Sign back in as the original member in another tab.

**Storage**: a request to it that stays unanswered for 5 seconds may still take effect. When that happens to an entry on its way out of the form or back into it, the page locks until it is loaded again and reads what the list holds. An entry that the device refuses, having no space, stays in the form, and the page says why. A failure while sending is harmless, since the entry is only sent again. If the list cannot be read at the start (some private modes), entries may be waiting unseen: the page says so and offers to reload or to go on. Going on keeps the list in memory, and every notice about a waiting entry warns that closing the page loses it.

**Drafts that make room**: correcting an entry, starting a refund and filling in a bill set aside what was in the form; it returns when that entry is done, on its own clock. Opening the same bill or refund again resumes the draft, including a draft set aside behind another one. Match the source by ledger epoch and ID, and for a refund also by expense version. Changing the selected category does not change the source. Starting another can replace an untouched suggestion of the same kind, but sets aside one that was edited. A draft that the member did not begin in the empty form has a mark beside the amount: a refund, a bill, an entry not recorded, one not finished. Without it a returning draft looks like the entry just recorded. A tap on the mark drops the draft, with confirmation for an unfinished ordinary entry or an edited suggestion; an entry that was being corrected stands in the waiting list again. When an unfinished amount returns, the first digit that would extend it asks whether to continue that amount or start a new entry with the digit and keep the unfinished one for later. Whenever another draft comes into the form, the form takes no taps for 400 ms, so that the second half of a double tap cannot record or change it.

### 10.2 Other pages
- **Navigation**: Month, Record and Log are separate views. The page opens on Record unless this device remembers another view. Tap a tab, use the arrow keys or swipe horizontally. The keypad, Record button, merchant strip, trend and dialogs never start a page turn. A short drag cancels. Switching views keeps the draft, the month under review and the reading position. Tap the active Log tab to return to today. Escape or browser Back closes Search or Changes and returns to the previous view.
- **Log**: group entries by spending date, newest day first. Each subtotal includes confirmed expenses and refunds, not deletions, adjustments or unsynced entries. The three-row preview on Record uses the same totals. Log can jump to days in the last week and extend the list backwards by month. Months are counted back from the server’s, so a device with a wrong clock skips none. Loading a month here does not change Month. The link to this month's deleted entries opens Month with deleted entries included.
- **Overview**: Month shows the selected month's balance (tap for the breakdown, §8.5), ways to the budget and to a new adjustment, the trend and what the budget was spent on, with that month's entries below. Each category has the number of its entries and a bar, as long as its share of the largest one, and opens into its merchants, with entries that name none together; refunds are taken off. Of more than six categories the smaller ones fold into one row. A row opens in place, and those above it never move. The month controls, the recap and the yearbook count from the current month of the lists on screen, not the device's. A past month offers neither the budget nor an adjustment, since both act on the balance of today, but a way back to the current month.
  - A button at the bottom of Month and Log brings back the form as it was left. A refund and an entry given back to correct bring it back too. For 400 ms after any of these the form takes no taps.
  - **Trend**: the spending of the latest twelve months as bars, with a dashed line at the budget of each month. A tap on a bar lists that month. The trend stands first, so that no bar moves when the month changes. It is hidden while the ledger has only one month.
  - **The entries behind a row**: a category that is open offers all of its entries, and each merchant in it its own; a tap lists only these and goes there. A second tap, and not opening the category, does this, so that nobody wonders later where the other entries are. Above the list stand what it is about, what that comes to and a way back to all entries. It is whole again in another month, in another ledger and beside the form.
  - **Search** replaces the overview and list. As the member types, `/api/search` finds entries across all months. The page also searches the notes and events loaded from `/api/memories`, matching every word in a monthly note or across an event's title and story after lowercasing both query and text. These matches do not affect the entry count or amount. Only display entry results and update the editor if the response epoch matches the ledger. If a search discovers a replacement, refresh the ledger and repeat the search. Matching entries open as usual; repeat the search after an edit. Dates outside the current year include the year.
- **Category panel**: always twelve places, so that more categories do not push the record button down. The first eleven hold the most used and the last one ("⋯") leads to the rest and back; a selected category of the rest shows in that last place. After the rest comes "Manage categories"; beyond 21 categories the rest scrolls. The order counts the purchases (not refunds) recorded in the three months before the current one, by the time of recording and as they were recorded, which the audit log keeps: neither this month's entries, nor back-dated ones, nor changes of old ones move a button, since buttons that move after every entry would be tapped wrongly. One exception: a category of the rest that got two entries within the last 24 hours, as on a journey, has the eleventh place meanwhile. The order never changes during an entry or while the rest is open, and when it does the panel takes no taps for 400 ms. A name that does not fit is cut off; the record button shows it in full. For 400 ms after the panel changed between the most used and the rest it takes no taps.
- **Memories** (§7.9): Month offers a shared note, marked by a dot in the trend, and a recap. The recap counts live entries, nets refunds, and uses purchases only for the most frequent merchant and largest amount. Only finished months with a predecessor compare net spending. Year in review links each month back to the ledger. On this day in Log shows one earlier entry with a note or event on the same month and day in the configured time zone: most recent year, then linked entries first, then highest ID. The year view has the switch for this device.
- **Life events**: the menu lists events and their whole-event totals. Each opens its entries across months and offers linking by month within the event dates. A member may turn on automatic linking on this device during an event. A new draft remembers the choice; it never switches to a different event. Both today and the spending date must be within the event. Tap the banner on a draft to skip the link or on the empty form to stop linking. Bills do not pick up this choice. Refunds and corrections start with the original link within the same ledger, also before the page has read that event: the banner then says that its name is unavailable, and only a tap drops the link. The server refuses one to a deleted event. An entry queued offline freezes its event in the request; the notes, event details and batch links themselves are saved online.
- **Bills of the month** (§7.8): the count on Record, Log and the current Month opens the bills that are neither recorded nor left out, nor on their way to be recorded. Each has a button that records it or, without an amount, fills the form. If a confirmed expense or a pending base-currency entry this month has the same category and fixed amount but no merchant, ask before recording another. That expense alone does not settle the bill. The dialog of a base-currency purchase with a merchant offers "Monthly reminder", which turns the reminder on, changes it or turns it off; a tap on a bill opens the same. Leaving a bill out offers "Undo", and the dialog says so until the month is over. The bills take no taps for 400 ms after they or what stands above them changed, since one tap records. A bill needs a merchant, since a category alone would be settled by any purchase in it.
- **The same amount twice**: when one member records the amount that the other recorded within the previous 30 minutes for the same spending month, the second recorder can compare both entries. Within one second the higher entry ID comes second. Both already count. Keep both or delete only the new one. Closing the comparison or starting another entry leaves that pair for later in the same page; a refreshed list that no longer bears it out removes it.
- **Entries**: one month at a time under what was spent in it (refunds taken off), grouped by day; tapping an entry opens a dialog with its amount, date, category, merchant, note and, when there are events, its event, to save or delete it. A row begins with the icon and the merchant, or the category when there is none, followed by the category and the recorder in small print, any note, and the amount. A refund is green. For a pair under review, the row opens the comparison. After a delete a message offers "Undo" (calls restore, under the epoch of the deletion); a "show deleted" switch lists deleted entries, whose dialog only restores. An expense also offers "Refund", which closes the dialog and fills the entry form with a refund of it, dated today. Either member may change any entry; it keeps its recorder.
  - A change is not kept across a reload: it names the version it was made against, so sending it again cannot apply it twice. After a lost answer the dialog stays open, and a `version_conflict` whose entry is one version on and in the wanted state counts as done.
  - The browser can close a dialog even during a change. An answer never reaches a dialog opened since; what became of the changes whose dialog is gone is told by messages, and these follow from what is known, never from the order in which answers arrive:
    - **One success**, that of the change tapped last, with "Undo" after a delete. It is not shown, or ends, once a later version of the entry is known from anywhere: a list, a conflict or the answer to a send.
    - **One problem for each entry**, beside the success: the last refusal, and whether another change may have been applied. A change is in doubt from the moment it is sent until its answer arrives, or until the next version is known to be another one, since the server has then refused it or will. The message ends when nothing is left to say, when a change sent later is in the ledger, or when it is dismissed; it then returns only with news.
  - A refusal speaks for its own send only: while another change is in doubt, the page never says that nothing was saved. Saving the old content is what stops a lost change.
  - Any other `version_conflict` shows the latest state known, with the full date, and keeps what was typed; replacing it takes a separate button, dead for a moment so that a second tap on Save cannot reach it. If the entry was deleted meanwhile, only restoring is offered, as soon as the page learns of it from anywhere; what was typed stays in sight and can be saved after the restore. The fields retain their currency and sign even if the other member changed them; in that case the confirmation shows the signed amount to be saved. The dialog keeps the version its fields were filled from apart from the latest one known: when the content has changed since (also by a restore and an edit of the other member, or after a late restore answer), Save does not send the old fields with the new version, and replacing the other content again takes the separate button. A refund starts only from the latest version known, and only in the ledger the entry was read from.
  - Saving unchanged content sends nothing, unless a change of that version is in doubt or a later version is known. The dialog works beside waiting entries; its messages are apart from the notice.
- **Settings**: before adding, editing or deleting a budget change, preview its effect on the monthly budget and on the balance as of `asOfMonth` (§8.1). Submit with `expectedRevision` and `expectedAsOfMonth`. On a revision conflict or `preview_stale`, refresh and preview again. The confirmation button replaces Preview and is briefly disabled to prevent an accidental double tap. Editing a field clears the preview. After a lost answer the same change can be confirmed again: one revision on with the wanted state means it was saved. What became of a change whose dialog was closed is told by a message. **Adjustments** (§7.7) are added from the overview (§10.3) and changed or deleted by tapping their row, which stands above the expenses of its day; a corrected attempt after a lost answer shows what was stored before it replaces that. **Categories** are managed from the category panel and work the same way without a preview, and are added as in §10.3: a list to pick from, name and icon (one symbol). If the category was changed meanwhile, its new state is shown and what was typed stays; saving over it takes another tap, dead for a moment. An answer that brings a success from a ledger restored since is told as one to check. When another send of the same change is known to have succeeded, a refusal of this one is not told. Also, with M3: the latest restore, if any, and the backup status.

- **Changes** (from Log or the menu): who changed what and when, grouped by day, newest first. Each item shows the previous and new values of each changed field. Turn on “Include new and discarded entries” to also see entries recorded and requests abandoned before recording. They take the place of the overview and the list, like the search, and closing them goes back to the same place. Older ones are read 50 at a time; when the page reads its lists again, new ones join them on top.
- **Setup**: while there is no ledger, the page asks for its first month, from twelve back to three ahead, its permanent base currency (§7) and the budget (which may be zero), in the place of all else. Waiting entries stay on the device but cannot open the form before the ledger is active. After a lost answer another tap finds out, since a ledger is set up only once, whoever does it. Until the first month comes, the page shows only when that is and the way to the budget.

**Text limits** apply to the value that will be sent after trimming or folding whitespace. Count Unicode code points, not UTF-16 units. Show overlong text so the member can shorten it before saving. Search uses a separate 256-byte UTF-8 limit (§9).

**Amounts** are grouped by thousands. In a field the page repositions existing separators with a native edit where supported, so the cursor stays after the same digit and the browser can undo it. When native replacement is unavailable, regroup after the edit only if its result exactly matches the expected digit change. This fallback may lose the browser's undo history. A comma from the user, including a full-width comma, is accepted only as a thousands separator, however the text arrived. On the main keypad grouping is automatic. A comma typed on a physical keyboard or a misplaced decimal point blocks further digits and submission until erased.

**Closing a dialog**: tap × or the dimmed area, press Escape, or pull down from the handle or title. Scrolling the contents does not dismiss the dialog. If the fields have unsaved changes, the question appears next to ×, with **Keep editing** on the right and **Discard** on the left. Dismissing the question keeps the edits. During a submission or budget preview, the dialog waits for the result before allowing dismissal. A forced close by the browser still leaves outstanding requests to be settled as above. The closing gesture never acts on the page below, which takes no taps for another 400 ms after a dialog closes.

**Unanswered changes**: while an edit may still apply, typing the old value does not cancel it. The page keeps the warning and allows saving the original value against the same version (with a preview for the budget). Only one of the two writes can win. For a shared note or event, a same-version no-op does not prevent an earlier submission from taking effect. A higher version for the same item in the same ledger rules out a late write using the old version. Closing without settling the edit or deletion leaves a reminder to check it.

**Reading**: a refresh reads `/api/ledger`, then all lists side by side, then `/api/ledger` again. Publish the lists only if both ledger reads agree on the epoch, audit ID and server day (§7.4), and every list agrees with the others on its months, entries, totals and the categories and events it refers to: each month loaded has the count and total that Memories has for it, for example, and no entry stands in two months. Otherwise read everything once more before drawing. After a second mismatch, or when a list cannot be read, keep the last complete view and offer a reread without displacing the news of an entry. If the ledger changed, retire the old view instead and follow §10.1. The header always shows the current balance, even above a historical list.

Searches and dialogs opened on their own are not part of that snapshot. Check each response against the epoch of the ledger it was requested for before displaying amounts or updating the editor's known versions. A different epoch invalidates the old lists even if counts and totals agree or another list has already failed. Refresh the ledger, restart an open history at the newest page and close event details and the entry picker rather than reuse their IDs.

Rows and their dialogs retain the member and epoch they were read under. The category editor only offers rows if the response, the dialog and the page all refer to the same epoch. An open dialog always parses and displays amounts in its original currency, even after a refresh replaces the ledger. The editor takes category and event names only from the ledger of its entry. While it is open, a refresh updates the names on offer and keeps the chosen ID. After a conflict, a replacement cannot remove an event that is not yet named from there. The category buttons of a replaced ledger stay on the locked form until the new lists arrive, so a receipt or an Undo from any other ledger, earlier or later, does not open the editor; the page asks to read again and check the list. A receipt that arrives before the first read opens with its category by ID. When the ledger changes, clear old search results, reset the month and merchant suggestions, and drop a chosen category if its ID now has a different name. While the ledger is inactive, hide old lists and the option to add an adjustment.

**Locked page** (§10.1, *Storage*): the message that asks to load it again stays whatever else happens, an open dialog keeps what was typed, and nothing more is sent.

**Language**: Chinese and English are available independently of currency and time zone. The page takes the first language of the device that it has, otherwise Chinese; choose another in the menu to change it for this device. Switching languages reloads the page. The page blocks the switch while it holds the only copy of pending entries. Otherwise, it asks before discarding any unfinished drafts, including those set aside. All words are in one file for each language (`zh.js`, `en.js`), as whole sentences, since the order of their parts differs; the browser formats dates using the server's `timeZone`. The code has no words of its own, and what the page keeps about an entry is a code and never a text. What the members have written, the names of the categories among it, stays as it is. The server answers in English, for the log: the page tells a refusal in its own words, by its `code`.

**Rendering safety**: user text always goes through `textContent` / SVG text nodes. **Recorded by**: `created_by === me.email` shows "me", otherwise the whitelist name (e.g. A/B). Dark mode follows the system; no Service Worker.

### 10.3 Adding an adjustment or category

An adjustment and a category being added each have their own IndexedDB record per member, separate from the entries that wait (§10.1). Every send checks for an outstanding request in that ledger and stores its attempt in one transaction. A dialog opened before another tab claimed the slot cannot start a second request. Reopening resumes the first, with the last content in transaction order, even if the device clock changed. If the record cannot be read or written, nothing new is sent.

If a storage timeout or page lock prevents sending, withdraw only that unsent attempt. If storage fails during withdrawal, the page retries on its next access. Closing it before storage recovers can leave the attempt in doubt. Reuse its ID rather than risking a second addition.

A refusal rules out just its own attempt. A reply or list showing the item in the same ledger settles all its attempts; absence from a list proves nothing. Report what was stored, including any difference from the last attempt. A newer version showing a change or deletion supersedes an earlier success, even after the dialog closes.

A replacement ledger can rule out future writes only for requests already pending before the ledger read. Take the pending snapshots first. A refresh waits at most 250 ms for each snapshot, in parallel, then skips reconciliation for any missing snapshot until a later refresh. This limit does not apply to opening a form or sending a request.

A replacement cannot rule out an earlier write being in the restored snapshot. Ask the member to check the list. Keep the original base currency with each pending adjustment so the message shows the amount as entered. Keep settlement and review markers for 30 days so that a late refusal in another tab cannot contradict either result.

## 11. Code conventions and repository layout

C++26, with Catch2 v3 for the tests. [AGENTS.md](../AGENTS.md) has the conventions for code, errors, comments and commits.

```
nest/
├── include/nest/  lib/  # ledger, storage, Access verification
├── app/server/          # nest-server: HTTP API, static files, health listener
├── app/admin/           # nest-admin: setup (test seed); restore-epoch (M3)
├── app/backup/          # nest-backup (M3): Online Backup + integrity check + manifest + status file
├── asset/brand/         # wordmarks, banners and the license that also covers the web app icons
├── web/                 # the page, served as it is
├── nix/                 # Bazel package.nix, SDK manifests in sdk.nix, NixOS module.nix
├── test/                # C++ unit tests, integration/ (real binaries), web/ (Node), browser/ (Firefox)
└── doc/design.md        # this document
```

The product nixpkgs pin supplies GCC 16.2.0, Crow, glaze, nlohmann_json, SQLiteCpp, jwt-cpp, cpp-httplib and OpenSSL, plus Catch2, Python and Node for the tests. A separate tools pin supplies Bazel 9.2.0, its JDK and LLVM. The [Clang 23.1.3 development shells](../README.md#build-and-test) target the same glibc and libstdc++ as the GCC packages.

Keep aggregates that glaze reflects in named namespaces, even when defined only in a `.cpp` file. Its field-name lookup uses an `extern` variable template that Clang rejects for types in anonymous namespaces. When fixing naming diagnostics on reflected fields, preserve the JSON keys in API responses and audit records.

## 12. Backup and restore

**Planned for M3, not yet implemented.** This section specifies the backup service, status reporting and restore procedure. Today `nest-admin` supports only `setup`.

**Identity**: one static system user per instance: `nest-prod` runs `nest-prod.service` and `nest-backup-prod.service`, `nest-test` runs the test pair; each can access only its own instance's state directory. Different Drive prefixes only separate paths; they are **not** different cloud authorizations (both instances share one rclone authorization).

**Each backup = one set** (`nest-backup-<instance>.service` + timer, daily):
1. Generate a `snapshotId` (UTC timestamp + random suffix) and create a directory **for this run only**, `backup/staging/<snapshotId>/`.
2. **Snapshot**: SQLite Online Backup API → `backup/local/<snapshotId>.sqlite`.
3. **Check result rows**: `PRAGMA integrity_check` must return **exactly one row, `ok`**; `PRAGMA foreign_key_check` must return **zero rows**. Successful SQL execution alone does not pass.
4. **Manifest** (computed from the snapshot itself): `snapshotId`, instance, snapshot time, `epoch`, database SHA-256, last audit ID, live/soft-deleted expense counts, `budget_revision`, the **list of months to check** (`start_month` to the month in the configured time zone at snapshot time) and each month's `remaining`.
5. **Encrypt into staging**: only `<snapshotId>.sqlite.age` and `<snapshotId>.manifest.json.age` are written there. The plaintext database, plaintext manifest and status file never are.
6. **Upload**: first assert the staging directory holds **exactly these two files**; upload and verify the database ciphertext, **then** the manifest ciphertext, to `Nest/<instance>/<snapshotId>/`; check one way against this run's directory (`rclone check --one-way <staging> <remote>/<snapshotId>`). Only full success advances `lastRemoteSnapshotAt` and `lastRemoteSnapshotId`.
7. **Rotate by set**: keep 14 sets locally and 90 in the cloud (per `<snapshotId>/` directory; only incomplete or expired whole sets are deleted).

**Status** (`backup/status.json`, read by `/api/status`):
```
lastAttemptAt, lastLocalSnapshotAt, lastRemoteSnapshotAt, lastRemoteSnapshotId,
lastErrorStage (null|snapshot|integrity|fk|manifest|encrypt|upload|verify), lastErrorAt
```
- **Failures are visible at once**: a failure at any stage records `lastErrorStage`, and the unit exits non-zero to trigger `OnFailure=` (on `nest-backup-<instance>.service`); the backup status shows the error immediately.
- **Staleness alert**: if `lastRemoteSnapshotAt` is older than 48 hours, or **there has never been a cloud success**, show a warning banner when Nest opens, regardless of the starting view.
- Uploading an old snapshot late only covers that snapshot's point in time.

**rclone configuration**: sops provides the initial config; it is copied to a writable file only when absent from the state directory, after which rclone refreshes its own token. Reauthorizing: run `rclone config` again on a trusted device → update sops → delete the old config in the state directory → trigger one backup by hand → confirm the cloud snapshot time advanced. Scope `drive.file`, always the same OAuth client; also verify that historical ciphertexts can be downloaded from the Drive web UI. A self-created client must be published to Production.

**RPO**: daily; with cloud backups succeeding, at most about one day is lost. Both users need to know and accept this.

**Restore (assuming the original host is lost)**:
1. **Trusted device** (holds the age private key): list `Nest/<instance>/` and, starting from the newest, pick the **first complete** snapshot (both files present, manifest decrypts, database SHA-256 matches the manifest); if the newest set is incomplete, report it explicitly and fall back to the previous one. Does not depend on OAuth state on the original host.
2. **Target host**: as the instance's service user, put the decrypted database in an empty directory and start an instance that is **not in the tunnel ingress** (loopback only).
3. **Check**: `integrity_check` returns exactly one row `ok`, `foreign_key_check` zero rows; compare each month's `remaining` and other fields against the manifest's own **month list** (excluding months that began after the snapshot; never comparing with a live original database).
4. **Change the epoch**: `nest-admin restore-epoch --snapshot <snapshotId>`.
5. Reattach the entry point. Both users check the restore details and snapshot time in Nest, clean up old pages and review waiting entries.

**M3 drills**:
- **Offline restore drill**: temporarily enable real backups for the test instance (separate directory, `Nest/test/`), create data spanning months with refunds, deletions and budget changes, and restore it into an unpublished instance following the procedure above.
- **Interactive restore drill**: after a snapshot, record one more entry and **keep its edit page open** on a phone; restore, change the epoch, reattach `nest-test`; record new entries; edit/delete from the old page → must get 409 `ledger_restored` with the new entries unchanged; an entry waiting on the old page is not recorded by itself (§10.1, *restored*). Passing the manifest check does not replace this test.
- After production launch, verify production's own first cloud snapshot.

## 13. Nix / deployment

**Flake outputs**: for `<system>` = `x86_64-linux` or `aarch64-linux`, `packages.<system>.nest` (`nix build .#nest`, also `packages.<system>.default`) ships `nest-server`, `nest-admin` and `share/nest/web`. `nest-backup` is planned for M3. `checks.<system>.nest` builds the same package after evaluating the [NixOS module tests](../nix/module-test.nix). The package's sandbox runs the C++, CLI and Node tests with Bazel, then reruns the CLI tests against the installed files. Neither step needs live keys. The flake also exports GCC and Clang development shells, `formatter.<system>`, `overlays.default` and `nixosModules.default`. On x86-64 Linux, CI runs the [Firefox and strict lint suites](../README.md#build-and-test) in separate `browser` and `lint` shells.

**Building and sources**:
- Build the system on the target host. Check host health and running services before and after switching.
- Pin the public Nest flake input in `flake.lock`. No deploy key is required.
- Offline evaluation needs Nest's source in the local store. Fetch it while online via `nix flake archive` or normal evaluation and include it in the offline upgrade kit.
- No `path:` inputs.

**Bazel dependencies**:

The [offline Bazel package](../README.md#offline-bazel-package) uses the same GCC and C++ SDK as the default development shell. Keep the `aobus_toolchain` commit in `MODULE.bazel` and `flake.nix` identical. Nix uses the locked store copy of that commit for both the offline build helper and Bazel rules. The development shell uses the Git override in `MODULE.bazel`.

If an archive host is unreachable, prepare the vendor snapshot with original archives in a local directory before running the package commands. Bazel still needs the module registry and checks the archive digests. Replace `/absolute/path/to/archives` with a directory containing only the public archives under their original filenames:

```sh
nix build --no-link --impure --expr '
  let f = builtins.getFlake (toString ./.);
  in (f.packages.${builtins.currentSystem}.nest.override {
    distdir = /absolute/path/to/archives;
  }).vendor'
```

After changing flake inputs, run `nix flake lock`. If the Bazel module graph changes, run `nix develop -c bazel mod deps --lockfile_mode=update` while online. Review both lockfiles before vendoring: the vendor and build steps reject missing registry checksums.

After changing the toolchain, Bazel version, module graph, analysis flags or targets, refresh the vendor hash on each native builder:

1. In `flake.nix`, temporarily replace the native system’s entry in `vendorHashes` with `nixpkgs.lib.fakeHash` (for example, `aarch64-linux = nixpkgs.lib.fakeHash;`). Run `nix build --no-link .#nest.vendor` or the local archive command above. Expect a hash mismatch.
2. Replace the fake hash with the reported `got:` value. Bazel’s repository fingerprints can differ even when both architectures use identical sources. A cache hit with another platform’s hash does not verify the dependency set.
3. Build and test the [offline package](../README.md#offline-bazel-package) and its installed programs before committing the platform entry. To roll back, restore the module, flake, both lockfiles and vendor hash together.

**NixOS module**: see the [example](../README.md#nixos). M3 adds `backup.enable` and `backup.remotePrefix` to each instance. The module writes `services.nest.users` to the Nix store, so local users can read member emails and display names.

**Host configuration**
1. Add the public flake input `nest`.
2. Import `nest.nixosModules.default` and enable the instances.
3. `services.cloudflared.tunnels.<id>`: `credentialsFile` from sops (with a `.sops.yaml` rule); `ingress = { "nest.example.com" = "http://127.0.0.1:8470"; "nest-test.example.com" = "http://127.0.0.1:8471"; }`; `default = "http_status:404"`.
4. Allow `nest-server` outbound HTTPS to the configured Access team domain for signing keys and to `api.frankfurter.dev` for foreign exchange quotes. Quotes disclose the date and currency pair, not the amount, merchant or member (§7.6).
5. M3 only: put the age public key and initial rclone config in sops.
6. No changes to inbound firewall rules or unrelated services.

**Manual Cloudflare steps** (walked through when the time comes)
1. Create the Zero Trust team.
2. On a trusted device, `cloudflared tunnel login` / `create` to get the tunnel ID and credentials JSON → sops.
3. Access: two Self-hosted applications (prod/test), a policy with only the two emails, One-time PIN, 30-day session; note each AUD.
4. Once Access is ready, create proxied CNAMEs for both hostnames pointing at `<tunnel-id>.cfargotunnel.com`.
5. Check the home screen icon on both phones. If Access blocks icon requests without a session, use a separate Access application with a Bypass policy **only** for `/icon-180.png`, `/icon-192.png` and `/icon-512.png`. Keep the page and API protected.

## 14. Implementation plan

The table lists milestone scope and acceptance criteria, not test results. Use §15 for the launch decision.

| M | Scope | Exit criteria |
|---|---|---|
| **M0–M2** | The build and its verification on the host, recording with safe retries, budget and carry-over, foreign payments | Implemented |
| **M4 The rest of the page** (before M3) | Recording: without a signal entries are kept, sent later and counted in sight, while the next one is recorded; expenses of every month are offered at its start; a hint when the same amount has just been recorded twice; Travel among the first categories during a journey. Looking: a 12-month trend against the monthly budget, the entries of one category, search (§10.2), the audit log. The setup page, an icon | On real phones, compare the finished page with a notes app. The member who records most enters the same 10 entries of mixed amounts and categories in both, **alternating which goes first**. Time each from the first digit, category or merchant tapped until the device has the entry, not until the server replies (§10.1); for the notes app, to the last character typed. A failed entry counts in the median as slower than every successful one. Report the slowest 3, misfiles and failures separately. Bar: **median ≤ 3 seconds**. The other member records some entries and reads the overview unaided. A key held for half a second still counts, on both phones (Firefox makes no click of it). Added to the home screen, the page has its icon on both. The timings go then |
| **M3 Backup and release** | nest-backup (by set), encrypted upload, one-way check, status, alerts; `nest-admin restore-epoch`; offline restore drill + **interactive restore drill**; production launch | Complete the pre-launch checks in §15 before starting the real ledger, then verify the first production backup |
| Later | CSV export and import; overspending push; opening the page without a network; hiding the shop of a surprise present for some days; a word on what the past month left over | — |
| Not planned | Reading receipts, a calculator on the keypad, a budget per category, spending per member, an allowance per day | — |

The release also includes balance adjustments (§7.7), monthly reminders (§7.8), shared monthly notes and life events (§7.9). Deferred ideas belong in the table.

> The start month does not force a release: until the pre-launch checks pass, use the notes app and back-fill after launch (dates from the start month are valid).

## 15. Real-ledger release checklist

**Before launch**

- [ ] All §8.3 invariants and §8.4 examples pass
- [ ] Trend then summary, and the reverse order, leave identical database contents, audit and results
- [ ] Replay after a lost response across days: one entry, original date, one `expense.create` (real-phone drill)
- [ ] Record several entries offline, then reconnect. Each reaches the ledger once, on its own date. Repeat with IndexedDB enabled, closing Nest before reconnecting and reopening it afterwards
- [ ] Abandon after a lost response: when the original was committed, abandon reports it (one entry); when a confirmed abandon precedes the late original, the original is refused (zero entries); without a network an entry is neither given up nor corrected
- [ ] After a restore, sending and giving up a waiting entry from an old page get 409 `ledger_restored`, never a confirmation
- [ ] After a change of member in one browser, sending, sending again and giving up from the old page get 409 `member_mismatch` and write nothing
- [ ] Two pages in one browser recording at once: both entries are kept and recorded once
- [ ] Of two expense edits based on an old `version`, at most one succeeds; old budget forms after delete-and-recreate and after an adjacent insert both get 409
- [ ] For the same `asOfMonth`, the budget preview equals the actual Δ after saving; submitting across a month gets `preview_stale`
- [ ] After an interrupted migration, reopening finds `user_version=0` and migrates again
- [ ] Bad input (`1.5`, `"100"`, `2027-02-30`, missing fields, out of range) returns 400 and the process survives
- [ ] No valid JWT / not whitelisted / JWKS unavailable → 401 / 403 / 503; on real Access session expiry, the API gets 401 instead of a redirect and a waiting entry completes after sign-in
- [ ] An upload failure is recorded at once and triggers `OnFailure`; a cloud snapshot older than 48 hours, or none ever, raises a warning when Nest opens
- [ ] The integrity check judges result rows (a corrupted test database fails)
- [ ] Pick the newest complete set from Drive → decrypt on a trusted device → restore into an empty instance → the manifest month list checks out (independent of the original host's current state)
- [ ] Interactive restore drill: after the epoch changes, every write from an old page is 409 `ledger_restored` and new entries are unchanged
- [ ] Existing services and DNS records are unaffected before and after deployment
- [ ] The phone test of M4, on the page as released: the median ≤ 3 seconds, and both members accept the result
- [ ] Back-dated (last month) and refund entries work on a real phone
- [ ] A foreign payment converts at the spending date's ECB rate, and with the rate service unreachable it uses a rate for the same pair up to 7 days old or waits without anything being written
- [ ] A monthly bill is offered from the 1st, is recorded only by a tap, and is not offered again in that month
- [ ] Adding, editing and deleting an adjustment changes the balance and subsequent carry-over, not spending or the monthly budget. Replaying the creation never adds it twice
- [ ] Both members can find a shared monthly note and a life event in Search. A stale note edit gets 409 without overwriting the other member's changes
- [ ] Linking expenses to an event leaves balances unchanged. A deleted expense still blocks event deletion and keeps its link on restore

**At launch and afterwards**

- [ ] Freeze schema v1 at launch (§7.5). Update `AGENTS.md` to require new migration steps and replace the pre-release warnings in this document and `README.md`
- [ ] Verify production's first cloud snapshot (§12)

## 16. Open items

1. Access keys older than an hour are refreshed inside the request that finds them stale, so a slow key endpoint delays that request even though the cached keys are still valid. Consider refreshing in the background.
2. `HEAD` on static files other than `/` answers 404.
