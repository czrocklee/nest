// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "AdminOptions.h"
#include <nest/Calendar.h>
#include <nest/Currency.h>
#include <nest/Database.h>
#include <nest/LedgerStore.h>

#include <SQLiteCpp/Database.h>

#include <chrono>
#include <cstddef>
#include <format>
#include <iostream>
#include <span>
#include <string>

int main(int argc, char** argv)
{
  auto const optionsRes =
    nest::admin::parseAdminOptions(std::span<char const* const>{argv, static_cast<std::size_t>(argc)});

  if (!optionsRes)
  {
    std::cerr << "nest-admin: " << optionsRes.error().message << '\n' << nest::admin::adminUsage();
    return 2;
  }

  auto const& options = *optionsRes;
  auto const calendarRes = nest::Calendar::create(options.timeZone);

  if (!calendarRes)
  {
    std::cerr << "nest-admin: " << calendarRes.error().message << '\n';
    return 2;
  }

  auto databaseRes = nest::Database::open(options.databasePath);

  if (!databaseRes)
  {
    std::cerr << "nest-admin: " << databaseRes.error().message << '\n';
    return 1;
  }

  auto const request = nest::LedgerSetupRequest{
    .startMonth = options.startMonth,
    .initialBudget = options.initialBudget,
    .actor = options.actor,
    .requestedAt = std::chrono::floor<std::chrono::seconds>(std::chrono::system_clock::now()),
    .baseCurrency = options.baseCurrency,
  };
  auto const month = calendarRes->localMonth(request.requestedAt);
  auto const res =
    (*databaseRes)
      ->exclusive([&](SQLite::Database& connection) { return nest::LedgerStore{connection}.setup(request, month); });

  if (!res)
  {
    std::cerr << "nest-admin: " << res.error().message << '\n';
    return 1;
  }

  auto const& ledger = *res;

  if (!ledger.optStartMonth || !ledger.optEpoch)
  {
    std::cerr << "nest-admin: setup returned an incomplete ledger\n";
    return 1;
  }

  auto const scale = nest::scale(ledger.baseCurrency);
  auto const budget = scale == 1
                        ? std::to_string(options.initialBudget)
                        : std::format("{}.{:02}", options.initialBudget / scale, options.initialBudget % scale);
  std::cout << "ledger " << nest::ledgerStatusName(ledger.status) << ": start "
            << nest::formatMonth(*ledger.optStartMonth) << ", monthly budget "
            << nest::currencyName(ledger.baseCurrency) << ' ' << budget << ", epoch " << *ledger.optEpoch << '\n';
  return 0;
}
