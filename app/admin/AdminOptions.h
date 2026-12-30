// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Calendar.h>
#include <nest/Currency.h>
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
    std::string timeZone{kDefaultTimeZone};
    std::chrono::year_month startMonth{};
    std::int64_t initialBudget = 0;
    Currency baseCurrency = Currency::Jpy;
    std::string actor{};
  };

  // All options are validated before opening the database.
  Result<SetupOptions> parseAdminOptions(std::span<char const* const> arguments);

  std::string_view adminUsage() noexcept;
} // namespace nest::admin
