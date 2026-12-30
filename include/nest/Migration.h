// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <SQLiteCpp/Database.h>

#include <cstdint>
#include <span>
#include <string_view>

namespace nest
{
  inline constexpr std::int32_t kSchemaVersion = 1;

  enum class DatabaseKind : std::uint8_t
  {
    Empty,   // no schema objects and user_version 0: safe to initialize
    Current, // user_version == kSchemaVersion and every table/column present
  };

  // Read-only identification. Never changes the file: foreign SQLite files
  // (any objects at version 0, a failing schema check, or an unknown version)
  // are rejected with Error::Code::IncompatibleDatabase before anything is written.
  Result<DatabaseKind> inspectDatabase(SQLite::Database& connection);

  // Brings a database to kSchemaVersion. Each step runs in one IMMEDIATE
  // transaction whose final statement sets user_version, so an interrupted
  // step leaves the previous version intact.
  Result<> migrateToLatest(SQLite::Database& connection);

  // Applies one step from targetVersion - 1 to targetVersion inside one
  // IMMEDIATE transaction. Under the lock it re-reads the version: a database
  // another process already brought to targetVersion is left untouched (and,
  // at kSchemaVersion, must pass the schema check), and step 1 also requires
  // the file to still be empty. Exposed so tests can inject steps; production code
  // calls migrateToLatest().
  Result<> applyMigrationStep(SQLite::Database& connection,
                              std::span<std::string_view const> statements,
                              std::int32_t targetVersion);

  std::int32_t schemaVersion(SQLite::Database& connection);
} // namespace nest
