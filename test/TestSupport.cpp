// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "TestSupport.h"

#include <nest/Database.h>

#include <SQLiteCpp/Database.h>

#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <random>
#include <stdexcept>
#include <string>
#include <system_error>
#include <utility>

namespace nest::test
{
  TempDirectory::TempDirectory()
  {
    if (auto const* const root = std::getenv("TEST_TMPDIR"); root != nullptr && *root != '\0')
    {
      _path = std::filesystem::path::string_type{root};
    }
    else
    {
      _path = std::filesystem::temp_directory_path();
    }

    _path /= "nest-test-" + std::to_string(std::random_device{}());

    if (!std::filesystem::create_directory(_path))
    {
      throw std::runtime_error{"test directory already exists: " + _path.native()};
    }
  }

  TempDirectory::~TempDirectory()
  {
    auto ec = std::error_code{};
    std::filesystem::remove_all(_path, ec);
  }

  TestDatabase::TestDatabase()
  {
    auto databaseRes = Database::open(_directory.path() / "nest.sqlite");

    if (!databaseRes)
    {
      throw std::runtime_error{databaseRes.error().message};
    }

    _databasePtr = std::move(*databaseRes);
  }

  TestDatabase::~TestDatabase() = default;

  SQLite::Database& TestDatabase::connection()
  {
    return _databasePtr->exclusive([](SQLite::Database& connection) -> SQLite::Database& { return connection; });
  }

  void failAuditInserts(SQLite::Database& connection)
  {
    connection.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log BEGIN SELECT RAISE(ABORT, 'injected'); END");
  }

  std::string rowsAndAuditCount(SQLite::Database& connection, std::string const& table, std::string const& columns)
  {
    return connection
      .execAndGet("SELECT json_array(json_group_array(json_array(" + columns +
                  ")), (SELECT count(*) FROM audit_log)) FROM (SELECT * FROM " + table + " ORDER BY id)")
      .getString();
  }

  std::int64_t countRows(SQLite::Database& connection, std::string const& table)
  {
    return connection.execAndGet("SELECT count(*) FROM " + table).getInt64();
  }
} // namespace nest::test
