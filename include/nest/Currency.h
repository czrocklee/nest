// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <chrono>
#include <compare>
#include <cstdint>
#include <initializer_list>
#include <optional>
#include <string_view>

namespace nest
{
  enum class Currency : std::uint8_t
  {
    Jpy,
    Cny,
    Usd,
    Eur,
    Gbp,
  };

  constexpr std::string_view currencyName(Currency const currency) noexcept
  {
    switch (currency)
    {
      case Currency::Jpy: return "JPY";
      case Currency::Cny: return "CNY";
      case Currency::Usd: return "USD";
      case Currency::Eur: return "EUR";
      case Currency::Gbp: return "GBP";
    }

    return {};
  }

  constexpr std::optional<Currency> parseCurrency(std::string_view const name) noexcept
  {
    for (auto const currency : {Currency::Jpy, Currency::Cny, Currency::Usd, Currency::Eur, Currency::Gbp})
    {
      if (currencyName(currency) == name)
      {
        return currency;
      }
    }

    return std::nullopt;
  }

  constexpr std::int64_t scale(Currency const currency) noexcept
  {
    return currency == Currency::Jpy ? 1 : 100;
  }

  struct CurrencyPair final
  {
    Currency from;
    Currency to;

    std::strong_ordering operator<=>(CurrencyPair const&) const = default;
  };

  inline constexpr std::int64_t kMaxRateMicro = 1'000'000'000;

  // A week covers weekends and consecutive ECB holidays without carrying a stale rate indefinitely.
  inline constexpr auto kMaxRateAge = std::chrono::days{7};

  // Destination major units per source major unit, in millionths.
  struct ExchangeRate final
  {
    std::int64_t micro = 0;
    std::chrono::year_month_day date{};

    constexpr bool isUsableOn(std::chrono::year_month_day const day) const noexcept
    {
      return micro > 0 && micro <= kMaxRateMicro && date.ok() && date <= day &&
             std::chrono::sys_days{day} - std::chrono::sys_days{date} <= kMaxRateAge;
    }
  };

  // Converts minor units to minor units, rounding half away from zero and keeping
  // nonzero amounts nonzero. Requires |amount| <= 50,000,000 and 0 < micro <= 1,000,000,000.
  std::int64_t convertAmount(std::int64_t amount, ExchangeRate const& rate, CurrencyPair pair) noexcept;
} // namespace nest
