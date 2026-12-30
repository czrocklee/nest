// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Currency.h>

#include <algorithm>
#include <cstdint>
#include <cstdlib>

namespace nest
{
  std::int64_t convertAmount(std::int64_t const amount, ExchangeRate const& rate, CurrencyPair const pair) noexcept
  {
    if (amount == 0)
    {
      return 0;
    }

    constexpr std::int64_t kMicro = 1'000'000;
    auto const numerator = std::abs(amount) * rate.micro * scale(pair.to);
    auto const divisor = kMicro * scale(pair.from);
    auto const converted = std::max<std::int64_t>((numerator + (divisor / 2)) / divisor, 1);
    return amount < 0 ? -converted : converted;
  }
} // namespace nest
