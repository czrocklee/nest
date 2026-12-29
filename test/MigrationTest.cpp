// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Migration.h>

#include "TestSupport.h"
#include <nest/Database.h>

#include <SQLiteCpp/Database.h>
#include <SQLiteCpp/Exception.h>
#include <catch2/catch_test_macros.hpp>
#include <sqlite3.h>

#include <array>
#include <cstdint>
#include <filesystem>
#include <format>
#include <string>
#include <string_view>

using nest::test::codeOf;
using nest::test::countRows;

namespace
{
  constexpr auto kInsertLedger = "INSERT INTO ledger (id, start_month, epoch, created_by, created_at) "
                                 "VALUES (1, '2027-01', 'epoch', 'a', 't')";
} // namespace

TEST_CASE("Database::open - fresh file reaches the current schema with default categories")
{
  auto const directory = nest::test::TempDirectory{};
  auto const path = directory.path() / "nest.sqlite";

  auto databaseRes = nest::Database::open(path);
  REQUIRE(databaseRes.has_value());

  (*databaseRes)
    ->exclusive(
      [](SQLite::Database& connection)
      {
        CHECK(nest::schemaVersion(connection) == nest::kSchemaVersion);
        CHECK(countRows(connection, "category") == 19);
        CHECK(connection.execAndGet("PRAGMA journal_mode").getString() == "wal");
        CHECK(connection.execAndGet("PRAGMA foreign_keys").getInt() == 1);
      });
}

TEST_CASE("Database::open - reopening a migrated file does not reseed")
{
  auto const directory = nest::test::TempDirectory{};
  auto const path = directory.path() / "nest.sqlite";

  REQUIRE(nest::Database::open(path).has_value());
  auto databaseRes = nest::Database::open(path);
  REQUIRE(databaseRes.has_value());

  (*databaseRes)->exclusive([](SQLite::Database& connection) { CHECK(countRows(connection, "category") == 19); });
}

TEST_CASE("Database::open - the v1 schema must include the base currency, notes, event tombstones and expense links")
{
  for (auto const* statement : {"ALTER TABLE ledger RENAME COLUMN base_currency TO other_currency",
                                "DROP TABLE month_memory",
                                "ALTER TABLE life_event RENAME COLUMN deleted_at TO removed_at",
                                "ALTER TABLE expense RENAME COLUMN event_id TO other_id"})
  {
    CAPTURE(statement);
    auto const directory = nest::test::TempDirectory{};
    auto const path = directory.path() / "nest.sqlite";
    {
      auto databaseRes = nest::Database::open(path);
      REQUIRE(databaseRes.has_value());
      (*databaseRes)->exclusive([&](SQLite::Database& connection) { connection.exec(statement); });
    }

    CHECK(codeOf(nest::Database::open(path)) == nest::Error::Code::Conflict);
  }
}

TEST_CASE("Schema - expenses have an optional foreign key to an event")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();
  connection.exec(kInsertLedger);
  connection.exec("INSERT INTO expense (request_id, request_hash, amount, category_id, spent_on, "
                  "created_by, created_at, updated_by, updated_at) "
                  "VALUES ('r', 'h', 1, 1, '2027-02-01', 'a', 't', 'a', 't')");
  CHECK(connection.execAndGet("SELECT event_id FROM expense").isNull());
  auto const* link = "UPDATE expense SET event_id = '01234567-89ab-cdef-0123-456789abcdef'";
  CHECK_THROWS_AS(connection.exec(link), SQLite::Exception);
  connection.exec("INSERT INTO life_event (id, title, starts_on, ends_on) "
                  "VALUES ('01234567-89ab-cdef-0123-456789abcdef', 'Trip', '2027-01-30', '2027-02-02')");
  CHECK(connection.exec(link) == 1);
}

TEST_CASE("applyMigrationStep - a failing statement rolls back the whole step and keeps the old version")
{
  auto const directory = nest::test::TempDirectory{};
  auto const path = (directory.path() / "interrupted.sqlite").string();

  {
    auto connection = SQLite::Database{path, SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};
    constexpr auto kInterrupted = std::to_array<std::string_view>({
      "CREATE TABLE ledger (id INTEGER NOT NULL PRIMARY KEY) STRICT",
      "CREATE TABLE budget_change (broken",
    });

    CHECK(codeOf(nest::applyMigrationStep(connection, kInterrupted, 1)) == nest::Error::Code::Storage);
  }

  auto connection = SQLite::Database{path, SQLite::OPEN_READWRITE};
  CHECK(nest::schemaVersion(connection) == 0);
  CHECK(countRows(connection, "sqlite_schema") == 0);

  REQUIRE(nest::migrateToLatest(connection).has_value());
  CHECK(nest::schemaVersion(connection) == nest::kSchemaVersion);
}

TEST_CASE("Schema - storage rejects REAL amounts, NULL months, empty merchants, and empty icons")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();
  connection.exec(kInsertLedger);

  auto const insertExpense = [&connection](std::string_view const amount, std::string_view const merchant)
  {
    connection.exec(std::format(R"sql(
INSERT INTO expense (request_id, request_hash, amount, category_id, merchant, spent_on,
                     created_by, created_at, updated_by, updated_at)
VALUES ('r1', 'h', {}, 1, {}, '2027-02-01', 'a', 't', 'a', 't'))sql",
                                amount,
                                merchant));
  };

  CHECK_THROWS_AS(insertExpense("1.5", "NULL"), SQLite::Exception);
  CHECK_THROWS_AS(insertExpense("100", "''"), SQLite::Exception);
  CHECK_THROWS_AS(insertExpense("100", "'" + std::string(65, 'm') + "'"), SQLite::Exception);
  CHECK_THROWS_AS(
    connection.exec("INSERT INTO category (name, icon, sort_order) VALUES ('x', '', 13)"), SQLite::Exception);
  CHECK_NOTHROW(insertExpense("100", "'Summit'"));

  CHECK_THROWS_AS(
    connection.exec("INSERT INTO budget_change (effective_month, amount, set_by, set_at) VALUES (NULL, 1, 'a', 't')"),
    SQLite::Exception);
}

TEST_CASE("Database::open - non-persistent targets are rejected before SQLite opens them")
{
  for (auto const* path : {"", ":memory:", "file:nest.sqlite?mode=memory"})
  {
    CAPTURE(path);
    CHECK(codeOf(nest::Database::open(path)) == nest::Error::Code::InvalidInput);
  }
}

TEST_CASE("applyMigrationStep - a step another process already applied is a no-op")
{
  auto const directory = nest::test::TempDirectory{};
  auto const path = (directory.path() / "raced.sqlite").string();
  auto first = SQLite::Database{path, SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};
  auto second = SQLite::Database{path, SQLite::OPEN_READWRITE};

  REQUIRE(nest::migrateToLatest(second).has_value());

  // Simulates the loser of the race: it saw version 0 before taking the lock.
  constexpr auto kWouldFail = std::to_array<std::string_view>({"CREATE TABLE ledger (id INTEGER) STRICT"});
  REQUIRE(nest::applyMigrationStep(first, kWouldFail, nest::kSchemaVersion).has_value());
  CHECK(countRows(first, "category") == 19);
}

TEST_CASE("applyMigrationStep - a foreign schema committed at the target version before the lock is refused")
{
  auto const directory = nest::test::TempDirectory{};
  auto connection =
    SQLite::Database{(directory.path() / "late.sqlite").string(), SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};

  // The other writer committed after this process inspected an empty file.
  connection.exec("CREATE TABLE ledger (n INTEGER)");
  connection.exec(std::format("PRAGMA user_version = {}", nest::kSchemaVersion));

  CHECK(codeOf(nest::applyMigrationStep(connection, {}, nest::kSchemaVersion)) == nest::Error::Code::Conflict);
}

namespace
{
  struct FileState final
  {
    std::int32_t version = 0;
    std::string journalMode{};
    std::int64_t objects = 0;
    std::int64_t rows = 0;

    bool operator==(FileState const&) const = default;
  };

  FileState fileState(std::filesystem::path const& path)
  {
    auto connection = SQLite::Database{path.string(), SQLite::OPEN_READONLY};
    return FileState{
      .version = nest::schemaVersion(connection),
      .journalMode = connection.execAndGet("PRAGMA journal_mode").getString(),
      .objects = countRows(connection, "sqlite_schema"),
      .rows = countRows(connection, "other_data"),
    };
  }
} // namespace

TEST_CASE(
  "Database::open - an unrelated SQLite file is rejected with its version, journal mode, objects, and rows unchanged")
{
  for (std::int32_t const version : {0, 1, 2})
  {
    auto const directory = nest::test::TempDirectory{};
    auto const path = directory.path() / "unrelated.sqlite";

    {
      auto connection = SQLite::Database{path.string(), SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};
      connection.exec("CREATE TABLE other_data (n INTEGER)");
      connection.exec("INSERT INTO other_data VALUES (7)");
      connection.exec(std::format("PRAGMA user_version = {}", version));
    }

    auto const before = fileState(path);
    CHECK(codeOf(nest::Database::open(path)) == nest::Error::Code::Conflict);
    CHECK(fileState(path) == before);
    CHECK(before.journalMode == "delete");
  }
}

TEST_CASE("applyMigrationStep - step 1 refuses a version 0 file that gained objects before the lock")
{
  auto const directory = nest::test::TempDirectory{};
  auto connection =
    SQLite::Database{(directory.path() / "late.sqlite").string(), SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};
  connection.exec("CREATE TABLE other_data (n INTEGER)");

  constexpr auto kStep = std::to_array<std::string_view>({"CREATE TABLE ledger (id INTEGER) STRICT"});
  CHECK(codeOf(nest::applyMigrationStep(connection, kStep, 1)) == nest::Error::Code::Conflict);
  CHECK(nest::schemaVersion(connection) == 0);
}

TEST_CASE("Schema - currency defaults to JPY and only amounts outside the ledger currency have a conversion")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();
  connection.exec(kInsertLedger);
  CHECK(connection.execAndGet("SELECT base_currency FROM ledger").getString() == "JPY");
  CHECK_THROWS_AS(connection.exec("UPDATE ledger SET base_currency = 'CHF'"), SQLite::Exception);
  connection.exec("UPDATE ledger SET base_currency = 'GBP'");
  connection.exec("INSERT INTO expense (request_id, request_hash, amount, currency, category_id, spent_on, "
                  "created_by, created_at, updated_by, updated_at) "
                  "VALUES ('r', 'h', 1, 'GBP', 1, '2027-02-01', 'a', 't', 'a', 't')");
  CHECK_THROWS_AS(connection.exec("UPDATE expense SET currency = 'JPY'"), SQLite::Exception);
  CHECK_THROWS_AS(connection.exec("UPDATE expense SET original_amount = 1, rate_micro = 1, rate_date = '2027-02-01'"),
                  SQLite::Exception);
  connection.exec(
    "UPDATE expense SET currency = 'JPY', original_amount = 10000000, rate_micro = 1, rate_date = '2027-02-01'");
  CHECK_THROWS_AS(connection.exec("UPDATE expense SET original_amount = 10000001"), SQLite::Exception);
}

TEST_CASE("Schema - an expense needs a ledger and only foreign payments carry conversion details")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();

  auto id = 0;
  auto const insert = [&connection, &id](std::string_view const values)
  {
    connection.exec(std::format(R"sql(
INSERT INTO expense (request_id, request_hash, amount, currency, original_amount, rate_micro, rate_date,
                     category_id, spent_on, created_by, created_at, updated_by, updated_at)
VALUES ('r{}', 'h', {}, 1, '2027-02-01', 'a', 't', 'a', 't'))sql",
                                ++id,
                                values));
  };

  CHECK_THROWS_AS(insert("1280, 'JPY', NULL, NULL, NULL"), SQLite::Exception);
  CHECK_THROWS_AS(insert("2084, 'CNY', 8650, 24091000, '2027-01-29'"), SQLite::Exception);

  connection.exec(kInsertLedger);
  CHECK_NOTHROW(insert("1280, 'JPY', NULL, NULL, NULL"));
  CHECK_NOTHROW(insert("2084, 'CNY', 8650, 24091000, '2027-01-29'"));
  CHECK_NOTHROW(insert("-2084, 'CNY', -8650, 24091000, '2027-01-29'"));
  CHECK_NOTHROW(insert("2084, 'USD', 8650, 24091000, '2027-01-29'"));
  CHECK_NOTHROW(insert("2084, 'EUR', 8650, 24091000, '2027-01-29'"));
  CHECK_NOTHROW(insert("2084, 'GBP', 8650, 24091000, '2027-01-29'"));

  for (auto const* values : {"1280, 'JPY', 5300, 24091000, '2027-01-29'",
                             "2084, 'CNY', NULL, NULL, NULL",
                             "2084, 'CNY', 8650, NULL, '2027-01-29'",
                             "2084, 'CNY', 8650, 24091000, NULL",
                             "2084, 'CNY', -8650, 24091000, '2027-01-29'",
                             "2084, 'CNY', 8650, 0, '2027-01-29'",
                             "2084, 'CNY', 8650, 1000000001, '2027-01-29'",
                             "2084, 'USD', 50000001, 24091000, '2027-01-29'",
                             "2084, 'CHF', 8650, 24091000, '2027-01-29'"})
  {
    INFO(values);
    CHECK_THROWS_AS(insert(values), SQLite::Exception);
  }
}

TEST_CASE("inspectDatabase - a migration committed between identification queries cannot split the snapshot")
{
  auto const directory = nest::test::TempDirectory{};
  auto const path = (directory.path() / "race.sqlite").string();
  auto inspector = SQLite::Database{path, SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};
  REQUIRE(inspector.execAndGet("PRAGMA journal_mode = WAL").getString() == "wal");
  auto migrator = SQLite::Database{path, SQLite::OPEN_READWRITE};

  // Another process migrates exactly when the inspector starts counting
  // schema objects, after it has already read user_version 0.
  struct Interleave final
  {
    SQLite::Database* migrator = nullptr;
    bool fired = false;
    bool migrated = false;
  };

  auto interleave = Interleave{.migrator = &migrator};
  sqlite3_trace_v2(
    inspector.getHandle(),
    SQLITE_TRACE_STMT,
    [](unsigned, void* context, void* statement, void*) -> int
    {
      auto& state = *static_cast<Interleave*>(context);
      auto const* sql = sqlite3_sql(static_cast<sqlite3_stmt*>(statement));

      if (!state.fired && sql != nullptr && std::string_view{sql}.find("sqlite_schema") != std::string_view::npos)
      {
        state.fired = true;
        state.migrated = nest::migrateToLatest(*state.migrator).has_value();
      }

      return 0;
    },
    &interleave);

  auto const kindRes = nest::inspectDatabase(inspector);
  sqlite3_trace_v2(inspector.getHandle(), 0, nullptr, nullptr);

  REQUIRE(interleave.migrated);
  REQUIRE(kindRes.has_value());
  CHECK(*kindRes == nest::DatabaseKind::Empty);

  // The locked recheck then accepts the other process's migration.
  REQUIRE(nest::migrateToLatest(inspector).has_value());
  CHECK(nest::schemaVersion(inspector) == nest::kSchemaVersion);
}
