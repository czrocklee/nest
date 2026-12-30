// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Migration.h>

#include "TestSupport.h"
#include <nest/Database.h>
#include <nest/Error.h>

#include <SQLiteCpp/Database.h>
#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <catch2/catch_message.hpp>
#include <catch2/catch_test_macros.hpp>
#include <sqlite3.h>

#include <algorithm>
#include <array>
#include <cstdint>
#include <filesystem>
#include <format>
#include <fstream>
#include <ios>
#include <iterator>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

using nest::test::codeOf;
using nest::test::countRows;

namespace
{
  constexpr auto kInsertLedger = "INSERT INTO ledger (id, start_month, base_currency, epoch, created_by, created_at) "
                                 "VALUES (1, '2027-01', 'JPY', 'epoch', 'a', 't')";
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

  // Reopening it does not add them again.
  databaseRes = nest::Database::open(path);
  REQUIRE(databaseRes.has_value());
  (*databaseRes)->exclusive([](SQLite::Database& connection) { CHECK(countRows(connection, "category") == 19); });
}

TEST_CASE("Database bootstrap - a read-only connection to an existing WAL ledger is refused")
{
  auto const directory = nest::test::TempDirectory{};
  auto const path = directory.path() / "nest.sqlite";
  REQUIRE(nest::Database::open(path).has_value());

  // Open explicitly read-only: chmod alone cannot force the fallback when the tests run as root.
  auto connection = SQLite::Database{path.native(), SQLite::OPEN_READONLY};
  REQUIRE(connection.execAndGet("PRAGMA journal_mode").getString() == "wal");
  REQUIRE(nest::inspectDatabase(connection) == nest::DatabaseKind::Current);
  CHECK(codeOf(nest::detail::bootstrap(connection)) == nest::Error::Code::Storage);
}

TEST_CASE("inspectDatabase - a v1 ledger that lacks any table or column of the schema is refused")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();
  REQUIRE(nest::inspectDatabase(connection) == nest::DatabaseKind::Current);

  // Each rename with the statement that undoes it: inspectDatabase needs a transaction of its own.
  auto renames = std::vector<std::pair<std::string, std::string>>{};
  {
    auto query = SQLite::Statement{
      connection,
      "SELECT format('ALTER TABLE %s RENAME TO other', name), format('ALTER TABLE other RENAME TO %s', name) "
      "FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' UNION ALL "
      "SELECT format('ALTER TABLE %s RENAME COLUMN %s TO other', t.name, c.name), "
      "format('ALTER TABLE %s RENAME COLUMN other TO %s', t.name, c.name) "
      "FROM sqlite_schema AS t, pragma_table_info(t.name) AS c WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%'"};

    while (query.executeStep())
    {
      renames.emplace_back(query.getColumn(0).getString(), query.getColumn(1).getString());
    }
  }

  CHECK(std::ranges::contains(renames,
                              std::string{"ALTER TABLE expense RENAME COLUMN event_id TO other"},
                              &std::pair<std::string, std::string>::first));

  for (auto const& [rename, undo] : renames)
  {
    CAPTURE(rename);
    connection.exec(rename);
    CHECK(codeOf(nest::inspectDatabase(connection)) == nest::Error::Code::IncompatibleDatabase);
    connection.exec(undo);
  }

  CHECK(nest::inspectDatabase(connection) == nest::DatabaseKind::Current);
}

TEST_CASE("Database::open - a negative version is refused even with a complete schema")
{
  auto const directory = nest::test::TempDirectory{};
  auto const path = directory.path() / "negative.sqlite";
  {
    auto connection = SQLite::Database{path.native(), SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};
    REQUIRE(nest::migrateToLatest(connection).has_value());
    connection.exec(kInsertLedger);
    connection.exec("PRAGMA user_version = -1");
  }

  CHECK(codeOf(nest::Database::open(path)) == nest::Error::Code::IncompatibleDatabase);
  auto connection = SQLite::Database{path.native(), SQLite::OPEN_READONLY};
  CHECK(nest::schemaVersion(connection) == -1);
  CHECK(connection.execAndGet("PRAGMA journal_mode").getString() == "delete");
  CHECK(countRows(connection, "ledger") == 1);
}

TEST_CASE("Schema - expenses have an optional foreign key to an event")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();
  connection.exec(kInsertLedger);
  connection.exec("INSERT INTO expense (request_id, request_hash, amount, currency, category_id, spent_on, "
                  "created_by, created_at, updated_by, updated_at) "
                  "VALUES ('r', 'h', 1, 'JPY', 1, '2027-02-01', 'a', 't', 'a', 't')");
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
  auto const path = (directory.path() / "interrupted.sqlite").native();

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
INSERT INTO expense (request_id, request_hash, amount, currency, category_id, merchant, spent_on,
                     created_by, created_at, updated_by, updated_at)
VALUES ('r1', 'h', {}, 'JPY', 1, {}, '2027-02-01', 'a', 't', 'a', 't'))sql",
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
  for (auto const& path : {
         std::filesystem::path{},
         std::filesystem::path{":memory:"},
         std::filesystem::path{"file:nest.sqlite?mode=memory"},
       })
  {
    CAPTURE(path);
    CHECK(codeOf(nest::Database::open(path)) == nest::Error::Code::InvalidInput);
  }
}

TEST_CASE("Database::open - a NUL in the path must not open the prefix")
{
  auto const directory = nest::test::TempDirectory{};
  auto const prefix = directory.path() / "prefix.sqlite";
  auto path = prefix;
  path += '\0';
  path += "suffix";
  auto const res = nest::Database::open(path);
  CHECK_FALSE(std::filesystem::exists(prefix));
  CHECK(codeOf(res) == nest::Error::Code::InvalidInput);
}

TEST_CASE("applyMigrationStep - a step another process already applied is a no-op")
{
  auto const directory = nest::test::TempDirectory{};
  auto const path = (directory.path() / "raced.sqlite").native();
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
    SQLite::Database{(directory.path() / "late.sqlite").native(), SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};

  // The other writer committed after this process inspected an empty file.
  connection.exec("CREATE TABLE ledger (n INTEGER)");
  connection.exec(std::format("PRAGMA user_version = {}", nest::kSchemaVersion));

  CHECK(codeOf(nest::applyMigrationStep(connection, {}, nest::kSchemaVersion)) ==
        nest::Error::Code::IncompatibleDatabase);
}

namespace
{
  std::string readBytes(std::filesystem::path const& path)
  {
    auto stream = std::ifstream{path, std::ios::binary};
    REQUIRE(stream.is_open());
    return std::string{std::istreambuf_iterator<char>{stream}, std::istreambuf_iterator<char>{}};
  }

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
    auto connection = SQLite::Database{path.native(), SQLite::OPEN_READONLY};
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
      auto connection = SQLite::Database{path.native(), SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};
      connection.exec("CREATE TABLE other_data (n INTEGER)");
      connection.exec("INSERT INTO other_data VALUES (7)");
      connection.exec(std::format("PRAGMA user_version = {}", version));
    }

    auto const before = fileState(path);
    CHECK(codeOf(nest::Database::open(path)) == nest::Error::Code::IncompatibleDatabase);
    CHECK(fileState(path) == before);
    CHECK(before.journalMode == "delete");
  }
}

TEST_CASE("Database::open - identifies committed WAL contents without checkpointing a rejected file")
{
  for (bool const isNest : {false, true})
  {
    CAPTURE(isNest);
    auto const directory = nest::test::TempDirectory{};
    auto const source = directory.path() / "source.sqlite";
    auto const path = directory.path() / "pending.sqlite";
    auto const wal = directory.path() / "pending.sqlite-wal";
    {
      auto connection = SQLite::Database{source.native(), SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};
      REQUIRE(connection.execAndGet("PRAGMA journal_mode = WAL").getString() == "wal");

      if (isNest)
      {
        REQUIRE(nest::migrateToLatest(connection).has_value());
        connection.exec(kInsertLedger);
      }
      else
      {
        connection.exec("CREATE TABLE other_data AS SELECT 7 AS n");
      }

      // Copy the committed pages before the writer checkpoints them on close.
      std::filesystem::copy_file(source, path);
      std::filesystem::copy_file(directory.path() / "source.sqlite-wal", wal);
    }

    auto const before = readBytes(path);
    auto const pending = readBytes(wal);
    REQUIRE_FALSE(pending.empty());
    auto const res = nest::Database::open(path);

    if (isNest)
    {
      REQUIRE(res.has_value());
      (*res)->exclusive([](SQLite::Database& connection) { CHECK(countRows(connection, "ledger") == 1); });
    }
    else
    {
      CHECK(codeOf(res) == nest::Error::Code::IncompatibleDatabase);
      CHECK(std::ranges::equal(readBytes(path), before));
      CHECK(std::ranges::equal(readBytes(wal), pending));
    }
  }
}

TEST_CASE("Database::open - a hot rollback journal needs offline recovery before identification")
{
  auto const directory = nest::test::TempDirectory{};
  auto const source = directory.path() / "source.sqlite";
  auto const path = directory.path() / "interrupted.sqlite";
  auto const journal = directory.path() / "interrupted.sqlite-journal";
  {
    auto writer = SQLite::Database{source.native(), SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};
    writer.exec("CREATE TABLE other_data AS SELECT 7 AS n");
    writer.exec("BEGIN IMMEDIATE; UPDATE other_data SET n = 8");
    REQUIRE(::sqlite3_db_cacheflush(writer.getHandle()) == SQLITE_OK);
    // Freeze both files before the writer rolls back, as if the process had exited.
    std::filesystem::copy_file(source, path);
    std::filesystem::copy_file(directory.path() / "source.sqlite-journal", journal);
  }

  auto const before = readBytes(path);
  auto const pending = readBytes(journal);
  REQUIRE_FALSE(std::ranges::equal(before, readBytes(source)));
  auto const res = nest::Database::open(path);
  CHECK(codeOf(res) == nest::Error::Code::Storage);
  CHECK(res.error().message.contains("offline recovery"));
  CHECK(std::ranges::equal(readBytes(path), before));
  CHECK(std::ranges::equal(readBytes(journal), pending));
}

TEST_CASE("A foreign application_id prevents identification and migration even with a matching schema")
{
  constexpr std::int32_t kForeignId = 123456789;
  auto const refused = [](auto const& res)
  { return !res && res.error().code == nest::Error::Code::IncompatibleDatabase; };

  for (bool const withSchema : {false, true})
  {
    CAPTURE(withSchema);
    auto const directory = nest::test::TempDirectory{};
    auto const path = directory.path() / "foreign.sqlite";
    auto connection = SQLite::Database{path.native(), SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};

    if (withSchema)
    {
      REQUIRE(nest::migrateToLatest(connection).has_value());
    }

    auto const version = nest::schemaVersion(connection);
    auto const objects = countRows(connection, "sqlite_schema");
    connection.exec(std::format("PRAGMA application_id = {}", kForeignId));
    REQUIRE(connection.execAndGet("PRAGMA application_id").getInt() == kForeignId);

    CHECK(refused(nest::inspectDatabase(connection)));
    // A writer can claim the file after inspection, so the locked check must stand alone.
    CHECK(refused(nest::migrateToLatest(connection)));
    CHECK(refused(nest::Database::open(path)));

    CHECK(connection.execAndGet("PRAGMA application_id").getInt() == kForeignId);
    CHECK(nest::schemaVersion(connection) == version);
    CHECK(countRows(connection, "sqlite_schema") == objects);
    CHECK(connection.execAndGet("PRAGMA journal_mode").getString() == "delete");
  }
}

TEST_CASE("Database bootstrap - a foreign schema committed after inspection is not switched to WAL")
{
  auto const directory = nest::test::TempDirectory{};
  auto const path = directory.path() / "late.sqlite";
  auto other = SQLite::Database{path.native(), SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};
  other.exec("BEGIN IMMEDIATE; CREATE TABLE other_data AS SELECT 7 AS n");

  // Commit on the other connection just as inspection releases its snapshot.
  auto inspector = SQLite::Database{path.native(), SQLite::OPEN_READWRITE};
  ::sqlite3_rollback_hook(
    inspector.getHandle(),
    [](void* context)
    {
      if (auto* const writer = static_cast<sqlite3*>(context); ::sqlite3_get_autocommit(writer) == 0)
      {
        ::sqlite3_exec(writer, "COMMIT", nullptr, nullptr, nullptr);
      }
    },
    other.getHandle());
  auto const res = nest::detail::bootstrap(inspector);
  ::sqlite3_rollback_hook(inspector.getHandle(), nullptr, nullptr);

  REQUIRE(::sqlite3_get_autocommit(other.getHandle()) != 0);
  CHECK(codeOf(res) == nest::Error::Code::IncompatibleDatabase);
  auto const state = fileState(path);
  CHECK(state.version == 0);
  CHECK(state.journalMode == "delete");
  CHECK(state.objects == 1);
  CHECK(state.rows == 1);
}

TEST_CASE("applyMigrationStep - step 1 refuses a version 0 file that gained objects before the lock")
{
  auto const directory = nest::test::TempDirectory{};
  auto connection =
    SQLite::Database{(directory.path() / "late.sqlite").native(), SQLite::OPEN_READWRITE | SQLite::OPEN_CREATE};
  connection.exec("CREATE TABLE other_data (n INTEGER)");

  constexpr auto kStep = std::to_array<std::string_view>({"CREATE TABLE ledger (id INTEGER) STRICT"});
  CHECK(codeOf(nest::applyMigrationStep(connection, kStep, 1)) == nest::Error::Code::IncompatibleDatabase);
  CHECK(nest::schemaVersion(connection) == 0);
}

TEST_CASE("Schema - only amounts outside the ledger currency have a conversion")
{
  auto database = nest::test::TestDatabase{};
  auto& connection = database.connection();
  connection.exec(kInsertLedger);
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

  std::int32_t id = 0;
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

  for (auto const* values : {
         "1280, 'JPY', 5300, 24091000, '2027-01-29'",
         "2084, 'CNY', NULL, NULL, NULL",
         "2084, 'CNY', 8650, NULL, '2027-01-29'",
         "2084, 'CNY', 8650, 24091000, NULL",
         "2084, 'CNY', -8650, 24091000, '2027-01-29'",
         "2084, 'CNY', 8650, 0, '2027-01-29'",
         "2084, 'CNY', 8650, 1000000001, '2027-01-29'",
         "2084, 'USD', 50000001, 24091000, '2027-01-29'",
         "2084, 'CHF', 8650, 24091000, '2027-01-29'",
       })
  {
    INFO(values);
    CHECK_THROWS_AS(insert(values), SQLite::Exception);
  }
}

TEST_CASE("inspectDatabase - a migration committed between identification queries cannot split the snapshot")
{
  auto const directory = nest::test::TempDirectory{};
  auto const path = (directory.path() / "race.sqlite").native();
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
  ::sqlite3_trace_v2(
    inspector.getHandle(),
    SQLITE_TRACE_STMT,
    [](unsigned, void* context, void* statement, void*) -> int
    {
      auto& state = *static_cast<Interleave*>(context);
      auto const* sql = ::sqlite3_sql(static_cast<sqlite3_stmt*>(statement));

      if (!state.fired && sql != nullptr && std::string_view{sql}.contains("sqlite_schema"))
      {
        state.fired = true;
        state.migrated = nest::migrateToLatest(*state.migrator).has_value();
      }

      return 0;
    },
    &interleave);

  auto const kindRes = nest::inspectDatabase(inspector);
  ::sqlite3_trace_v2(inspector.getHandle(), 0, nullptr, nullptr);

  REQUIRE(interleave.migrated);
  REQUIRE(kindRes.has_value());
  CHECK(*kindRes == nest::DatabaseKind::Empty);

  // The locked recheck then accepts the other process's migration.
  REQUIRE(nest::migrateToLatest(inspector).has_value());
  CHECK(nest::schemaVersion(inspector) == nest::kSchemaVersion);
}
