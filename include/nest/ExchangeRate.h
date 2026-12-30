// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Currency.h>
#include <nest/Error.h>

#include <chrono>
#include <functional>
#include <map>
#include <mutex>
#include <optional>
#include <string_view>

namespace nest
{
  // Parses the reply of the rate service.
  Result<ExchangeRate> parseRate(CurrencyPair pair, std::string_view json);

  // Fetches the latest rate published on or before this day. The timeout is for
  // the connection and again for all that follows; looking up the host has the
  // limits of the system.
  Result<ExchangeRate> fetchRate(CurrencyPair pair, std::chrono::year_month_day day, std::chrono::seconds timeout);

  using RateFetcher = std::function<Result<ExchangeRate>(CurrencyPair, std::chrono::year_month_day)>;

  // Keeps the rate the page has just shown for the entry. A failed fetch pauses
  // requests only for its pair. Safe to use from several threads.
  class RateBook final
  {
  public:
    RateBook(RateFetcher fetch, std::chrono::seconds failureCooldown);

    // May wait for the service, so never call this with the database held. While
    // it does not answer, what it said about this day before still counts.
    Result<ExchangeRate> rateFor(CurrencyPair pair, std::chrono::year_month_day day, std::chrono::sys_seconds now);

  private:
    struct Quote final
    {
      ExchangeRate rate{};
      std::chrono::sys_seconds fetchedAt{};
    };

    struct PairCache final
    {
      std::optional<std::chrono::sys_seconds> optFailedAt{};
      std::map<std::chrono::sys_days, Quote> quotes{}; // by the day asked about
    };

    RateFetcher _fetch;
    std::chrono::seconds _failureCooldown;
    std::mutex _mutex{};
    std::map<CurrencyPair, PairCache> _cache{};
  };
} // namespace nest
