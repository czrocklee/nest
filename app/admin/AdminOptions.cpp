// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "AdminOptions.h"

#include "../CommandLine.h"
#include <nest/Calendar.h>
#include <nest/Currency.h>
#include <nest/Error.h>
#include <nest/LedgerStore.h>
#include <nest/detail/Text.h>

#include <glaze/util/parse.hpp>

#include <array>
#include <cstdint>
#include <expected>
#include <filesystem>
#include <format>
#include <span>
#include <string_view>

namespace nest::admin
{
  namespace
  {
    constexpr auto kRequiredFlags = std::to_array<std::string_view>({"--db", "--start-month", "--budget", "--actor"});
    constexpr auto kOptionalFlags = std::to_array<std::string_view>({"--time-zone", "--currency"});
  } // namespace

  Result<SetupOptions> parseAdminOptions(std::span<char const* const> const arguments)
  {
    auto const valuesRes = parseCommandLine(arguments, "setup", kRequiredFlags, kOptionalFlags);

    if (!valuesRes)
    {
      return std::unexpected{valuesRes.error()};
    }

    auto const& values = *valuesRes;
    auto const actor = values.at("--actor");

    if (!glz::validate_utf8(actor.data(), actor.size()))
    {
      return makeError(Error::Code::InvalidInput, "--actor must be UTF-8");
    }

    // The actor is stored as Members stores its emails.
    auto options = SetupOptions{.actor = detail::lowercaseAscii(actor)};
    options.databasePath.assign(std::filesystem::path::string_type{values.at("--db")});

    if (values.contains("--time-zone"))
    {
      options.timeZone = values.at("--time-zone");
    }

    if (values.contains("--currency"))
    {
      auto const optCurrency = parseCurrency(values.at("--currency"));

      if (!optCurrency)
      {
        return makeError(Error::Code::InvalidInput, "--currency must be USD, EUR, GBP, JPY or CNY");
      }

      options.baseCurrency = *optCurrency;
    }

    auto const optStartMonth = parseMonth(values.at("--start-month"));

    if (!optStartMonth)
    {
      return makeError(Error::Code::InvalidInput, "--start-month must be YYYY-MM");
    }

    options.startMonth = *optStartMonth;
    auto const optBudget = detail::parseNumber<std::int64_t>(values.at("--budget"));

    if (!optBudget || *optBudget < 0 || *optBudget > kMaxMonthlyBudget)
    {
      return makeError(
        Error::Code::InvalidInput, std::format("--budget must be an integer between 0 and {}", kMaxMonthlyBudget));
    }

    options.initialBudget = *optBudget;
    return options;
  }

  std::string_view adminUsage() noexcept
  {
    return "usage: nest-admin --db PATH [--time-zone NAME] setup --start-month YYYY-MM --budget MINOR_UNITS "
           "[--currency USD|EUR|GBP|JPY|CNY] --actor ID\n"
           "The ledger currency defaults to JPY and cannot be changed after setup.\n"
           "Enter the monthly budget in whole yen for JPY or hundredths for other currencies.\n"
           "The time zone defaults to Asia/Tokyo.\n";
  }
} // namespace nest::admin
