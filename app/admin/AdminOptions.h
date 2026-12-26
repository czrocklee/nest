// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <chrono>
#include <cstdint>
#include <filesystem>
#include <span>
#include <string>
#include <string_view>

namespace nest::admin
{
  struct SetupOptions final
  {
    std::filesystem::path databasePath{};
    std::string timeZone = "Asia/Tokyo";
    std::chrono::year_month startMonth{};
    std::int64_t initialBudget = 0;
    std::string actor{};
  };

  // Parses `nest-admin --db PATH [--time-zone NAME] setup --start-month YYYY-MM
  // --budget YEN --actor EMAIL`. Unknown, repeated, or valueless options are
  // errors, and every value is validated before any database is opened.
  Result<SetupOptions> parseAdminOptions(std::span<char const* const> arguments);

  std::string_view adminUsage() noexcept;
} // namespace nest::admin
