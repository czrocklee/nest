// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "Server.h"
#include "ServerOptions.h"
#include <nest/Currency.h>
#include <nest/ExchangeRate.h>
#include <nest/JwksClient.h>

#include <chrono>
#include <cstddef>
#include <iostream>
#include <span>
#include <string>

int main(int argc, char** argv)
{
  static constexpr auto kJwksTimeout = std::chrono::seconds{10};
  // For connecting and for the answer each: the page gives a send ten seconds.
  static constexpr auto kRateTimeout = std::chrono::seconds{3};
  static constexpr auto kRateFailureCooldown = std::chrono::seconds{60};

  auto const optionsRes =
    nest::server::parseServerOptions(std::span<char const* const>{argv, static_cast<std::size_t>(argc)});

  if (!optionsRes)
  {
    std::cerr << "nest-server: " << optionsRes.error().message << '\n' << nest::server::serverUsage();
    return 2;
  }

  auto rates = nest::RateBook{[](nest::CurrencyPair const pair, std::chrono::year_month_day const day)
                              { return nest::fetchRate(pair, day, kRateTimeout); },
                              kRateFailureCooldown};
  return nest::server::runServer(
    *optionsRes,
    [teamDomain = optionsRes->accessTeamDomain] { return nest::fetchAccessKeys(teamDomain, kJwksTimeout); },
    rates);
}
