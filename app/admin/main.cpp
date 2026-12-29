// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "AdminOptions.h"
#include <nest/Calendar.h>
#include <nest/Database.h>
#include <nest/LedgerStore.h>

#include <chrono>
#include <cstdio>
#include <format>
#include <span>
#include <string>

int main(int argc, char** argv)
{
  auto const optionsRes =
    nest::admin::parseAdminOptions(std::span<char const* const>{argv, static_cast<std::size_t>(argc)});

  if (!optionsRes)
  {
    std::fprintf(stderr, "nest-admin: %s\n%s", optionsRes.error().message.c_str(), nest::admin::adminUsage().data());
    return 2;
  }

  auto const& options = *optionsRes;
  auto const calendarRes = nest::Calendar::create(options.timeZone);

  if (!calendarRes)
  {
    std::fprintf(stderr, "nest-admin: %s\n", calendarRes.error().message.c_str());
    return 2;
  }

  auto databaseRes = nest::Database::open(options.databasePath);

  if (!databaseRes)
  {
    std::fprintf(stderr, "nest-admin: %s\n", databaseRes.error().message.c_str());
    return 1;
  }

  auto const requestedAt = std::chrono::floor<std::chrono::seconds>(std::chrono::system_clock::now());
  auto const res =
    (*databaseRes)
      ->exclusive(
        [&](SQLite::Database& connection)
        {
          return nest::LedgerStore{connection}.setup(nest::LedgerSetupRequest{.startMonth = options.startMonth,
                                                                              .initialBudget = options.initialBudget,
                                                                              .actor = options.actor,
                                                                              .requestedAt = requestedAt,
                                                                              .baseCurrency = options.baseCurrency},
                                                     calendarRes->localMonth(requestedAt));
        });

  if (!res)
  {
    std::fprintf(stderr, "nest-admin: %s\n", res.error().message.c_str());
    return 1;
  }

  auto const scale = nest::scale(res->baseCurrency);
  auto const budget = scale == 1
                        ? std::to_string(options.initialBudget)
                        : std::format("{}.{:02}", options.initialBudget / scale, options.initialBudget % scale);
  std::printf("ledger %s: start %s, monthly budget %s %s, epoch %s\n",
              std::string{nest::ledgerStatusName(res->status)}.c_str(),
              nest::formatMonth(*res->optStartMonth).c_str(),
              std::string{nest::currencyName(res->baseCurrency)}.c_str(),
              budget.c_str(),
              res->optEpoch->c_str());
  return 0;
}
