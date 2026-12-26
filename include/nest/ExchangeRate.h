// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <chrono>
#include <cstdint>
#include <functional>
#include <map>
#include <mutex>
#include <optional>
#include <string_view>

namespace nest
{
  enum class Currency : std::uint8_t
  {
    Jpy,
    Cny,
  };

  // Yen per yuan in millionths, as published on a day.
  struct ExchangeRate final
  {
    std::int64_t micro = 0;
    std::chrono::year_month_day date{};
  };

  // How much older than the day it is used for a rate may be: more than any run
  // of days without one.
  inline constexpr auto kMaxRateAge = std::chrono::days{7};

  // The yen that a sum in fen comes to: rounded half away from zero, and never 0
  // (design §7.6).
  std::int64_t toYen(std::int64_t fen, ExchangeRate const& rate) noexcept;

  // Parses the reply of the rate service.
  Result<ExchangeRate> parseRate(std::string_view json);

  // Fetches the latest rate published on or before this day. The timeout is for
  // the connection and again for all that follows; looking up the host has the
  // limits of the system.
  Result<ExchangeRate> fetchRate(std::chrono::year_month_day day, std::chrono::seconds timeout);

  using RateFetcher = std::function<Result<ExchangeRate>(std::chrono::year_month_day)>;

  // Remembers what was fetched, so that an entry gets the rate the page has just
  // shown and the service is seldom asked, and after a failure not at all for a
  // while, since everybody waits for it. Safe to use from several threads.
  class RateBook final
  {
  public:
    RateBook(RateFetcher fetch, std::chrono::seconds restAfterFailure);

    // May wait for the service, so never call this with the database held. While
    // it does not answer, what it said about this day before still counts.
    Result<ExchangeRate> rateFor(std::chrono::year_month_day day, std::chrono::sys_seconds now);

  private:
    struct Page final
    {
      ExchangeRate rate{};
      std::chrono::sys_seconds fetchedAt{};
    };

    RateFetcher _fetch;
    std::chrono::seconds _restAfterFailure;
    std::mutex _mutex{};
    std::optional<std::chrono::sys_seconds> _optFailedAt{};
    std::map<std::chrono::sys_days, Page> _pages{};
  };
} // namespace nest
