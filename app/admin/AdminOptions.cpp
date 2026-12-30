// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "AdminOptions.h"

#include <nest/Calendar.h>
#include <nest/Currency.h>
#include <nest/Error.h>
#include <nest/LedgerStore.h>

#include <glaze/util/parse.hpp>

#include <algorithm>
#include <array>
#include <charconv>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <format>
#include <map>
#include <optional>
#include <span>
#include <string_view>
#include <system_error>

namespace nest::admin
{
  namespace
  {
    constexpr auto kRequiredFlags = std::to_array<std::string_view>({"--db", "--start-month", "--budget", "--actor"});

    std::optional<std::int64_t> parseInteger(std::string_view const text)
    {
      std::int64_t value = 0;
      auto const [end, ec] = std::from_chars(text.data(), text.data() + text.size(), value);

      if (ec != std::errc{} || end != text.data() + text.size())
      {
        return std::nullopt;
      }

      return value;
    }
  } // namespace

  Result<SetupOptions> parseAdminOptions(std::span<char const* const> const arguments)
  {
    auto values = std::map<std::string_view, std::string_view>{};
    auto optCommand = std::optional<std::string_view>{};

    for (std::size_t i = 1; i < arguments.size(); ++i)
    {
      auto const token = std::string_view{arguments[i]};

      if (!token.starts_with("--"))
      {
        if (optCommand)
        {
          return makeError(Error::Code::InvalidInput, std::format("unexpected argument '{}'", token));
        }

        optCommand = token;
        continue;
      }

      if (token != "--time-zone" && token != "--currency" && !std::ranges::contains(kRequiredFlags, token))
      {
        return makeError(Error::Code::InvalidInput, std::format("unknown option {}", token));
      }

      if (values.contains(token))
      {
        return makeError(Error::Code::InvalidInput, std::format("option {} given more than once", token));
      }

      if (i + 1 >= arguments.size())
      {
        return makeError(Error::Code::InvalidInput, std::format("{} requires a value", token));
      }

      auto const value = std::string_view{arguments[++i]};

      // "--actor --budget 1" means --actor is missing its value; never take
      // the next option as the value.
      if (value.empty() || value.starts_with("--"))
      {
        return makeError(Error::Code::InvalidInput, std::format("{} requires a value", token));
      }

      values[token] = value;
    }

    if (optCommand != "setup")
    {
      return makeError(Error::Code::InvalidInput, "the only command is 'setup'");
    }

    for (auto const flag : kRequiredFlags)
    {
      if (!values.contains(flag))
      {
        return makeError(Error::Code::InvalidInput, std::format("{} is required", flag));
      }
    }

    auto const actor = values.at("--actor");

    if (!glz::validate_utf8(actor.data(), actor.size()))
    {
      return makeError(Error::Code::InvalidInput, "--actor must be UTF-8");
    }

    auto options = SetupOptions{.actor = std::string{actor}};
    options.databasePath.assign(std::filesystem::path::string_type{values["--db"]});

    if (values.contains("--time-zone"))
    {
      options.timeZone = values["--time-zone"];
    }

    if (values.contains("--currency"))
    {
      auto const optCurrency = parseCurrency(values["--currency"]);

      if (!optCurrency)
      {
        return makeError(Error::Code::InvalidInput, "--currency must be USD, EUR, GBP, JPY or CNY");
      }

      options.baseCurrency = *optCurrency;
    }

    auto const optStartMonth = parseMonth(values["--start-month"]);

    if (!optStartMonth)
    {
      return makeError(Error::Code::InvalidInput, "--start-month must be YYYY-MM");
    }

    options.startMonth = *optStartMonth;
    auto const optBudget = parseInteger(values["--budget"]);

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
           "[--currency USD|EUR|GBP|JPY|CNY] --actor EMAIL\n"
           "The ledger currency defaults to JPY and cannot be changed after setup.\n"
           "Enter the monthly budget in whole yen for JPY or hundredths for other currencies.\n"
           "The time zone defaults to Asia/Tokyo.\n";
  }
} // namespace nest::admin
