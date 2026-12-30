// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Migration.h>

#include "SqliteError.h"
#include <nest/Error.h>

#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/Transaction.h>
#include <sqlite3.h>

#include <array>
#include <cstdint>
#include <expected>
#include <format>
#include <span>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>

namespace nest
{
  namespace
  {
    // Schema version 1 as specified in doc/design.md §7.2, followed by the
    // default category seed (§4).
    constexpr auto kSchemaV1 = std::to_array<std::string_view>({
      R"sql(
CREATE TABLE ledger (
  id              INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
  start_month     TEXT    NOT NULL CHECK (start_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  base_currency   TEXT    NOT NULL CHECK (base_currency IN ('JPY', 'CNY', 'USD', 'EUR', 'GBP')),
  budget_revision INTEGER NOT NULL DEFAULT 1,
  epoch           TEXT    NOT NULL,
  restored_from   TEXT,
  restored_at     TEXT,
  created_by      TEXT    NOT NULL,
  created_at      TEXT    NOT NULL
) STRICT)sql",
      R"sql(
CREATE TABLE budget_change (
  effective_month TEXT    NOT NULL PRIMARY KEY CHECK (effective_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  amount          INTEGER NOT NULL CHECK (amount BETWEEN 0 AND 100000000),
  set_by          TEXT    NOT NULL,
  set_at          TEXT    NOT NULL
) STRICT)sql",
      R"sql(
CREATE TABLE category (
  id          INTEGER NOT NULL PRIMARY KEY,
  request_id  TEXT    UNIQUE,
  name        TEXT    NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 32),
  icon        TEXT    NOT NULL CHECK (length(icon) BETWEEN 1 AND 16),
  sort_order  INTEGER NOT NULL,
  version     INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
) STRICT)sql",
      R"sql(
CREATE TABLE month_memory (
  month   TEXT    NOT NULL PRIMARY KEY CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  text    TEXT    NOT NULL CHECK (length(text) <= 500),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0)
) STRICT)sql",
      R"sql(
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
) STRICT)sql",
      R"sql(
CREATE TABLE expense (
  id           INTEGER NOT NULL PRIMARY KEY,
  request_id   TEXT    NOT NULL UNIQUE,
  request_hash TEXT    NOT NULL,
  amount       INTEGER NOT NULL CHECK (amount <> 0 AND amount BETWEEN -10000000 AND 10000000),
  currency     TEXT    NOT NULL CHECK (currency IN ('JPY', 'CNY', 'USD', 'EUR', 'GBP')),
  original_amount INTEGER CHECK (original_amount <> 0 AND original_amount BETWEEN -50000000 AND 50000000
                                 AND (currency <> 'JPY' OR original_amount BETWEEN -10000000 AND 10000000)),
  rate_micro   INTEGER CHECK (rate_micro BETWEEN 1 AND 1000000000),
  rate_date    TEXT    CHECK (rate_date GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  category_id  INTEGER NOT NULL REFERENCES category(id),
  event_id     TEXT    REFERENCES life_event(id),
  merchant     TEXT    CHECK (merchant IS NULL OR length(merchant) BETWEEN 1 AND 64),
  note         TEXT    NOT NULL DEFAULT '' CHECK (length(note) <= 200),
  spent_on     TEXT    NOT NULL CHECK (spent_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  version      INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by   TEXT    NOT NULL,
  created_at   TEXT    NOT NULL,
  updated_by   TEXT    NOT NULL,
  updated_at   TEXT    NOT NULL,
  deleted_at   TEXT,
  CHECK ((original_amount IS NULL) = (rate_micro IS NULL)
         AND (rate_micro IS NULL) = (rate_date IS NULL)),
  CHECK (original_amount IS NULL OR (original_amount > 0) = (amount > 0))
) STRICT)sql",
      // SQLite CHECK constraints cannot read the ledger's base currency.
      R"sql(
CREATE TRIGGER expense_currency_insert BEFORE INSERT ON expense
WHEN (NEW.currency = (SELECT base_currency FROM ledger)) IS NOT (NEW.original_amount IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'expense conversion does not match the ledger currency');
END)sql",
      R"sql(
CREATE TRIGGER expense_currency_update BEFORE UPDATE OF currency, original_amount ON expense
WHEN (NEW.currency = (SELECT base_currency FROM ledger)) IS NOT (NEW.original_amount IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'expense conversion does not match the ledger currency');
END)sql",
      // Keep the list's tie-breaker before amount so the same index also serves the sums.
      "CREATE INDEX expense_spent_on ON expense(spent_on, id, amount) WHERE deleted_at IS NULL",
      "CREATE INDEX expense_created ON expense(created_at) WHERE deleted_at IS NULL",
      "CREATE INDEX expense_rate ON expense(currency, rate_date DESC, updated_at DESC) WHERE rate_date IS NOT NULL",
      "CREATE INDEX expense_event ON expense(event_id, amount) "
      "WHERE event_id IS NOT NULL AND deleted_at IS NULL",
      "CREATE INDEX expense_merchant ON expense(category_id, merchant COLLATE NOCASE) "
      "WHERE merchant IS NOT NULL AND deleted_at IS NULL",
      R"sql(
CREATE TABLE adjustment (
  id         INTEGER NOT NULL PRIMARY KEY,
  request_id TEXT    NOT NULL UNIQUE,
  amount     INTEGER NOT NULL CHECK (amount <> 0 AND amount BETWEEN -100000000 AND 100000000),
  reason     TEXT    NOT NULL CHECK (length(reason) BETWEEN 1 AND 64),
  made_on    TEXT    NOT NULL CHECK (made_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'),
  version    INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by TEXT    NOT NULL,
  created_at TEXT    NOT NULL,
  updated_by TEXT    NOT NULL,
  updated_at TEXT    NOT NULL,
  deleted_at TEXT
) STRICT)sql",
      R"sql(
CREATE TABLE bill (
  id            INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  category_id   INTEGER NOT NULL REFERENCES category(id),
  merchant      TEXT    NOT NULL COLLATE NOCASE CHECK (length(merchant) BETWEEN 1 AND 64),
  amount        INTEGER CHECK (amount BETWEEN 1 AND 10000000),
  skipped_month TEXT    CHECK (skipped_month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  UNIQUE (category_id, merchant)
) STRICT)sql",
      R"sql(
CREATE TABLE abandoned_request (
  request_id   TEXT NOT NULL PRIMARY KEY,
  actor        TEXT NOT NULL,
  abandoned_at TEXT NOT NULL
) STRICT)sql",
      R"sql(
CREATE TABLE audit_log (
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
  extra_json  TEXT
) STRICT)sql",
      "CREATE INDEX audit_expense_created ON audit_log(at, after_json ->> 'categoryId') "
      "WHERE command = 'expense.create' AND after_json ->> 'amount' > 0",
      R"sql(
INSERT INTO category (name, icon, sort_order) VALUES
  ('超市日用', '🛒', 1),
  ('便利店', '🏪', 2),
  ('外食', '🍜', 3),
  ('交通', '🚃', 4),
  ('学校', '🏫', 5),
  ('课外班', '🎨', 6),
  ('孩子', '🎒', 7),
  ('医疗', '🏥', 8),
  ('水电网话', '💡', 9),
  ('订阅', '📺', 10),
  ('衣物', '👕', 11),
  ('家电家具', '🛋️', 12),
  ('玩乐', '🎡', 13),
  ('旅行', '🧳', 14),
  ('人情', '🎁', 15),
  ('保险', '☂️', 16),
  ('税费', '🏡', 17),
  ('零用现金', '💴', 18),
  ('其他', '📌', 19))sql",
    });

    // One query per table naming every column the application reads or
    // writes, so a foreign file that merely claims user_version 1 fails fast.
    constexpr auto kSchemaV1Probes = std::to_array<std::string_view>({
      "SELECT id, start_month, base_currency, budget_revision, epoch, restored_from, restored_at, created_by, "
      "created_at FROM ledger LIMIT 0",
      "SELECT effective_month, amount, set_by, set_at FROM budget_change LIMIT 0",
      "SELECT id, request_id, name, icon, sort_order, version FROM category LIMIT 0",
      "SELECT month, text, version FROM month_memory LIMIT 0",
      "SELECT id, title, note, starts_on, ends_on, version, deleted_at FROM life_event LIMIT 0",
      "SELECT id, request_id, request_hash, amount, currency, original_amount, rate_micro, rate_date, category_id, "
      "event_id, merchant, note, spent_on, version, created_by, created_at, updated_by, updated_at, deleted_at "
      "FROM expense LIMIT 0",
      "SELECT id, request_id, amount, reason, made_on, version, created_by, created_at, updated_by, updated_at, "
      "deleted_at FROM adjustment LIMIT 0",
      "SELECT id, category_id, merchant, amount, skipped_month FROM bill LIMIT 0",
      "SELECT request_id, actor, abandoned_at FROM abandoned_request LIMIT 0",
      "SELECT id, at, actor, command, entity_id, before_json, after_json, extra_json FROM audit_log LIMIT 0",
    });

    // Nest leaves application_id at zero. Another application may claim even a file with no tables.
    Result<> checkApplicationId(SQLite::Database& connection)
    {
      if (connection.execAndGet("PRAGMA application_id").getInt() != 0)
      {
        return makeError(
          Error::Code::IncompatibleDatabase, "not a Nest database: another application has set application_id");
      }

      return {};
    }

    // Checks that every table and column of kSchemaVersion is queryable.
    Result<> verifySchema(SQLite::Database const& connection)
    {
      for (auto const probe : kSchemaV1Probes)
      {
        try
        {
          auto statement = SQLite::Statement{connection, std::string{probe}};
          std::ignore = statement.executeStep();
        }
        catch (SQLite::Exception const& exception)
        {
          auto error = detail::sqliteError(exception, std::format("database does not match schema {}", kSchemaVersion));

          if (error.code != Error::Code::Busy)
          {
            error.code = Error::Code::IncompatibleDatabase;
          }

          return std::unexpected{std::move(error)};
        }
      }

      return {};
    }
  } // namespace

  std::int32_t schemaVersion(SQLite::Database& connection)
  {
    return connection.execAndGet("PRAGMA user_version").getInt();
  }

  Result<DatabaseKind> inspectDatabase(SQLite::Database& connection)
  {
    try
    {
      // One read snapshot for every identification query: separate
      // autocommit reads could see version 0 before another process's
      // migration commits and its schema objects after. The snapshot ends
      // (rolls back) on return, before the caller changes the journal mode.
      auto const snapshot = SQLite::Transaction{connection, SQLite::TransactionBehavior::DEFERRED};

      if (auto const res = checkApplicationId(connection); !res)
      {
        return std::unexpected{res.error()};
      }

      auto const version = schemaVersion(connection);

      if (version == 0)
      {
        // user_version 0 only means no application has set a version; it is
        // a fresh Nest file only if SQLite holds no schema objects at all.
        auto const objects = connection.execAndGet("SELECT count(*) FROM sqlite_schema").getInt64();

        if (objects != 0)
        {
          return makeError(
            Error::Code::IncompatibleDatabase,
            std::format(
              "not a Nest database: schema version is 0 but the file contains {} schema objects; refusing to modify it",
              objects));
        }

        return DatabaseKind::Empty;
      }

      if (version != kSchemaVersion)
      {
        return makeError(Error::Code::IncompatibleDatabase,
                         std::format("unsupported database schema {} (expected {})", version, kSchemaVersion));
      }

      if (auto const res = verifySchema(connection); !res)
      {
        return std::unexpected{res.error()};
      }

      return DatabaseKind::Current;
    }
    catch (SQLite::Exception const& exception)
    {
      if (exception.getExtendedErrorCode() == SQLITE_READONLY_ROLLBACK)
      {
        return makeError(
          Error::Code::Storage,
          "cannot identify database with a hot rollback journal; verify the path and perform offline recovery");
      }

      return std::unexpected{detail::sqliteError(exception, "cannot inspect database")};
    }
  }

  Result<> applyMigrationStep(SQLite::Database& connection,
                              std::span<std::string_view const> const statements,
                              std::int32_t const targetVersion)
  {
    try
    {
      auto transaction = SQLite::Transaction{connection, SQLite::TransactionBehavior::IMMEDIATE};

      if (auto const res = checkApplicationId(connection); !res)
      {
        return res;
      }

      // Re-read under the write lock: another process (server or nest-admin)
      // may have applied this step between the caller's check and now.
      auto const current = schemaVersion(connection);

      // Any writer can set user_version, so a version that someone else
      // committed is trusted only after its schema is checked.
      if (current == targetVersion)
      {
        return targetVersion == kSchemaVersion ? verifySchema(connection) : Result<>{};
      }

      if (current != targetVersion - 1)
      {
        return makeError(
          Error::Code::IncompatibleDatabase,
          std::format("migration to {} expects version {}, found {}", targetVersion, targetVersion - 1, current));
      }

      if (current == 0 && connection.execAndGet("SELECT count(*) FROM sqlite_schema").getInt64() != 0)
      {
        return makeError(
          Error::Code::IncompatibleDatabase, "not a Nest database: version 0 but not empty; refusing to modify it");
      }

      for (auto const statement : statements)
      {
        connection.exec(std::string{statement});
      }

      // Last statement of the step: a crash before COMMIT leaves the old version.
      connection.exec(std::format("PRAGMA user_version = {}", targetVersion));
      transaction.commit();
      return {};
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{
        detail::sqliteError(exception, std::format("migration to version {} failed", targetVersion))};
    }
  }

  Result<> migrateToLatest(SQLite::Database& connection)
  {
    return applyMigrationStep(connection, kSchemaV1, 1);
  }
} // namespace nest
