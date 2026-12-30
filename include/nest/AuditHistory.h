// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <SQLiteCpp/Database.h>

#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace nest
{
  // One command that changed the ledger (design §7.4).
  struct AuditEntry final
  {
    std::int64_t id = 0;
    std::string at{};
    std::string actor{};
    std::string command{};
    std::optional<std::string> optBefore{}; // JSON, as what it was about stood before
    std::optional<std::string> optAfter{};
  };

  struct AuditPage final
  {
    std::optional<std::string> optEpoch{};
    std::vector<AuditEntry> entries{}; // the latest first
    bool hasOlder = false;
  };

  inline constexpr std::size_t kAuditPageSize = 50;

  // The latest commands, or the latest of those before optBeforeId. Recording an
  // entry is most of them, so it is left out, as is giving up one that never
  // arrived, unless includesRecording. The caller holds the connection exclusively.
  Result<AuditPage> readAuditPage(SQLite::Database& connection,
                                  std::optional<std::int64_t> optBeforeId,
                                  bool includesRecording);
} // namespace nest
