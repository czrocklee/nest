// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

// nest-server with Access keys read from a local JWK set file instead of
// Cloudflare. Built only with the tests and never installed.
//
// Usage: nest-test-server --test-jwks FILE <nest-server options>
//
// With NEST_TEST_HOLD=FILE in the environment, the first creation creates
// FILE and waits, before its write transaction, until FILE is removed.
//
// Every pair and day uses the number in the file NEST_TEST_RATE names,
// or fails to fetch a rate while there is no such file. Each lookup appends
// "FROM TO DATE" to that name plus ".calls".

#include "../../app/server/Server.h"
#include "../../app/server/ServerOptions.h"
#include <nest/Calendar.h>
#include <nest/Currency.h>
#include <nest/Error.h>
#include <nest/ExchangeRate.h>
#include <nest/JwksClient.h>

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <format>
#include <fstream>
#include <ios>
#include <span>
#include <sstream>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace
{
  void holdFirstCreation()
  {
    static auto isHeld = std::atomic_flag{};
    auto const* const path = std::getenv("NEST_TEST_HOLD");

    if (path == nullptr || isHeld.test_and_set())
    {
      return;
    }

    auto holdFile = std::filesystem::path{};
    holdFile.assign(std::filesystem::path::string_type{path});
    std::ofstream{holdFile}.close();

    constexpr auto kPollInterval = std::chrono::milliseconds{5};

    while (std::filesystem::exists(holdFile))
    {
      std::this_thread::sleep_for(kPollInterval);
    }
  }

  nest::Result<nest::ExchangeRate> readRate(nest::CurrencyPair const pair, std::chrono::year_month_day const day)
  {
    auto const* const path = std::getenv("NEST_TEST_RATE");

    if (path != nullptr)
    {
      std::ofstream{std::string{path} + ".calls", std::ios::app}
        << nest::currencyName(pair.from) << ' ' << nest::currencyName(pair.to) << ' ' << nest::formatDate(day) << '\n';
    }

    auto stream = std::ifstream{path == nullptr ? "" : path};
    auto rate = std::string{};

    if (!(stream >> rate))
    {
      return nest::makeError(nest::Error::Code::Unavailable, "there is no test rate");
    }

    return nest::parseRate(pair,
                           std::format(R"({{"amount":1.0,"base":"{}","date":"{}","rates":{{"{}":{}}}}})",
                                       nest::currencyName(pair.from),
                                       nest::formatDate(day),
                                       nest::currencyName(pair.to),
                                       rate));
  }
} // namespace

int main(int argc, char** argv)
{
  if (argc < 3 || std::string_view{argv[1]} != "--test-jwks")
  {
    std::fputs("usage: nest-test-server --test-jwks FILE <nest-server options>\n", stderr);
    return 2;
  }

  auto const jwksPath = std::string{argv[2]};
  auto arguments = std::vector<char const*>{argv[0]};
  arguments.insert(arguments.end(), argv + 3, argv + argc);

  auto const optionsRes = nest::server::parseServerOptions(std::span<char const* const>{arguments});

  if (!optionsRes)
  {
    std::fputs("nest-test-server: ", stderr);
    std::fputs(optionsRes.error().message.c_str(), stderr);
    std::fputc('\n', stderr);
    return 2;
  }

  auto rates = nest::RateBook{readRate, std::chrono::seconds{0}};
  return nest::server::runServer(
    *optionsRes,
    [jwksPath] -> nest::Result<std::vector<nest::AccessKey>>
    {
      auto stream = std::ifstream{};
      stream.open(jwksPath);

      if (!stream)
      {
        return nest::makeError(nest::Error::Code::Unavailable, std::format("cannot read {}", jwksPath));
      }

      auto buffer = std::ostringstream{};
      buffer << stream.rdbuf();
      return nest::parseAccessKeys(buffer.str());
    },
    rates,
    holdFirstCreation);
}
