// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/ExchangeRate.h>

#include <catch2/catch_test_macros.hpp>

#include <atomic>
#include <chrono>
#include <format>
#include <future>
#include <latch>
#include <string>
#include <utility>
#include <vector>

using namespace std::chrono_literals;
using nest::Error;
using nest::ExchangeRate;
using nest::Result;

namespace
{
  constexpr auto kDay = 2026y / std::chrono::December / 24d;

  std::string reply(std::string const& rate, std::string const& date = "2026-12-23")
  {
    return std::format(R"({{"amount":1.0,"base":"CNY","date":"{}","rates":{{"JPY":{}}}}})", date, rate);
  }
} // namespace

TEST_CASE("toYen - rounds half away from zero and never to nothing")
{
  auto const rate = [](std::int64_t const micro) { return ExchangeRate{.micro = micro, .date = kDay}; };
  CHECK(nest::toYen(8650, rate(24'091'000)) == 2084);
  CHECK(nest::toYen(-8650, rate(24'091'000)) == -2084);
  CHECK(nest::toYen(1000, rate(20'050'000)) == 201); // 200.5
  CHECK(nest::toYen(-1000, rate(20'050'000)) == -201);
  CHECK(nest::toYen(1000, rate(20'049'900)) == 200);
  CHECK(nest::toYen(1, rate(24'091'000)) == 1); // 0.24
  CHECK(nest::toYen(-1, rate(24'091'000)) == -1);
  CHECK(nest::toYen(50'000'000, rate(999'999'999)) == 500'000'000);
}

TEST_CASE("parseRate - keeps the digits of the reply")
{
  for (auto const& [text, micro] : {std::pair{"24.133", 24'133'000},
                                    std::pair{"24", 24'000'000},
                                    std::pair{"0.041437", 41'437},
                                    std::pair{"24.1330004", 24'133'000},
                                    std::pair{"24.1330005", 24'133'001},
                                    std::pair{"999.999999", 999'999'999}})
  {
    INFO(text);
    auto const res = nest::parseRate(reply(text));
    REQUIRE(res.has_value());
    CHECK(res->micro == micro);
    CHECK(res->date == 2026y / std::chrono::December / 23d);
  }
}

TEST_CASE("parseRate - refuses anything that is not a rate of CNY")
{
  for (auto const& body : {std::string{},
                           std::string{"<html></html>"},
                           std::string{R"({"base":"CNY","date":"2026-12-23","rates":{}})"},
                           std::string{R"({"amount":1,"base":"EUR","date":"2026-12-23","rates":{"JPY":180.1}})"},
                           std::string{R"({"base":"CNY","date":"2026-12-23","rates":{"JPY":24}})"},
                           std::string{R"({"amount":2,"base":"CNY","date":"2026-12-23","rates":{"JPY":48}})"},
                           reply("24") + "garbage",
                           reply("24") + "{}",
                           reply("024"),
                           reply("0"),
                           reply("0.0000001"),
                           reply("-24.1"),
                           reply("2.4e1"),
                           reply("1000"),
                           reply("\"24.1\""),
                           reply("null"),
                           reply("24.1", "2026-12-32"),
                           reply("24.1", "")})
  {
    INFO(body);
    auto const res = nest::parseRate(body);
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == Error::Code::Unavailable);
  }
}

TEST_CASE("RateBook - asks again only when a newer rate may have come out")
{
  auto asked = 0;
  auto answer = Result<ExchangeRate>{ExchangeRate{.micro = 1, .date = kDay.year() / kDay.month() / 23d}};
  auto book = nest::RateBook{[&](std::chrono::year_month_day)
                             {
                               ++asked;
                               return answer;
                             },
                             60s};
  auto const start = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  REQUIRE(book.rateFor(kDay, start).has_value());
  CHECK(book.rateFor(kDay, start + 59min)->micro == 1);
  CHECK(asked == 1);

  // The one of the day itself is final.
  answer = ExchangeRate{.micro = 2, .date = kDay};
  CHECK(book.rateFor(kDay, start + 60min)->micro == 2);
  CHECK(book.rateFor(kDay, start + 1000h)->micro == 2);
  CHECK(asked == 2);

  // Another day has its own.
  CHECK(book.rateFor(2026y / std::chrono::December / 25d, start)->micro == 2);
  CHECK(asked == 3);
}

TEST_CASE("RateBook - passes on neither a failure as an answer nor a rate of the wrong day")
{
  auto answer = Result<ExchangeRate>{nest::makeError(Error::Code::Unavailable, "down")};
  auto book = nest::RateBook{[&](std::chrono::year_month_day) { return answer; }, 0s};
  auto const now = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  CHECK_FALSE(book.rateFor(kDay, now).has_value());

  for (auto const date : {2026y / std::chrono::December / 16d, 2026y / std::chrono::December / 25d})
  {
    answer = ExchangeRate{.micro = 1, .date = date};
    auto const res = book.rateFor(kDay, now);
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == Error::Code::Unavailable);
  }

  answer = ExchangeRate{.micro = 1, .date = 2026y / std::chrono::December / 17d};
  CHECK(book.rateFor(kDay, now).has_value());
}

TEST_CASE("RateBook - a late quote or failure cannot displace a newer one")
{
  auto started = std::latch{1};
  auto resume = std::latch{1};
  auto fetching = std::atomic_flag{};
  auto late = Result<ExchangeRate>{};
  SECTION("older quote")
  {
    late = ExchangeRate{.micro = 1, .date = 2026y / std::chrono::December / 23d};
  }
  SECTION("failure")
  {
    late = nest::makeError(Error::Code::Unavailable, "down");
  }
  auto book = nest::RateBook{[&](std::chrono::year_month_day) -> Result<ExchangeRate>
                             {
                               if (!fetching.test_and_set())
                               {
                                 started.count_down();
                                 resume.wait();
                                 return late;
                               }
                               return ExchangeRate{.micro = 2, .date = kDay};
                             },
                             60s};
  auto const now = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  auto first = std::async(std::launch::async, [&] { return book.rateFor(kDay, now); });
  started.wait();
  auto const fresh = book.rateFor(kDay, now + 1s);
  resume.count_down();
  CHECK(fresh.value().micro == 2);
  CHECK(first.get().value().micro == 2);
  CHECK(book.rateFor(kDay, now + 2s).value().micro == 2);
}

TEST_CASE("RateBook - leaves a service that failed alone for a while, whatever the day")
{
  auto const eve = 2026y / std::chrono::December / 23d;
  auto asked = 0;
  auto answer = Result<ExchangeRate>{ExchangeRate{.micro = 1, .date = eve}};
  auto book = nest::RateBook{[&](std::chrono::year_month_day)
                             {
                               ++asked;
                               return answer;
                             },
                             60s};
  auto const start = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  REQUIRE(book.rateFor(kDay, start).has_value());
  SECTION("no answer")
  {
    answer = nest::makeError(Error::Code::Unavailable, "down");
  }
  SECTION("too old")
  {
    answer = ExchangeRate{.micro = 3, .date = 2026y / std::chrono::December / 16d};
  }
  SECTION("in the future")
  {
    answer = ExchangeRate{.micro = 3, .date = 2026y / std::chrono::December / 25d};
  }

  // What it said about this day before is better than nothing.
  auto const failedAt = start + 2h;
  CHECK(book.rateFor(kDay, failedAt)->micro == 1);
  CHECK(asked == 2);
  answer = ExchangeRate{.micro = 2, .date = eve};
  CHECK(book.rateFor(kDay, failedAt + 59s)->micro == 1);
  CHECK_FALSE(book.rateFor(eve, failedAt + 59s).has_value());
  CHECK(asked == 2);
  CHECK(book.rateFor(kDay, failedAt + 60s)->micro == 2);
  CHECK(book.rateFor(eve, failedAt + 60s)->micro == 2);
  CHECK(asked == 4);
}
