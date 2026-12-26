# Nest — Household Ledger: Design and Implementation Plan

> Status: M0 to M2 and M4 are implemented. The test of M4 on real phones and M3 are ahead (§14).
> Date: 2026-12-22
> This is the public, sanitized copy: domains, member names and the deployment host's network details are replaced by examples. Deployment records live in the private deployment configuration repository.
> The page speaks Chinese and English (§10.2, *Language*). UI strings quoted below need not be its exact words.

---

## 1. Motivation

- Two people (members A and B) want one **shared** record of everyday spending, mostly entered on a phone on the spot.
- **A total budget is set per month**; the month's spending draws it down and the remainder (including overspending) carries into the next month. The aims:
  - **Audit**: who recorded or changed each entry, and what changed, is traceable;
  - **Visibility**: at any time, how much is left this month and where the money went.
- Existing tools (Actual's Envelope and Tracking modes both budget per category; Firefly III is heavy; ezBookkeeping's budgets are weak) all need workarounds. Building our own is justified only because the requirements are small, can match our habits, and fit the existing NixOS/rpi/Cloudflare setup. **Whether to continue is decided by the M1a side-by-side test against a notes app and by both people's willingness (§14).**

## 2. Goals / Non-goals

### Goals
1. With the page ready, from the first digit, category or merchant tapped until the phone has the entry (§10.1), **median ≤ 3 seconds**, measured on real phones (§14).
2. One monthly total budget; remainders and overspending carry over continuously.
3. Home page: this month's available, spent and remaining. No allowance per day: it reads as a warning every time.
4. Every entry records who made it; every business command writes one audit record in the same transaction; deletion is soft and reversible.
5. Reports: spending by category, month-to-date versus available, 12-month trend.
6. Self-hosted on the rpi, reachable through Cloudflare Tunnel + Access.
7. Before real use, it has been shown that **the ledger can be restored from cloud snapshots even if the host is lost**.

### Non-goals (MVP)
Income, multiple accounts or double-entry bookkeeping; per-category budgets; a ledger in any currency but yen (spending in yuan is entered in CNY and converted to yen, §7.6); bank or payment sync; native apps; opening the page without a network (one that is open keeps what is recorded, §10.1); live push; multiple households.

## 3. Decision record

| # | Decision | Rationale |
|---|---|---|
| D1 | Build our own; the M1a side-by-side test decides whether to continue | Existing tools all use per-category budget semantics |
| D2 | Named **Nest**; production `nest.example.com`, test `nest-test.example.com` | — |
| D3 | One total budget; change points persist; negative carry-over; refunds booked on the day received | Product rules P1–P5 (§8.1) |
| D4 | Categories describe "where it was spent"; one purchase is never split | Under a total budget, categories are only for insight |
| D5 | C++ backend (Crow + glaze + SQLiteCpp + jwt-cpp + cpp-httplib) | Owner's main language; the backend is thin |
| D6 | CMake + Nix flake | Consumed by nixos-config as a NixOS module |
| D7 | SQLite, one connection, each request's transaction serialized | Two-person scale; simplest correct choice |
| D8 | Deploy on the rpi | The ledger lives on the rpi at home; HTTPS terminates at Cloudflare's edge, so traffic is visible to Cloudflare |
| D9 | Cloudflare Tunnel (**locally managed**) + Access (email OTP) | No inbound port; leaves the host's existing service on 443 alone; routing is declared in Nix |
| D10 | Plain JS + hand-written SVG; no bundler, no CDN | Fewest dependencies |
| D11 | Code conventions follow a trimmed Aobus style | Consistent with the owner's other projects |
| D12 | **The rpi builds its own system**; Nest lives in a **public GitHub repository** (`github:czrocklee/nest`) | Owner's choice; the upgrade gate evaluates every host offline, and a public input matches the existing pi-alehouse with no credentials to distribute; the code holds no secrets or personal data (emails, AUD and credentials stay in nixos-config/sops) |
| D13 | Backups: Online Backup → age encryption → rclone to Google Drive | Off-site; the rpi holds only the public key |
| D14 | `ledger.epoch`: created at setup and changed on restore; every subsequent write carries and checks it | A restore makes IDs, versions and revisions reappear; old pages must not write to the restored data |
| D15 | CNY entries are converted to yen at the ECB reference rate for the spending date and stored with the original amount and rate; budgets and balances stay in yen; the yen amount is not hand-corrected | Spending in China is the only foreign-currency case; card fees are small enough to ignore |
| D16 | M1 is split: M1a delivers the shortest usable entry path and the side-by-side test, M1b the full pending-request protocol | The decision to continue should not wait for a protocol that is only worth building if the answer is yes |
| D17 | Requests that write or settle an entry name the member the page acts for (`X-Nest-Member`); the server refuses a mismatch | Only the server sees the identity a request is actually sent with; a browser that changed member must not record under the wrong name |
| D18 | Choosing a category and recording are separate taps | One more tap, but an unfinished entry cannot be recorded by accident |

## 4. Categories and merchants

Default categories (name and icon can be changed), in this order: 🛒 Groceries and daily goods, 🏪 Convenience stores, 🍜 Dining out, 🚃 Transport, 🏫 School, 🎨 Classes, 🎒 Kids, 🏥 Medical, 💡 Utilities and phone, 📺 Subscriptions, 👕 Clothes, 🛋️ Appliances and furniture, 🎡 Leisure, 🧳 Travel, 🎁 Gifts, ☂️ Insurance, 🏡 Hometown tax, 💴 Pocket cash, 📌 Other. They overlap, so there are rules:

- **First what the money was spent for, then where.** There is none for online shopping, which is a way to buy and not a purpose. Convenience stores are the one exception, since what is bought there is rarely worth telling apart.
- What is used up is Groceries and daily goods, what lasts is Appliances and furniture.
- For the child: toys, clothes and books are Kids; the doctor is Medical, the school School, lessons Classes. The last two stay apart, because one is a must and the other a choice.
- Travel is what has at least one night away, with its tickets; a commute or a day out is Transport and Leisure.
- Presents, treating others and what it costs to send something are Gifts.
- **Stored value is recorded once, when it is topped up, never when it is spent**: a transport card, cash from the machine (Pocket cash), a gift card that pays for subscriptions (Subscriptions, with the shop as the merchant).
- What is withheld from a salary is not recorded. Housing is outside the budget; the school is inside.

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
Cloudflare Tunnel (the rpi connects out; no inbound port)
   ▼
rpi: cloudflared (local configuration generated by NixOS)
       nest.example.com      → http://127.0.0.1:8470   nest-prod.service  (/var/lib/nest/prod)
       nest-test.example.com → http://127.0.0.1:8471   nest-test.service  (/var/lib/nest/test)
       anything else          → http_status:404
     Health checks: 127.0.0.1:9470 / 9471 (separate listeners, not in the ingress)
```

- **Locally managed tunnel**: routes are defined only in NixOS `services.cloudflared.tunnels.<id>.ingress` (the pinned nixpkgs module generates per-hostname rules plus a fallback and runs `tunnel --config=… run` with `credentials.json`). No Public Hostname is configured in the dashboard. DNS records point at the tunnel separately (proxied CNAME → `<tunnel-id>.cfargotunnel.com`).
- **Publishing order**: the Access application and policy first, then the DNS record.
- The host's existing DDNS records, the existing service on 443 and the firewall are **all left untouched**.
- Test and production: same binary, separate ports, separate data directories, separate Access applications (different AUD), separate backup prefixes.

## 6. Security

1. **Edge**: Cloudflare Access stops unauthenticated requests.
2. **Backend JWT verification** (trusting no source):
   - `Cf-Access-Jwt-Assertion`, RS256 only; checks `iss`, `aud` (each instance's own AUD), and `exp`/`nbf` with 60 seconds of skew. `exp` is required.
   - Keys from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`: cached for 1 hour; an unknown `kid` triggers a refresh; fetch attempts are at least a minute apart, which also merges concurrent refreshes; a failed refresh keeps the unexpired cache, and a cache older than 24 hours is unusable; with no trusted key → 503, never a downgrade. Keys are fetched on first use, so startup never waits on the network.
   - The `email` claim must be on the local whitelist (email → display name), otherwise 403.
3. **No identity bypass**: shipped binaries have no development identity option, and the server refuses to start without the Access options. The tests use separate executables (`nest-test-server`, `nest-test-access`) that read the signing keys from a local file but verify assertions the same way; they are built only with the tests and never installed.
4. **Cross-site writes**: only `Content-Type: application/json` is accepted; if an `Origin` header is present it must **equal the instance's configured full origin** (for example `https://nest-test.example.com`, as a browser serializes it: lowercase, without the default port; server option `--public-origin`, module option `publicOrigin`; both required); otherwise 403 `origin_mismatch`.
5. **Caching**: `/api/*` responses carry `Cache-Control: no-store`.
6. **API and the Access session**: every frontend API request sends `X-Requested-With: XMLHttpRequest`, so an expired Access session yields 401 with an HTML body instead of a login redirect (observed on the test domain without a session; a real session expiry is verified in M1b).
7. **systemd hardening**: one static system user per instance, `nest-prod` / `nest-test` (see §12), `StateDirectory`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `NoNewPrivileges`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`. **Listening on loopback only is the hard requirement.** The service must reach out to fetch the JWKS, so `IPAddressDeny` is not used; key fetching is accepted against the actual policy, and no "outbound only" claim is made.
8. **Separate concern**: the deployment host's firewall is reviewed and hardened separately, outside Nest's scope. Nest only listens on loopback and connects out through the tunnel; it does not rely on host inbound rules.

## 7. Data model (SQLite, `STRICT`)

Amounts are integer yen; timestamps are UTC ISO-8601 (`YYYY-MM-DDTHH:MM:SSZ`); dates and months are Asia/Tokyo local values.

### 7.1 Ranges
| Quantity | Range |
|---|---|
| Expense `amount` | `-10,000,000 ≤ amount ≤ 10,000,000`, `≠ 0` (negative = refund) |
| Monthly budget | `0 ≤ amount ≤ 100,000,000` |
| CNY `original_amount` (fen) | `-50,000,000 ≤ original_amount ≤ 50,000,000`, `≠ 0`; the converted `amount` must also satisfy the expense range (§7.6) |
| Amount of a monthly bill | `1 ≤ amount ≤ 10,000,000`, or none (§7.8) |
| Arithmetic | `int64`. JSON/JS `Number` stays exact only while cumulative absolute values are < 2^53: this is a **real-world scale assumption** (two people, yen), not a guarantee derived from the per-entry limit; the server range-checks cumulative results and returns 500 with a log entry when out of range |

### 7.2 DDL

Migration flow in §7.5: connection-level PRAGMAs are set outside the transaction; the DDL below runs in **one transaction**, with `user_version` set **last** in that transaction.

```sql
CREATE TABLE ledger (                         -- single row: setup + budget revision
  id              INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  start_month     TEXT    NOT NULL CHECK (start_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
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
  version     INTEGER NOT NULL DEFAULT 1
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
  amount       INTEGER NOT NULL CHECK (amount <> 0 AND amount BETWEEN -10000000 AND 10000000),  -- always yen
  currency     TEXT    NOT NULL DEFAULT 'JPY' CHECK (currency IN ('JPY', 'CNY')),         -- currency as entered
  original_amount INTEGER CHECK (original_amount <> 0 AND original_amount BETWEEN -50000000 AND 50000000),  -- minor units (fen)
  rate_micro   INTEGER CHECK (rate_micro > 0),                       -- yen per unit × 1,000,000
  rate_date    TEXT    CHECK (rate_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),  -- ECB date of that rate
  category_id  INTEGER NOT NULL REFERENCES category(id),
  event_id     TEXT    REFERENCES life_event(id),
  merchant     TEXT    CHECK (merchant IS NULL OR length(merchant) BETWEEN 1 AND 64),  -- no merchant = NULL, never ''
  note         TEXT    NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  spent_on     TEXT    NOT NULL CHECK (spent_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  version      INTEGER NOT NULL DEFAULT 1,
  created_by   TEXT    NOT NULL,
  created_at   TEXT    NOT NULL,
  updated_by   TEXT    NOT NULL,              -- last member to change it; equals created_by on creation
  updated_at   TEXT    NOT NULL,
  deleted_at   TEXT,                          -- nullable; soft delete
  CHECK ((currency = 'JPY') = (original_amount IS NULL)            -- the conversion fields come together,
         AND (original_amount IS NULL) = (rate_micro IS NULL)      -- and only for a foreign currency
         AND (rate_micro IS NULL) = (rate_date IS NULL)),
  CHECK (original_amount IS NULL OR (original_amount > 0) = (amount > 0))
) STRICT;
CREATE INDEX expense_spent_on ON expense(spent_on, id, amount) WHERE deleted_at IS NULL;
CREATE INDEX expense_created ON expense(created_at) WHERE deleted_at IS NULL;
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
  version    INTEGER NOT NULL DEFAULT 1,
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
2. Parse and run **format-only validation** (types, ranges, calendar, a well-formed `X-Nest-Epoch`).
3. **Epoch**: with no ledger, 409 `ledger_not_initialized`; otherwise `X-Nest-Epoch` must equal `ledger.epoch`, or 409 `ledger_restored`. This comes before any replay answer, so a page from before a restore never gets a request confirmed by the restored database and always goes through human review (§10.1).
4. Compare `request_hash`, the SHA-256 of **canonical form v1**: the fields `nest.expense.v1`, actor, currency, amount as entered, categoryId, merchant (empty when there is none), note and spentOn, in this order, each written as `<byte length>:<UTF-8 bytes>,`. Append `billId` if present (§7.8), then, only for an event link, the literal `eventId` and its UUID. Each appended field uses the same format. An entry without either appends nothing. The hash is stored, so this format never changes once real entries exist; a new one gets a new first field. It depends on the request alone and is computed before the transaction, so the lock is held for less time.
5. Look up `request_id`:
   - abandoned (see *Abandoning a waiting entry* below) → nothing written: 409 `request_abandoned` when this actor abandoned it, 409 `request_id_conflict` when another did.
   - exists with the same hash → **replay**: 200 with the original entry's **current state** (`id`, `version`, `spentOn`, `deletedAt`, `modified: version>1`). The replay itself writes **zero rows, zero audit, zero side effects**: it does not undelete or revert edits, and it does not re-check creation-only conditions such as a date still in range.
   - exists with a different hash (including a different actor) → 409 `request_id_conflict`.
   - absent → step 6.
6. Check the creation conditions (ledger initialized and started, `spent_on` within P5, category exists, any `eventId` names a live event, any `billId` still due for that month) and convert a CNY amount (§7.6); a failure is answered without writing anything. Otherwise insert the expense, write the audit record → 201.

Steps 3 to 6 are one transaction. The rate of a CNY entry is looked up **before** it, since that may ask another server: so a rate that cannot be had stops nothing before step 6, where it is 503 `unavailable`. No rate is looked up for a `requestId` already stored or abandoned.

**Acting member**: every write request carries `X-Nest-Member`, the email the page was loaded for (`/api/me`); emails compare as on the whitelist. The JWT alone decides who the actor is; the header only lets the server refuse. Without it, a page left open while another member signs in on the same browser would resend an entry that never reached the server, and it would be recorded under the wrong name: the request hash cannot catch this, because nothing is stored to compare with.

**Conflict reply**: every 409 `request_id_conflict` carries the current state of what the `requestId` names, under the field of its resource: for an expense `expense`, the entry stored under this `request_id`, or `null` when there is none because another member abandoned it; for a category `categories`, every category (as all category writes answer); for an adjustment `adjustment`, the one stored under it.

**Order of checks on a write**: Access, then the member, origin and epoch headers, and only then the body or query is parsed (400) and the database is consulted. A request from the wrong page or site is refused without being read further.

**Header errors**: a missing or empty `X-Nest-Member`, or an `X-Nest-Epoch` that is missing or not a canonical UUID, is 400 `invalid_input`. Setup (`POST /api/ledger`) carries the member but no epoch.

**Abandoning a waiting entry** (`POST /api/expenses/by-request/{requestId}/abandon`, with `X-Nest-Epoch` and `X-Nest-Member`): the only way to give up or correct an entry that has been sent, since a send without an answer may still land. In one transaction, in this order: the epoch check (409 `ledger_restored`); if an expense or an abandonment with this `request_id` belongs to another actor, 409 `request_id_conflict`; if this actor's expense exists, answer 200 `{status: "stored", expense}` and write nothing; if this actor already abandoned it, answer 200 `{status: "abandoned"}`; otherwise insert into `abandoned_request`, write an `expense.abandon` audit record and answer 200 `{status: "abandoned"}`. Creation checks `abandoned_request` in its transaction (step 5), so a late original either landed before the abandon (which then reports it) or is refused after it. Time never settles an unknown send: a proxy timeout bounds waiting for a response, not whether SQLite committed.

**Update / delete / restore an expense**: the request carries `version`, and the current state is checked too (update and delete require not deleted; restore requires deleted). An **updated** `spent_on` must also satisfy P5. Version and state are read in the same `BEGIN IMMEDIATE` transaction that writes, so no other writer comes between; a difference → 409 `version_conflict` (with the current entry). Success increments `version` and sets `updated_by`/`updated_at` (shown only in the audit view, not in the entry list).

**Categories**: per-row `version`, as above; an update replaces name and icon together. A name is unique among all categories (409 `category_name_taken`). Adding one carries a `requestId`: the same request again adds nothing, also when the category was renamed and its old name is free; if what it added is no longer as this request wants it, 409 `request_id_conflict`. A new category comes last; the order cannot be changed yet. The checks come in this order: epoch, `requestId` or category exists, version, name. The API limits the length of an icon; that it is one symbol is checked by the page alone, for its layout.

**Budget change points**: all change points share `ledger.budget_revision`.
- `GET /api/budget-changes` returns `{revision, changes[]}`.
- `PUT` / `DELETE` must carry `expectedRevision` (required). It is compared with `ledger.budget_revision` in the same `BEGIN IMMEDIATE` transaction that writes; a difference → 409 `budget_revision_conflict` (with the latest list); otherwise apply the change, increment the revision and write the audit record. So sending the same change again never applies it twice.
- The checks come in this order: epoch, revision, whether the ledger allows the change, `expectedAsOfMonth`. The budget of a ledger that has not started can be changed too.
- So "B deletes and recreates" and "B inserts an adjacent change point" both invalidate A's old form.
- A change point's month is immutable and there is no "move"; changing the effective month = delete + add, each checking the revision.

**Restore epoch**: after setup, **every write request** (including the budget preview) must carry `X-Nest-Epoch`. A write first compares it with `ledger.epoch` in the same transaction; a mismatch → 409 `ledger_restored` and nothing is written; the new epoch and the restore details come from `GET /api/ledger`. The frontend must not retry an old command with the new epoch; it reloads and a person reviews. A normal process restart keeps the epoch. This protects against "the whole database went back in time", complementing row `version` and `budget_revision`, whose values may reappear after a restore.

**Connection model**: one SQLite connection per process; one mutex spans each request's transaction (a read request runs all its queries in one read transaction, so aggregates come from a consistent snapshot). Crow handles I/O on several threads; the database is serialized. Other processes use their own connections: `nest-admin`, and the backup, which only reads. `busy_timeout` is set for them.

### 7.4 Audit rules
- **One business command, one audit record**, committed in the same transaction as the change.
- `before_json` / `after_json` snapshot the main entity; side effects (the budget revision before/after) go in `extra_json`.
- Idempotent replays and all GETs write no audit records.

### 7.5 Migration and ledger setup
- Before production, schema v1 changes in place. [Recreate outdated test databases](../README.md#updating-a-test-instance); opening an existing v1 file checks the required tables and columns but does not rerun the DDL or add missing indexes. From launch on, every schema change needs a new migration step.
- On open: set `journal_mode=WAL`, `foreign_keys=ON` and `busy_timeout` outside any transaction.
- Read `user_version`: 0 → `BEGIN IMMEDIATE` → all §7.2 DDL plus the default category seed → finally `PRAGMA user_version=1` → `COMMIT`. A failure midway rolls everything back and reopening still finds 0.
- Setup (`ledger.setup`): one transaction writes `ledger` (with a random `epoch`), the first `budget_change`, and the audit record.
- Test seed: `nest-admin --db PATH setup --start-month YYYY-MM --budget N --actor EMAIL` plus the default category seed can be applied repeatably to an empty database. The test start month is at least one month before the current one, so that last month is a valid date; M1 does not depend on M2's setup UI.
- Restore (`ledger.restore`): `nest-admin restore-epoch --snapshot <snapshotId>` runs on the restored database and, in one transaction, replaces `epoch`, writes `restored_from/at` and the audit record; only then may the entry point be reattached (§12).

### 7.6 Foreign-currency (CNY) entries
- The client sends `currency: "CNY"` with `amount` in fen; the server converts. The ledger, budgets, balances and reports use only the yen `amount`.
- **Rate**: the ECB reference rate (via `https://api.frankfurter.dev/v1/<spent_on>?base=CNY&symbols=JPY`), which for any date returns the latest rate dated on or before it. ECB publishes around 16:00 CET (after midnight in Tokyo), so an entry for today uses the previous business day's rate, and a back-dated entry uses the rate of its date.
- **Conversion**: `amount = round_half_away_from_zero(original_amount × rate_micro / 10^8)` in integer arithmetic (fen × yen-per-yuan × 10^6), but never 0: a non-zero yuan amount converts to at least ±1 yen. A result outside the expense range (§7.1) is 400. The response's decimal rate is parsed as a decimal string, never through floating point. The page does the same sum to show beforehand what an entry will come to.
- **Stored with the entry**: `original_amount`, `rate_micro`, `rate_date`. The yen amount is fixed once stored and is not hand-corrected.
- **Cache and failure**: the server keeps the rates it has fetched in memory: for good when the rate is that of the day itself, otherwise for an hour. A late response never displaces a more recent quote. A failed fetch, including a malformed response, a base other than one CNY, or a quote outside the seven-day window, pauses requests to the service for a minute. While no newer one can be had, the one it already has for that date still counts; without one, the latest rate stored with any entry is used if its `rate_date` is on or before `spent_on` and at most 7 days older; otherwise 503 `unavailable` with nothing written, and the page keeps the entry and sends it again (§10.1).
- **Edits**: PUT replaces the entry's content, and an omitted `currency` means JPY. An unchanged sum of yuan on an unchanged date keeps the stored rate and yen amount, and asks for none. Changing to JPY takes the entered yen amount and clears the three conversion fields. Any other change to a CNY entry resolves the rate as on creation. The page offers no change of currency.
- The rpi's outbound request reveals only that a CNY rate for some date is wanted; it carries no ledger data.

### 7.7 Adjustments

An adjustment puts money into the ledger once, or takes some out: a bonus, savings set aside. It changes the balance from its month on and is carried over like the rest, but it is neither spending nor part of the monthly budget, so both of these stay true to their meaning. (Two budget changes around one month would do the same sum, but are easily forgotten and say nothing about the reason; a negative expense would falsify the spending.)

- It has an amount (positive in, negative out), a reason, which is required, and a date with the rule of an expense (P5). Either member may change or delete any.
- `requestId` makes adding it safe to repeat. The same request returns the adjustment. Different content, a different member or a deletion gives 409 `request_id_conflict` with its current state.
- Changes and deletions carry `version` as for an expense. A deletion is soft, so that a late request never adds the adjustment again; there is no restore.

**Adding an adjustment or category.** Each has its own IndexedDB record per member, separate from the entries that wait (§10.1). Every send checks for an outstanding request in that ledger and stores its attempt in one transaction. A dialog opened before another tab claimed the slot cannot start a second request. Reopening resumes the first, with the last content in transaction order, even if the device clock changed. If the record cannot be read or written, nothing new is sent.

If a storage timeout or page lock prevents sending, withdraw only that unsent attempt. If storage fails during withdrawal, the page retries on its next access. Closing it before storage recovers can leave the attempt in doubt. Reuse its ID rather than risking a second addition.

A refusal rules out just its own attempt. A reply or list showing the item in the same ledger settles all its attempts; absence from a list proves nothing. Report what was stored, including any difference from the last attempt. A newer version showing a change or deletion supersedes an earlier success, even after the dialog closes.

A replacement ledger can rule out future writes only for requests already pending before the ledger read. Take the pending snapshots first. A refresh waits at most 250 ms for each snapshot, in parallel, then skips reconciliation for any missing snapshot until a later refresh. This limit does not apply to opening a form or sending a request.

A replacement cannot rule out an earlier write being in the restored snapshot. Ask the member to check the list. Keep settlement and review markers for 30 days so that a late refusal in another tab cannot contradict either result.

### 7.8 Monthly bills

A bill is an expense that comes every month: a course, electricity. It is known by its category and merchant, and has an amount unless that differs each month. It is only a reminder: **nothing is ever recorded without a tap**, and a bill counts nowhere in the balance.

- It is recorded in a month once the month has an entry of its category and merchant that is no refund and not deleted, whoever made it and however. So nothing links an entry to a bill, and an entry made by hand settles it as well.
- One tap records a fixed amount dated today. The page checks for payments on their way in the same transaction that queues it. The request carries `billId`: after checking for replay, the server checks that the reminder still has that category, merchant and yen amount, and is neither skipped nor paid for the month of `spentOn`. Otherwise it returns 409 `bill_not_due` without writing. This check and the insert share a transaction, so two devices cannot both pay the same outstanding bill. The expense has no link to the reminder afterwards.
- A bill without an amount fills the form. Ordinary entries have no `billId` and may repeat, even with the very same content.
- A bill can be left out for one month (`skipped_month`).
- Reminder changes carry the member and epoch but neither a `requestId` nor a version. PUT adds or replaces by category and merchant. Repeating an identical PUT without an intervening change, or deleting an absent reminder, writes nothing, not even an audit record. With intervening changes the last write wins, including a retry after a lost answer. The page rereads the list after a write rather than publishing a possibly out-of-order reply. Only another change to the same reminder can supersede an unanswered change.

### 7.9 Family memories

Each ledger month through the current one has at most one shared note. An event has a client-generated UUID, a title and an optional story (send an empty string for none). Its inclusive date range starts no earlier than the ledger and can extend into the future. Both notes and stories accept line breaks. The caller sends version 0 to create and the last read version to change or delete. A mismatch returns 409 `version_conflict` with the checked `epoch` and `current`: just the note or event being edited, or null if absent or deleted. A matching write with unchanged content does nothing. Clearing a note keeps its row and increments its version. Deleting an event closes the UUID permanently. Even a soft-deleted expense prevents deletion of its event, since restoring the expense must restore its link.

An expense may name one event independently of its category. Dates guide automatic linking, not manual edits: an advance booking or a later refund can belong to the trip. Moving the event dates does not change links. Omitting `eventId` on an expense replacement removes the link. A batch links 1–200 distinct, live, unlinked expenses to an event. If any expense is missing, already linked, deleted or at another version, the whole batch fails with 409 `version_conflict`. Success updates each expense's version, actor and time, and writes one `event.assign` audit row with the event ID and the resulting expense IDs and versions. Neither links nor memories enter the balance calculation.

## 8. Budget and carry-over semantics

### 8.1 Product rules (confirmed)
| # | Rule |
|---|---|
| P1 | **Setup**: on first start a setup page sets `start_month` and the initial monthly amount (= the first change point). Production is planned for **2027-01**. Before setup, entry endpoints answer 409 `ledger_not_initialized`. While `start_month` is later than the current Tokyo month the ledger is "not started": summary/trend return `{status:"not_started", startMonth}` and entry endpoints answer 409 `ledger_not_started`. The test instance uses a start month before today. |
| P2 | **Change points persist**: setting an amount in month `m` makes it the amount for `m` and every later month until the next change point. Editing or deleting a change point alters later balances (see the P2 preview). The first change point cannot be deleted, and none can be added before `start_month`. |
| P2 preview | Before saving, show: the affected range `[m, next change point)`, each month's `Δbase` in it, and `Δremaining` as of `asOfMonth` (the current Tokyo month at preview time), worded with **absolute months** ("balance as of 2027-01 +¥20,000"). Submit carries `expectedAsOfMonth`; if the current Tokyo month differs when processed → 409 `preview_stale` and preview again. |
| P3 | **Negative carry-over**: overspending reduces the next month's available amount. |
| P4 | **Refunds**: negative amounts, booked on the day received, never back-dated to the original month. |
| P5 | **Date range**: `first day of start_month ≤ spent_on ≤ today in Tokyo` ("today" is the Tokyo date **when the server processes the creation**; replays do not re-check). |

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
| Scenario | Input | Expected |
|---|---|---|
| Months nobody visits | Setup 2027-01 at ¥100,000/month; January spending ¥80,000; nothing in February or March | `remaining(2027-03) = 220,000` |
| Change points persist | January 100k; from March 120k | `base`: Jan 100k, Feb 100k, Mar 120k, Apr 120k |
| Add a February change point | As above, plus 120k from February (March change point kept), no spending | `Δbase`: only February +20k; `Δremaining`: Feb, Mar, Apr all +20k (April balance 440k → 460k); a preview made in February shows "February amount +¥20,000; balance as of 2027-02 +¥20,000" |
| Old form (delete and recreate) | A reads revision=r; B deletes March and recreates it at 90k (revision → r+2); A submits 125k with r | A gets 409 `budget_revision_conflict` with the latest list; March stays 90k |
| Old form (adjacent insert) | A reads revision=r and previews a March change; B adds an April change point; A submits with r | 409, preview again |
| Negative carry-over | January budget 100k, spending 130k | `remaining(Jan) = −30,000`; `available(Feb) = 70,000` |
| Money put in | January budget 100k, adjustment +50k in January, spending 30k | `spent(Jan)` = 30k; `remaining(Jan)` = 120,000; `available(Feb)` = 220,000 |
| Refund | January spending 10k; refund −10k on February 5 | `spent(Jan)` unchanged; `spent(Feb)` −10k |
| Delete a refund | Delete the refund above | February balance **drops** by 10k |
| Tokyo month boundary | Created at UTC `2027-01-31T15:30Z` (Tokyo Feb 1 00:30) with the default date | `spent_on = 2027-02-01` |
| Replay across days | Submitted successfully at Tokyo Jan 31 23:59, response lost; resent unchanged with the same requestId on Feb 1 | 200 replay, original `spent_on = 2027-01-31`, a single entry |
| Soft delete/restore | Delete → restore | Balance rises, then returns; 3 audit records |
| Numeric string | `{"amount":"100"}` | 400 |
| Late original request | A times out before being stored; the phone resends A unchanged; the late A then arrives | Exactly one entry of ¥1,280 (one 201, one 200) |
| Replay after an edit | A is created, then its date is changed to Jan 19; A is replayed | 200 with date Jan 19; 2 expense audit records (1 create + 1 update); the replay writes nothing |
| Midnight preview | At Tokyo Jan 31 23:59, preview raising January's 100k to 120k (`asOfMonth=2027-01`, +20k); submit at Feb 1 00:01 | 409 `preview_stale`; the new preview shows "as of 2027-02 +¥40,000" |
| Old page after a restore | After a snapshot, B is added (id=2, v=1) and its edit page is open on a phone; restore the snapshot and change the epoch; add C (id=2, v=1); the old page deletes B | 409 `ledger_restored`; C unchanged |
| Edited date out of range | Move an entry before the start month or into the future | 400 |

### 8.5 Display rules
- **Shortfall**: when `remaining < 0`, the header, month and breakdown label the balance as over budget and keep the minus sign (e.g. `−¥7,410`). The balance and any visible progress bar use the warning color.
- **Progress bar**: `min(spent / available, 100%)` only when `available > 0` and `spent ≥ 0`; otherwise numbers only. (Example: `available=-5,000` with net refunds `spent=-8,000` → `remaining=+3,000`: no shortfall, no progress bar.)
- **Breakdown**: the overview (§10.2) shows how the `remaining` of the month listed comes about: `carryover + base + adjusted − spent`, with each adjustment by its reason. For a past month the result is called what was left (or short) at the end of that month and carried into the next, since it is no longer there to spend.
- Query range: `start_month ≤ month ≤ current month`; outside → 400; not started: see P1.

## 9. REST API

JSON; identity comes from the JWT; write requests use `Content-Type: application/json`; every request sends `X-Requested-With: XMLHttpRequest`; after setup every write request (including preview) sends `X-Nest-Epoch`; every write request sends `X-Nest-Member` (§7.3). Errors are `{"error":{"code":"...","message":"..."}}`.

| Method | Path | Description |
|---|---|---|
| GET | `/api/me` | `{email, name}` |
| GET | `/api/ledger` | `{status: "uninitialized"\|"not_started"\|"active", startMonth?, epoch?, restoredFrom?, restoredAt?}` |
| POST | `/api/ledger` | `{startMonth, initialBudget}`, with the member and no epoch → 201, as GET / 409 `ledger_initialized` |
| GET | `/api/summary?month=` | `status, month, base, carryover, adjusted, available, spent, remaining`. What each category took is added up from the entries. |
| GET | `/api/trend` | `{status: "active", months[{month, base, spent}]}`: the latest twelve months of the ledger, or all there are, the oldest first. Not started: see P1 |
| GET | `/api/search?q=` | `{count, amount, expenses[]}`: the entries of every month that have each of the words of `q` in their merchant, their note or the name of their category, without deleted ones; `count` and `amount` are of all of them, `expenses` the newest 100. `q` is percent-encoded UTF-8, at most 256 bytes, its words apart by spaces; only A to Z match in either case |
| GET | `/api/expenses?month=&includeDeleted=` | `{month, expenses[]}`, newest first; each entry carries `createdBy` and `createdByName` (the whitelist name). `amount` is always in yen; beside it stand `currency`, as entered, and for CNY `originalAmount` (fen), `rateMicro` and `rateDate`, otherwise null. `month` defaults to the current Tokyo month, here and in the summary; `includeDeleted=true` includes soft-deleted ones |
| POST | `/api/expenses` | `{requestId, amount, currency?, categoryId, merchant?, note?, spentOn, billId?, eventId?}` (`currency` defaults to `"JPY"`; for `"CNY"`, `amount` is in fen) → 201 created / 200 replay / 409 `request_id_conflict` \| `request_abandoned` \| `bill_not_due` \| `ledger_restored` / 503 `unavailable` (no rate) |
| POST | `/api/expenses/by-request/{requestId}/abandon` | Give up a waiting entry (§7.3): 200 `{status: "stored", expense}` / 200 `{status: "abandoned"}` / 409 `ledger_restored` \| `request_id_conflict` |
| PUT | `/api/expenses/{id}` | `{version, amount, currency?, categoryId, merchant?, note?, spentOn, eventId?}` (full replacement; `currency` defaults to `"JPY"`, see §7.6) → 200 / 409 `version_conflict` / 503 `unavailable` (no rate) |
| DELETE | `/api/expenses/{id}?version=` | Soft delete → 200 / 409 |
| POST | `/api/expenses/{id}/restore` | `{version}` → 200 / 409 |
| GET | `/api/memories` | `{epoch, notes[], events[], months[{month,count,amount}], totals[{eventId,count,amount}], anniversary}`. One total per month and per event with live entries, in yen with refunds deducted. The event detail groups its own entries by category. `anniversary` is null or `{spentOn,merchant,note,eventId,amount}`. |
| PUT | `/api/memories/{month}` | `{text,version}` → 200 with the saved note including its month (§7.9) |
| PUT / DELETE | `/api/events/{uuid}` | `{title,note,startsOn,endsOn,version}` / `?version=` → 200 with the event and its new version; deletion with linked entries → 400 |
| GET | `/api/events/{uuid}/expenses` | `{expenses[]}`: all live entries linked to this event, newest first |
| POST | `/api/event-assignments` | `{eventId,expenses[{id,version}]}` → 200 `{count}`; all or none (§7.9) |
| GET | `/api/exchange-rate?date=` | `{rateMicro, rateDate}`: what an entry in yuan of that date would be converted at / 503 `unavailable` |
| GET | `/api/categories` | `{categories[{id, requestId, name, icon, version}], byUse[id], lately[id]}`: all in their own order; their IDs, the most used first; those with two entries or more recorded in the last 24 hours (§10.2) |
| POST / PUT | `/api/categories[/{id}]` | `{requestId, name, icon}` → 201, also for the same request again; `{version, name, icon}` → 200. Both answer with every category, as do 409 `request_id_conflict` \| `version_conflict` \| `category_name_taken` |
| GET | `/api/merchants` | `{merchants[{name, categoryId}]}`: those of the entries, latest first; one used with several categories is there once for each |
| GET | `/api/adjustments?month=` | `{month, adjustments[{id, requestId, amount, reason, madeOn, version, createdBy, createdByName, deletedAt}]}`, latest first, without deleted ones |
| POST | `/api/adjustments` | `{requestId, amount, reason, madeOn}` → 200 / 409 `request_id_conflict` (with `adjustment`) |
| PUT / DELETE | `/api/adjustments/{id}` | `{version, amount, reason, madeOn}` / `?version=` → 200 / 409 `version_conflict` (with `adjustment`) |
| GET | `/api/bills` | `{month, bills[{id, categoryId, merchant, amount, skippedMonth, isRecorded}]}`, `month` being the current one, which `isRecorded` is about (§7.8) |
| PUT / DELETE | `/api/bills`, `/api/bills/{id}` | `{categoryId, merchant, amount?, skippedMonth?}` / no body → 200 with every bill |
| GET | `/api/budget-changes` | `{revision, changes[{effectiveMonth, amount, setBy, setByName, setAt}]}` |
| POST | `/api/budget-changes/preview` | `{expectedRevision, op: "put"\|"delete", month, amount?}` → `{asOfMonth, affectedFrom, affectedUntil, deltaBase, deltaRemainingAsOf}`, `affectedUntil` being the next change point (not affected itself) or null; read-only, revision mismatch → 409 |
| PUT | `/api/budget-changes/{month}` | `{expectedRevision, expectedAsOfMonth, amount}` → 200 `{revision, changes[]}` / 409 `budget_revision_conflict` \| `preview_stale` |
| DELETE | `/api/budget-changes/{month}?expectedRevision=&expectedAsOfMonth=` | As above; deleting the first change point → 400, one that does not exist → 404 |
| GET | `/api/audit?before=&includeRecording=` | `{entries[{id, at, actor, actorName, command, before, after}], hasOlder}`: 50 commands, the latest first, from those before the ID `before` on. `before` and `after` are the records of §7.4 as they were written, or null. `expense.create` and `expense.abandon` are there only with `includeRecording=true` |
| GET | `/api/status` | Backup status (§12) |

The health check is not on the API port: a separate loopback port serves `GET /healthz` and is not in the tunnel ingress.

HTTP mapping: validation failure 400, unauthenticated/invalid JWT 401, not whitelisted or a foreign origin 403 (`forbidden`, `origin_mismatch`), not found 404, conflicts 409 (`request_id_conflict`, `request_abandoned`, `bill_not_due`, `version_conflict`, `budget_revision_conflict`, `preview_stale`, `category_name_taken`, `ledger_restored`, `ledger_initialized`, `ledger_not_initialized`, `ledger_not_started`, `member_mismatch`), JWKS or exchange rate unavailable 503, database busy 503 (`busy`; the client treats the outcome as unknown), wrong method 405 (`method_not_allowed`). Each conflict has its own `code`, since the client acts on it; a generic `conflict` is never sent for these cases. **A bad request is always 4xx and never ends the process.**

## 10. Frontend (PWA)

No build step: `index.html`, ES modules, styles for the page, entry form, overview and dialogs, `manifest.webmanifest`, and the icon for the home screen (`icon.svg`, and as PNG for the manifest and for iOS). The built-in category symbols have matching illustrations; other symbols display as entered.

A phone may fetch the icon without the session of the browser and then get the login page of Access. If it shows none, let `/icon-180.png`, `/icon-192.png` and `/icon-512.png` through without a login (an Access application for these paths with the policy Bypass); they say nothing about the ledger.

`app.js` reads the lists and puts the page together. Modules never import each other in a circle: what those below need from above, such as reading the lists anew, `app.js` gives them as `app` of `page.js`. Another module can read an imported variable but not set it, so each has one owner: `page.js` holds what the server said, `form.js` the drafts, `sending.js` the entries that wait. `entry.js` has the rules that need neither the page nor the server, where unit tests reach them.

### 10.1 Entry, and the entries that wait
```
┌──────────────────────────────┐
│ Left      Month Record Log  ⋯ │  ← three views; Record starts in the middle
│ ¥56,800                       │  ← the current balance opens this month
│ 🛒 🏪 🍜 🚃                   │
│ 🏫 🎨 🎒 🏥                   │  ← a tap chooses, in any order
│ 💡 📺 👕 ⋯                    │  ← ⋯: the other categories, and managing them
│ [711] [Summit]  [＋Merchant]  │  ← optional; the merchants of the chosen category
│ Today ▾  [Refund ✕] [¥] 1,280 │  ← [¥] changes to yuan; the mark tells of a draft that did not begin here
│ [ keypad ]                    │
│ [ Record 🛒 Groceries 711 ¥1,280 ] ← the only way to submit
├──────────────────────────────┤
│ Recorded: 711 ¥1,280   Undo   │
│ Today Thu       2      ¥1,760 │  ← totals cover the day, not just this preview
│ 🛒 711 Groceries   me  ¥1,280 │
│ 🍜 Dining out       B    ¥480 │
└──────────────────────────────┘
```

**Keypad**: the page has its own number keys above the Record button, because the phone's keyboard would cover them; only a new merchant name opens the phone's keyboard. Receipts appear below the Record button, and choices are redrawn only when they change, so no key moves or is replaced during an entry. After each entry its message shows the seconds from the first digit, category or merchant tapped until the device has the entry, which is when the member is done with it, for the phone test of M4. The page keeps these per member and tab. Erasing the amount does not restart the clock. Clearing the timings asks before discarding unfinished drafts, including those set aside. A correction with an existing timing sample keeps it. An entry given up counts as failed, and the verdict uses the exact median.

**Messages** travel with the active view, in the page rather than over navigation or keys. The receipt is separate from news of changes made in a list or dialog, and from outstanding duplicate checks. Tap a confirmed receipt to edit that entry; Undo deletes it as in its dialog. New actions take no taps for 400 ms. Success messages go after six seconds, though not while the page is hidden, a dialog is open or an entry is being sent. A problem stays until settled or dismissed. Starting the next entry clears its predecessor's receipt and any warning that lists could not be read; it does not dismiss a warning that an earlier entry has been changed or deleted.

**Entry**: the amount, category, merchant and date are filled in any order, and "Record" submits. It is disabled until there is an amount and a category, says which is missing, and otherwise shows the category, merchant, amount and, when not today, the date it will record; only a long merchant is cut off. Tapping a category never submits: in the M1a trial on a phone it was taken for a choice, and a half-typed amount would have been recorded. The merchant is optional: once a category is chosen, the row below offers its merchants, the latest first, and a tap fills one in or takes it back. The row can be swiped to the older ones; the field for another one stands after it, small until it is used, and shows only a merchant the row does not. It is put together when a category is chosen or something is typed, starting from the latest again, and never because a refresh brought news, so that no merchant moves under a finger; a double tap in it counts once. While a merchant is typed, the row offers those that start like it, the category's own first and then those of other categories; names are compared as SQLite's `NOCASE` does. When another category is chosen, a merchant picked from the row goes unless it is known there too; one that was typed, or that came with a refund or an entry given back, stays. The row keeps its height when empty. A recorded entry's merchant is offered at once, since the next entry may come before the refresh. "Today ▾" offers today, yesterday, the day before and a picker for any date from the first day of the start month to today (back-dating). An empty form follows the Tokyo date; once begun, a draft keeps its date across midnight. If midnight passed since the last key and the page has not refreshed, the first tap on Record updates the date label instead of recording. A refund starts from the entry it is about: "Refund" in that entry's dialog fills the form with its amount (negative), category and merchant, dated today. The amount can be lowered for a part. It is an entry of its own, without a link to the first; a mark beside the amount shows that it is a refund. The dialog does not turn an expense into a refund or back: next to "Refund", that was easily taken for the way to record one, and changed the balance by twice the amount. Money back for something never recorded is an adjustment (§7.7).

**Yuan**: a tap on the ¥ before the amount changes to yuan and back; the digits typed stay as far as they fit. The "00" key is the decimal point then. The Record button shows both sums ("86.5元 ≈ ¥2,084"); while the rate cannot be had it shows the yuan alone, and the entry can be recorded nevertheless. A quote dated before the entry day is provisional. The page asks again on return or reconnection, or on the next estimate after a minute. The previous estimate for that date stays visible until a new quote arrives, even offline. ¥ stands for both currencies, so yuan are never written with it alone: 元 in Chinese, CN¥ in English. The next entries start in yuan too, until the member changes back or the day ends, also on a page that stays open: left on for longer, it would record yen as twenty times as much. A sum that comes to more yen than the ledger takes cannot be recorded. In the list an entry counts in yen, with the yuan in small print; its dialog changes the yuan.

**Waiting entries.** Recording is done for the member once the device has the entry: the form is free for the next one at once, and the page sends by itself. Every member has a list of waiting entries in IndexedDB, under their email. An entry holds the exact request body (`requestId`, `currency`, the signed amount in yen or fen, category, merchant, and `spentOn`, which is fixed at the tap), the member, the epoch, the category's name for display and, when a person has to decide, a **finding**. Every change of the list is one readwrite transaction that re-reads it first: IndexedDB runs those one at a time across all pages of the origin and reports when the change is stored. A Safari tab and the installed app may have separate storage, so they may not share a list; between devices only the ledger reconciles.

**Any waiting entry may be in the ledger already**, since an answer can be lost at any time, also with the page. Two things follow. Sending one again is always right, because the server records a `requestId` once (§7.3): every page may send whatever waits, without asking first. And only the server's word that it is recorded, or a member who drops or corrects it after the server has given it up for good, takes one out of the list. Once an entry has to wait, the page asks the browser not to clear the list away to save space.

- **Sending**: one entry at a time, the oldest first, each with its own body unchanged. Without any answer the round ends there, as the others would only wait as long. What is left is sent again after 5, 15, 30 and then every 60 seconds, and at once when the network is back, when the page is shown again and with every new entry.
- **What is shown**: "Recorded" as soon as the server has confirmed. An entry whose first send fails, or takes more than 2 seconds, is told once ("not synced yet; it stays on this device and will be sent"), and counted separately. Tap the count to open the waiting list. Entries still on their way to this ledger appear on their spending day too, once that month is loaded. Neither the balance nor daily totals include them. Entries that got through later are told together, unless one of them needs the member: that is told instead.
- **A tap on a waiting entry** offers to send it now, to correct it or to give it up. The last two first ask the server to abandon it (§7.3), so that a late original can never land beside the corrected one. If the server has it after all, the page says that it is recorded. **Without a network an entry can therefore be neither corrected nor given up**; the page says so and it goes on waiting. An entry that comes back to be corrected stays in the list, unseen while it is in the form, until the corrected one takes its place in one transaction: signing in, a reload or a closed page in between loses nothing, and of two pages that correct it only one replaces it. The other must choose to start a separate entry before Record can add anything.

What an answer to a send means:

| Answer | Then |
|---|---|
| 201 / 200 JSON with this `requestId` | Out of the list. If it was deleted or changed since (`deletedAt`, `modified`), the page says that instead of "recorded" |
| 409 `request_abandoned` | Finding *abandoned*. The answer to giving it up was lost or is still on its way, or another page has just done it; the member may have wanted to correct it, so it is offered again |
| 503 `unavailable`, no answer, a timeout, another 5xx, anything that is not a reply of Nest | It goes on waiting |
| 400, 403, 409 `ledger_not_initialized` / `ledger_not_started` / `bill_not_due` | Finding *refused*, with the `code` |
| 409 `ledger_restored` | Finding *restored*. It is never sent under the new epoch by itself: the member looks through the list and records it again, as a new entry, or drops it. The replacement rejects sends under the old epoch (§7.3 step 3) |
| 409 `request_id_conflict` | Finding *conflict*, with what holds the `requestId`. Only a bug leads here; it is logged. No send of this entry was or will be stored (§8.3 invariant 7) |
| 401 | Sending stops. "Sign in" loads the whole page anew and so leads through the login (in another tab when the list is only in memory); the entries are sent after that |
| 409 `member_mismatch` | Sending stops: another member has signed in. The entries wait for their own |

An entry with a finding is not sent any more. The waiting list counts it as not recorded, the page shows it when it is loaded, and it can be corrected or dropped: *refused* after an abandon, since an earlier send may still land, the others after asking `/api/me` whether the member is still the one signed in. The first finding stays: no later answer, not even a 201 from before a restore, takes the decision away. Only *refused* gives way, to one that is final: after a restore the abandon is refused as well.

A replacement ledger puts the outstanding batch from the previous epoch up for review. Only epochs known before the ledger read can be ruled out by its answer. Recheck that decision inside the storage transaction that would remove a confirmed entry: a late success proves nothing about the restored ledger.

An uninitialized database has no epoch and is not evidence of a replacement. If the original database comes back, it can take new entries immediately. An existing *restored* finding still needs a decision. Before dropping or replacing that request in its original epoch, even if the form was opened in a different one, check the original ID through the abandon operation (§7.3). If the entry was already stored, do not add another.

**Who may send**: a different member signed in on the same browser neither sees, sends nor drops the entries of the other. The page cannot see a change of member by itself, so the server enforces this through `X-Nest-Member` (§7.3). The page keeps the member it was loaded for. If it holds the only copy of waiting entries, a change of member never reloads it. Sign back in as the original member in another tab.

**Storage**: a request to it that stays unanswered for 5 seconds may still take effect. When that happens to an entry on its way out of the form or back into it, the page locks until it is loaded again and reads what the list holds. An entry that the device refuses, having no space, stays in the form, and the page says why. A failure while sending is harmless, since the entry is only sent again. If the list cannot be read at the start (some private modes), entries may be waiting unseen: the page says so and offers to reload or to go on. Going on keeps the list in memory, and every notice about a waiting entry warns that closing the page loses it.

**Drafts that make room**: correcting an entry, starting a refund and filling in a bill set aside what was in the form; it returns when that entry is done, on its own clock. Opening the same bill or refund again keeps the amount being typed. Starting another can replace an untouched suggestion of the same kind, but sets aside one that was edited. A draft that the member did not begin in the empty form has a mark beside the amount: a refund, a bill, an entry not recorded, one not finished. Without it a returning draft looks like the entry just recorded. A tap on the mark drops the draft, with confirmation for an unfinished ordinary entry or an edited suggestion; an entry that was being corrected stands in the waiting list again. When an unfinished amount returns, the first digit that would extend it asks whether to continue that amount or start a new entry with the digit and keep the unfinished one for later. Whenever another draft comes into the form, the form takes no taps for 400 ms, so that the second half of a double tap cannot record or change it.

### 10.2 Other pages
- **Navigation**: Month, Record and Log are separate views. The page opens on Record unless this device remembers another view. Tap a tab, use the arrow keys or swipe horizontally. The keypad, Record button, merchant strip, trend and dialogs never start a page turn. A short drag cancels. Switching views keeps the draft, the month under review and the reading position. Tap the active Log tab to return to today. Escape or browser Back closes Search or Changes and returns to the previous view.
- **Log**: group entries by the Tokyo date of spending, newest day first. Each subtotal includes confirmed expenses and refunds, not deletions, adjustments or unsynced entries. The three-row preview on Record uses the same totals. Log can jump to days in the last week and extend the list backwards by month. Loading a month here does not change Month. The link to this month's deleted entries opens Month with deleted entries included.
- **Overview**: Month shows the selected month's balance (tap for the breakdown, §8.5), ways to the budget and to a new adjustment, the trend and what the budget was spent on, with that month's entries below. Each category has the number of its entries and a bar, as long as its share of the largest one, and opens into its merchants, with entries that name none together; refunds are taken off. Of more than six categories the smaller ones fold into one row. A row opens in place, and those above it never move. A past month offers neither the budget nor an adjustment, since both act on the balance of today, but a way back to the current month.
  - A button at the bottom of Month and Log brings back the form as it was left. A refund and an entry given back to correct bring it back too. For 400 ms after any of these the form takes no taps.
  - **Trend**: the spending of the latest twelve months as bars, with a dashed line at the budget of each month. A tap on a bar lists that month. The trend stands first, so that no bar moves when the month changes. It is hidden while the ledger has only one month.
  - **The entries behind a row**: a category that is open offers all of its entries, and each merchant in it its own; a tap lists only these and goes there. A second tap, and not opening the category, does this, so that nobody wonders later where the other entries are. Above the list stand what it is about, what that comes to and a way back to all entries. It is whole again in another month, in another ledger and beside the form.
  - **Search**: takes the place of the overview and the list, and finds entries of every month as one types (`/api/search`). What was found opens like any entry, and is searched again after a change. Dates of another year have it.
- **Category panel**: always twelve places, so that more categories do not push the record button down. The first eleven hold the most used and the last one ("⋯") leads to the rest and back; a selected category of the rest shows in that last place. After the rest comes "Manage categories"; beyond 21 categories the rest scrolls. The order counts the expenses recorded in the three months before the current one, by the time of recording and as they were recorded, which the audit log keeps: neither this month's entries, nor back-dated ones, nor changes of old ones move a button, since buttons that move after every entry would be tapped wrongly. One exception: a category of the rest that got two entries within the last 24 hours, as on a journey, has the eleventh place meanwhile. The order never changes during an entry or while the rest is open, and when it does the panel takes no taps for 400 ms. A name that does not fit is cut off; the record button shows it in full. For 400 ms after the panel changed between the most used and the rest it takes no taps.
- **Memories** (§7.9): Month offers a shared note, marked by a dot in the trend, and a recap. The recap counts live entries, nets refunds, and uses purchases only for the most frequent merchant and largest amount. Only finished months with a predecessor compare net spending. Search also matches all words in a monthly note or an event's title and story. Year in review links each month back to the ledger. On this day in Log shows one earlier entry with a note or event on the same Tokyo month and day: most recent year, then linked entries first, then highest ID. The year view has the switch for this device.
- **Life events**: the menu lists events and their whole-event totals. Each opens its entries across months and offers linking by month within the event dates. A member may turn on automatic linking on this device during an event. A new draft remembers the choice; it never switches to a different event. Both today and the spending date must be within the event. Tap the banner on a draft to skip the link or on the empty form to stop linking. Bills do not pick up this choice. Refunds and corrections start with the original link within the same ledger. An entry queued offline freezes its event in the request; the notes, event details and batch links themselves are saved online.
- **Bills of the month** (§7.8): the count on Record, Log and the current Month opens the bills that are neither recorded nor left out, nor on their way to be recorded. Each has a button that records it or, without an amount, fills the form. If a confirmed expense or a pending yen entry this month has the same category and fixed amount but no merchant, ask before recording another. That expense alone does not settle the bill. The dialog of an expense with a merchant offers "Every month", which turns the reminder on, changes it or turns it off; a tap on a bill opens the same. Leaving a bill out offers "Undo", and the dialog says so until the month is over. The bills take no taps for 400 ms after they or what stands above them changed, since one tap records. A bill needs a merchant, since a category alone would be settled by any entry in it, and is in yen.
- **The same amount twice**: when one member records the amount that the other recorded within the previous 30 minutes for the same spending month, the second recorder can compare both entries. Within one second the higher entry ID comes second. Both already count. Keep both or delete only the new one. Closing the comparison or starting another entry leaves that pair for later in the same page; a refreshed list that no longer bears it out removes it.
- **Entries**: one month at a time under what was spent in it (refunds taken off), grouped by day; tapping an entry opens a dialog with its amount, date, category, merchant and note, to save or delete it. A row begins with the icon and the merchant, or the category when there is none, followed by the category and the recorder in small print, any note, and the amount. A refund is green. For a pair under review, the row opens the comparison. After a delete a message offers "Undo" (calls restore, under the epoch of the deletion); a "show deleted" switch lists deleted entries, whose dialog only restores. An expense also offers "Refund", which closes the dialog and fills the entry form with a refund of it, dated today. Either member may change any entry; it keeps its recorder.
  - A change is not kept across a reload: it names the version it was made against, so sending it again cannot apply it twice. After a lost answer the dialog stays open, and a `version_conflict` whose entry is one version on and in the wanted state counts as done.
  - The browser can close a dialog even during a change. An answer never reaches a dialog opened since; what became of the changes whose dialog is gone is told by messages, and these follow from what is known, never from the order in which answers arrive:
    - **One success**, that of the change tapped last, with "Undo" after a delete. It is not shown, or ends, once a later version of the entry is known from anywhere: a list, a conflict or the answer to a send.
    - **One problem for each entry**, beside the success: the last refusal, and whether another change may have been applied. A change is in doubt from the moment it is sent until its answer arrives, or until the next version is known to be another one, since the server has then refused it or will. The message ends when nothing is left to say, when a change sent later is in the ledger, or when it is dismissed; it then returns only with news.
  - A refusal speaks for its own send only: while another change is in doubt, the page never says that nothing was saved. Saving the old content is what stops a lost change.
  - Any other `version_conflict` shows the latest state known, with the full date, and keeps what was typed; replacing it takes a separate button, dead for a moment so that a second tap on Save cannot reach it. If the entry was deleted meanwhile, only restoring is offered, as soon as the page learns of it from anywhere; what was typed stays in sight and can be saved after the restore. The fields retain their currency and sign even if the other member changed them; in that case the confirmation shows the signed amount to be saved. The dialog keeps the version its fields were filled from apart from the latest one known: when the content has changed since (also by a restore and an edit of the other member, or after a late restore answer), Save does not send the old fields with the new version, and replacing the other content again takes the separate button. A refund starts only from the latest version known, and only in the ledger the entry was read from.
  - Saving unchanged content sends nothing, unless a change of that version is in doubt or a later version is known. The dialog works beside waiting entries; its messages are apart from the notice.
- **Settings**: the budget change list; before add/update/delete, call preview to show "monthly amount Δ, balance Δ as of <asOfMonth>", then submit with `expectedRevision` and `expectedAsOfMonth`, refreshing and previewing again on 409 (revision or preview_stale). The confirming button replaces the previewing one and is dead for a moment; editing a field takes the preview back. After a lost answer the same change can be confirmed again: one revision on with the wanted state means it was saved. What became of a change whose dialog was closed is told by a message. **Adjustments** (§7.7) are added from the overview and changed or deleted by tapping their row, which stands above the expenses of its day; a corrected attempt after a lost answer shows what was stored before it replaces that. **Categories** are managed from the category panel and work the same way without a preview: a list to pick from, name and icon (one symbol). If the category was changed meanwhile, its new state is shown and what was typed stays; saving over it takes another tap, dead for a moment. An answer that brings a success from a ledger restored since is told as one to check. When another send of the same change is known to have succeeded, a refusal of this one is not told. Also, with M3: the latest restore, if any, and the backup status.

- **Changes** (from Log or the menu): who changed what, the latest first, by day and with the time. Each names the thing changed and tells each field as it was and as it became; an entry that was recorded, or given up before it arrived, is listed only on request, since the list of the month has it. They take the place of the overview and the list, like the search, and closing them goes back to the same place. Older ones are read 50 at a time; when the page reads its lists again, new ones join them on top.
- **Setup**: while there is no ledger, the page asks for its first month, from twelve back to three ahead, and the budget (which may be zero), in the place of all else; the button says both. Waiting entries stay on the device but cannot open the form before the ledger is active. After a lost answer another tap finds out, since a ledger is set up only once, whoever does it. Until the first month comes, the page shows only when that is and the way to the budget.

**Amounts** are grouped by thousands. In a field the page repositions existing separators with a native edit where supported, so the cursor stays after the same digit and the browser can undo it. When native replacement is unavailable, regroup after the edit only if its result exactly matches the expected digit change. This fallback may lose the browser's undo history. A comma from the user, including a full-width comma, is accepted only as a thousands separator, however the text arrived. On the main keypad grouping is automatic. A comma typed on a physical keyboard or a misplaced decimal point blocks further digits and submission until erased.

**Closing a dialog**: tap × or the dimmed area, press Escape, or pull down from the handle or title. Scrolling the contents does not dismiss the dialog. If the fields have unsaved changes, the question appears next to ×, with **Keep editing** on the right and **Discard** on the left. Dismissing the question keeps the edits. During a submission or budget preview, the dialog waits for the result before allowing dismissal. A forced close by the browser still leaves outstanding requests to be settled as above. The closing gesture never acts on the page below, which takes no taps for another 400 ms after a dialog closes.

**Unanswered changes**: while an edit may still apply, typing the old value does not cancel it. The page keeps the warning and allows saving the original value against the same version (with a preview for the budget). Only one of the two writes can win. Closing without settling the edit leaves a reminder to check it.

**Reading**: read the lists side by side. Retry once before drawing if their months disagree, an entry's category is missing, a bill's payment status disagrees with the month's entries, or the trend's spending or budget disagrees with either the current or the listed month's summary. The listed totals must also agree with the entries and adjustments. After a second mismatch, or when a list cannot be read, keep the previous view and offer a reread without displacing the news of an entry. The header always shows the current balance, even above a historical list.

Rows and their dialogs retain the member and epoch they were read under. When the ledger changes, clear old search results, reset the month and merchant suggestions, and drop a chosen category if its ID now has a different name. While the ledger is inactive, hide old lists and the option to add an adjustment.

**Locked page** (§10.1, *Storage*): the message that asks to load it again stays whatever else happens, an open dialog keeps what was typed, and nothing more is sent.

**Language**: the page takes the first language of the device that it has, otherwise Chinese; choose another in the menu to change it for this device. It is fixed while the page is loaded: changing it loads the page again, so no text changes under a finger, and a draft not recorded yet is lost. All words are in one file for each language (`zh.js`, `en.js`), as whole sentences, since the order of their parts differs; dates come from the browser. The code has no words of its own, and what the page keeps about an entry is a code and never a text. What the members have written, the names of the categories among it, stays as it is. The server answers in English, for the log: the page tells a refusal in its own words, by its `code`.

**Rendering safety**: user text always goes through `textContent` / SVG text nodes. **Recorded by**: `created_by === me.email` shows "me", otherwise the whitelist name (e.g. A/B). Dark mode follows the system; no Service Worker.

## 11. Code conventions and repository layout

A trimmed Aobus style: C++26, GCC 15, `.clang-format` copied from Aobus; naming (`_camelCase`, `kCamelCase`, `opt`/`res`); `final`, `noexcept`; `nest::Result<T> = std::expected<T, nest::Error>`; contract macros for programming errors are introduced with the first check that needs one and express programming errors only; third-party exceptions are contained at the adapter; Catch2 v3; Conventional Commits; English comments and documentation; `AGENTS.md`.

```
nest/                    # github.com/czrocklee/nest (public)
├── include/nest/  lib/  # ledger, storage, Access verification
├── app/server/          # nest-server: HTTP API, static files, health listener
├── app/admin/           # nest-admin: setup (test seed); restore-epoch (M3)
├── app/backup/          # nest-backup (M3): Online Backup + integrity check + manifest + status file
├── asset/brand/         # wordmarks, banners and the license that also covers the web app icons
├── web/                 # the page, served as it is
├── nix/                 # package.nix, module.nix
├── test/                # C++ unit tests, integration/ (real binaries), web/ (Node), browser/ (Firefox)
└── doc/design.md        # this document
```

Dependencies, at the versions of the locked nixpkgs: Crow, glaze, nlohmann_json, SQLiteCpp, jwt-cpp, cpp-httplib, OpenSSL; Catch2, Python and Node for the tests; GCC 15.

## 12. Backup and restore

**Identity**: one static system user per instance: `nest-prod` runs `nest-prod.service` and `nest-backup-prod.service`, `nest-test` runs the test pair; each can access only its own instance's state directory. Different Drive prefixes only separate paths; they are **not** different cloud authorizations (both instances share one rclone authorization).

**Each backup = one set** (`nest-backup-<instance>.service` + timer, daily):
1. Generate a `snapshotId` (UTC timestamp + random suffix) and create a directory **for this run only**, `backup/staging/<snapshotId>/`.
2. **Snapshot**: SQLite Online Backup API → `backup/local/<snapshotId>.sqlite`.
3. **Check result rows**: `PRAGMA integrity_check` must return **exactly one row, `ok`**; `PRAGMA foreign_key_check` must return **zero rows**. Successful SQL execution alone does not pass.
4. **Manifest** (computed from the snapshot itself): `snapshotId`, instance, snapshot time, `epoch`, database SHA-256, last audit ID, live/soft-deleted expense counts, `budget_revision`, the **list of months to check** (`start_month` to the Tokyo month at snapshot time) and each month's `remaining`.
5. **Encrypt into staging**: only `<snapshotId>.sqlite.age` and `<snapshotId>.manifest.json.age` are written there. The plaintext database, plaintext manifest and status file never are.
6. **Upload**: first assert the staging directory holds **exactly these two files**; upload and verify the database ciphertext, **then** the manifest ciphertext, to `Nest/<instance>/<snapshotId>/`; check one way against this run's directory (`rclone check --one-way <staging> <remote>/<snapshotId>`). Only full success advances `lastRemoteSnapshotAt` and `lastRemoteSnapshotId`.
7. **Rotate by set**: keep 14 sets locally and 90 in the cloud (per `<snapshotId>/` directory; only incomplete or expired whole sets are deleted).

**Status** (`backup/status.json`, read by `/api/status`):
```
lastAttemptAt, lastLocalSnapshotAt, lastRemoteSnapshotAt, lastRemoteSnapshotId,
lastErrorStage (null|snapshot|integrity|fk|manifest|encrypt|upload|verify), lastErrorAt
```
- **Failures are visible at once**: a failure at any stage records `lastErrorStage`, and the unit exits non-zero to trigger `OnFailure=` (on `nest-backup-<instance>.service`); the settings page shows the error immediately.
- **Staleness alert**: if `lastRemoteSnapshotAt` is older than 48 hours, or **there has never been a cloud success**, the home page shows a warning banner.
- Uploading an old snapshot late only covers that snapshot's point in time.

**rclone configuration**: sops provides the initial config; it is copied to a writable file only when absent from the state directory, after which rclone refreshes its own token. Reauthorizing: run `rclone config` again on a trusted device → update sops → delete the old config in the state directory → trigger one backup by hand → confirm the cloud snapshot time advanced. Scope `drive.file`, always the same OAuth client; also verify that historical ciphertexts can be downloaded from the Drive web UI. A self-created client must be published to Production.

**RPO**: daily; with cloud backups succeeding, at most about one day is lost. Both users need to know and accept this.

**Restore (assuming the original host is lost)**:
1. **Trusted device** (holds the age private key): list `Nest/<instance>/` and, starting from the newest, pick the **first complete** snapshot (both files present, manifest decrypts, database SHA-256 matches the manifest); if the newest set is incomplete, report it explicitly and fall back to the previous one. Does not depend on OAuth state on the rpi.
2. **Target host**: as the instance's service user, put the decrypted database in an empty directory and start an instance that is **not in the tunnel ingress** (loopback only).
3. **Check**: `integrity_check` returns exactly one row `ok`, `foreign_key_check` zero rows; compare each month's `remaining` and other fields against the manifest's own **month list** (excluding months that began after the snapshot; never comparing with a live original database).
4. **Change the epoch**: `nest-admin restore-epoch --snapshot <snapshotId>`.
5. Reattach the entry point. Both users see the restore information and snapshot time on the settings page, clean up old pages, and review waiting entries.

**M3 drills**:
- **Offline restore drill**: temporarily enable real backups for the test instance (separate directory, `Nest/test/`), create data spanning months with refunds, deletions and budget changes, and restore it into an unpublished instance following the procedure above.
- **Interactive restore drill**: after a snapshot, record one more entry and **keep its edit page open** on a phone; restore, change the epoch, reattach `nest-test`; record new entries; edit/delete from the old page → must get 409 `ledger_restored` with the new entries unchanged; an entry waiting on the old page is not recorded by itself (§10.1, *restored*). Passing the manifest check does not replace this test.
- After production launch, verify production's own first cloud snapshot.

## 13. Nix / deployment

**Flake outputs**: `packages.{x86_64,aarch64}-linux.default` (`nest-server`, `nest-admin`, `share/nest/web`; `nest-backup` from M3), `devShells.default`, `checks` (build + ctest; **no** network JWKS fetch, real key fetching is accepted at runtime), `nixosModules.default`.

**Building and sources**:
- **The rpi builds its own system**: `nrb switch` on the rpi, following `UPGRADING.md` (`boot`/`test` are disabled on the rpi; run `check-host-health.py --host rpi` before switching; compare the container inventory).
- Nest is a **public GitHub repository**. nixos-config has `inputs.nest.url = "github:czrocklee/nest"`, pinned in `flake.lock` (same shape as `alehouse`). No deploy key.
- The upgrade gate (`check-upgrade.py eval`) evaluates all hosts offline; evaluating the rpi needs Nest's source in the local store. Like other flake inputs it is fetched while online via `nix flake archive` or normal evaluation, and the offline upgrade kit must include it. Verified in M0.
- No `path:` inputs.

**NixOS module** (multi-instance). The example below is the **target configuration** at the end of M3, not the options available today; each milestone adds its options. See the README for what is implemented now.
```nix
services.nest = {
  enable = true;
  access.teamDomain = "<team>.cloudflareaccess.com";
  users = { "<email-a>" = "A"; "<email-b>" = "B"; };
  timeZone = "Asia/Tokyo";
  instances = {
    prod = { user = "nest-prod"; port = 8470; healthPort = 9470; publicOrigin = "https://nest.example.com";
             access.audience = "<prod AUD>"; backup = { enable = true;  remotePrefix = "Nest/prod"; }; };
    test = { user = "nest-test"; port = 8471; healthPort = 9471; publicOrigin = "https://nest-test.example.com";
             access.audience = "<test AUD>"; backup = { enable = false; remotePrefix = "Nest/test"; }; };
  };
};
```

**nixos-config (rpi) changes**
1. Flake input `nest` (`github:czrocklee/nest`, public).
2. `host/rpi/module/nest.nix`: enable the instances.
3. `services.cloudflared.tunnels.<id>`: `credentialsFile` from sops (with a `.sops.yaml` rule); `ingress = { "nest.example.com" = "http://127.0.0.1:8470"; "nest-test.example.com" = "http://127.0.0.1:8471"; }`; `default = "http_status:404"`.
4. Backups: age public key and initial rclone config in sops.
5. No changes to the firewall, the existing 443 service, or DDNS.

**Manual Cloudflare steps** (walked through when the time comes)
1. Create the Zero Trust team.
2. On a trusted device, `cloudflared tunnel login` / `create` to get the tunnel ID and credentials JSON → sops.
3. Access: two Self-hosted applications (prod/test), a policy with only the two emails, One-time PIN, 30-day session; note each AUD.
4. Once Access is ready, create proxied CNAMEs for both hostnames pointing at `<tunnel-id>.cfargotunnel.com`.

## 14. Implementation plan

| M | Scope | Exit criteria |
|---|---|---|
| **M0 Skeleton and build verification** | Public GitHub repository; flake, CMake, devShell, `.clang-format`, AGENTS.md; a minimal server on the real dependencies (migration transaction, read/write one row, fetch the JWKS once over HTTPS and log the result) | ① x86 build + ctest pass; ② with a **pinned revision not cached before**: `nrb check` and `nrb build` (through sudo) pass on the rpi, and **the full rpi configuration with the test instance builds on the rpi**; ③ on a non-rpi machine, the all-hosts `check-upgrade.py eval` from `UPGRADING.md` passes and the offline upgrade kit includes the input; ④ after switching, the test instance starts on the rpi, reads and writes, keeps its data across a restart, and fetches keys at runtime |
| **M1a Shortest usable path + side-by-side test** | Test instance + Tunnel + Access (test); `nest-admin setup` seed with a start month at least one month back. Server: `POST /api/expenses` for yen (§7.3 order, with replay, member, epoch and origin checks; audit in the transaction; CNY is 400 until M2), `GET /api/categories`, `GET /api/merchants`, `GET /api/expenses?month=`, `GET /api/summary` with the balance fields only (BalanceProjection; the breakdowns come in M4), distinct conflict codes. Page: balance, twelve categories, date picker, expense/refund, merchant buttons plus free-text merchant, the month's entries. A failed or unanswered send is retried unchanged while the page stays open: the whole body with its `requestId` and `spentOn`, the member and the epoch are fixed at the first send and never recomputed, so a retry after midnight is still a replay; closing the page loses it, which is acceptable for synthetic data only | ① two real phones sign in through `nest-test`, see each other's entries with the right recorder; ② the §8.4 balance examples that need no budget change, and creation replay, conflict, member, epoch and bad-input cases, pass as automated tests; ③ on a real phone, **back-date an entry to last month** and **record a refund this month**; ④ **side-by-side test**: each person records 10 entries of mixed amounts/categories on their own phone, timed from the first digit, category or recent merchant tapped to confirmation (for the notes app, to the last character typed), with the same amounts and categories in both, **alternating which of Nest / notes app goes first**; report each person's median, slowest 3, misfiles and failures (separately); a failed entry counts in the median as slower than every successful one; bar: **each person's median ≤ 3 seconds**; ⑤ both agree to continue. **Without ⑤, stop here** |
| **M1b Pending-request protocol** | One pending entry with lookup and abandon; M4 has replaced it by the waiting entries of §10.1, to which these criteria apply | ① **response lost after submit**: refresh → retry across a Tokyo day boundary, counted once, on the original date, actor/requestId unchanged; ② **the retry overtakes the original** (a test hook, only in test builds, pauses before the first creation reaches the database and releases after the retry): exactly one entry in the end; ③ two pages in one browser enter at once: both entries are kept and recorded once; ④ **session expiry**: the API gets 401, not a redirect, and the pending entry completes after signing in again; ⑤ **change of member**: with an entry pending for A, sign in as B in the same browser and retry from A's old page: 409 `member_mismatch`, nothing recorded; signing in as A again completes it under A; ⑥ the M1a test, repeated the same way, still meets its bar |
| **M2 Core semantics** | Setup flow (including not started), budget change points + revision + preview, the remaining Stores, version conflicts and state checks, soft delete/restore, merchants by category, category management, CNY entry with ECB conversion (§7.6), bad input → 4xx | All §8.3 invariants and §8.4 examples pass as table-driven tests (Tokyo clock frozen); the balance difference of adding a February change point (§8.4) is computed and shown correctly; overwriting an old version (§8.3 invariant 4) and an interrupted migration (§7.5) are covered by tests of the implementation, which a model of the counterexamples does not replace |
| **M4 The rest of the page** (before M3) | Recording: without a signal entries are kept, sent later and counted in sight, while the next one is recorded; expenses of every month are offered at its start; a hint when the same amount has just been recorded twice; Travel among the first categories during a journey. Looking: a 12-month trend against the monthly budget, the entries of one category, search by merchant and note, the audit log. The setup page, an icon | The M1a test on the finished page: 10 entries by the member who records most, median ≤ 3 seconds; the other records some and reads the overview unaided. A key held for half a second still counts, on both phones (Firefox makes no click of it). Added to the home screen, the page has its icon on both. The timings go then |
| **M3 Backup and release** | nest-backup (by set), encrypted upload, one-way check, status, alerts; `nest-admin restore-epoch`; offline restore drill + **interactive restore drill**; production launch | Every §15 item checked → start the real ledger |
| Later | CSV export and import; overspending push; opening the page without a network; hiding the shop of a surprise present for some days; a word on what the past month left over | — |
| Not planned | Reading receipts, a calculator on the keypad, a budget per category, spending per member, an allowance per day | — |

Everything planned comes before the release: until then the schema may change in place, and afterwards every new kind of data needs a migration of the real ledger. An idea put off belongs in this table.

> January 1 does not force a release: until §15 passes, use the notes app and back-fill after launch (January dates are valid).

## 15. Real-ledger release checklist

- [ ] All §8.3 invariants and §8.4 examples pass
- [ ] Trend then summary, and the reverse order, leave identical database contents, audit and results
- [ ] Replay after a lost response across days: one entry, original date, one `expense.create` (real-phone drill)
- [ ] Several entries recorded without a network, then with one: each is in the ledger once, on its own date, also when the page was closed in between
- [ ] Abandon after a lost response: when the original was committed, abandon reports it (one entry); when a confirmed abandon precedes the late original, the original is refused (zero entries); without a network an entry is neither given up nor corrected
- [ ] After a restore, sending and giving up a waiting entry from an old page get 409 `ledger_restored`, never a confirmation
- [ ] After a change of member in one browser, sending, sending again and giving up from the old page get 409 `member_mismatch` and write nothing
- [ ] Two pages in one browser recording at once: both entries are kept and recorded once
- [ ] Of two expense edits based on an old `version`, at most one succeeds; old budget forms after delete-and-recreate and after an adjacent insert both get 409
- [ ] For the same `asOfMonth`, the budget preview equals the actual Δ after saving; submitting across a month gets `preview_stale`
- [ ] After an interrupted migration, reopening finds `user_version=0` and migrates again
- [ ] Bad input (`1.5`, `"100"`, `2027-02-30`, missing fields, out of range) returns 400 and the process survives
- [ ] No valid JWT / not whitelisted / JWKS unavailable → 401 / 403 / 503; an expired Access session gives the API 401
- [ ] An upload failure is recorded at once and triggers `OnFailure`; a cloud snapshot older than 48 hours, or none ever, raises a home page alert
- [ ] The integrity check judges result rows (a corrupted test database fails)
- [ ] Pick the newest complete set from Drive → decrypt on a trusted device → restore into an empty instance → the manifest month list checks out (independent of the rpi's current state)
- [ ] Interactive restore drill: after the epoch changes, every write from an old page is 409 `ledger_restored` and new entries are unchanged
- [ ] Production's first cloud snapshot verified
- [ ] Existing services and DDNS on the host are unaffected before and after deployment (per the deployment repository's host acceptance procedure)
- [ ] The phone test of M4, on the page as released: the median ≤ 3 seconds, and both members accept the result
- [ ] Back-dated (last month) and refund entries work on a real phone
- [ ] A CNY entry converts at the spending date's ECB rate, and with the rate service unreachable it uses a rate up to 7 days old or waits without anything being written
- [ ] A monthly bill is offered from the 1st, is recorded only by a tap, and is not offered again in that month

## 16. Open items

1. Initial monthly budget (set on the setup page).
2. Hardening the deployment host's firewall: separate item, does not block Nest.
3. Access keys older than an hour are refreshed inside the request that finds them stale, so a slow key endpoint delays that request even though the cached keys are still valid. Consider refreshing in the background.
4. `HEAD` on static files other than `/` answers 404.
