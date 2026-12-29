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
using nest::Currency;
using nest::CurrencyPair;
using nest::Error;
using nest::ExchangeRate;
using nest::Result;

namespace
{
  constexpr auto kDay = 2026y / std::chrono::December / 24d;
  constexpr auto kCnyJpy = CurrencyPair{Currency::Cny, Currency::Jpy};
  constexpr auto kJpyUsd = CurrencyPair{Currency::Jpy, Currency::Usd};

  std::string reply(std::string const& rate, std::string const& date = "2026-12-23")
  {
    return std::format(R"({{"amount":1.0,"base":"CNY","date":"{}","rates":{{"JPY":{}}}}})", date, rate);
  }
} // namespace

TEST_CASE("Currency - only supported uppercase codes name currencies")
{
  for (auto const& [currency, code] : {std::pair{Currency::Jpy, "JPY"},
                                       std::pair{Currency::Cny, "CNY"},
                                       std::pair{Currency::Usd, "USD"},
                                       std::pair{Currency::Eur, "EUR"},
                                       std::pair{Currency::Gbp, "GBP"}})
  {
    INFO(code);
    CHECK(nest::currencyName(currency) == code);
    CHECK(nest::parseCurrency(code) == currency);
    CHECK(nest::scale(currency) == (currency == Currency::Jpy ? 1 : 100));
  }
  for (auto const* code : {"", "usd", " EUR", "GBPX", "AUD"})
  {
    INFO(code);
    CHECK_FALSE(nest::parseCurrency(code).has_value());
  }
}

TEST_CASE("convertAmount - rounds half away from zero and never loses a nonzero amount")
{
  auto const rate = [](std::int64_t const micro) { return ExchangeRate{.micro = micro, .date = kDay}; };
  CHECK(nest::convertAmount(8650, rate(24'091'000), kCnyJpy) == 2084);
  CHECK(nest::convertAmount(-8650, rate(24'091'000), kCnyJpy) == -2084);
  CHECK(nest::convertAmount(1000, rate(20'050'000), kCnyJpy) == 201); // 200.5
  CHECK(nest::convertAmount(-1000, rate(20'050'000), kCnyJpy) == -201);
  CHECK(nest::convertAmount(1000, rate(20'049'900), kCnyJpy) == 200);
  CHECK(nest::convertAmount(1, rate(24'091'000), kCnyJpy) == 1);
  CHECK(nest::convertAmount(-1, rate(24'091'000), kCnyJpy) == -1);
  CHECK(nest::convertAmount(0, rate(24'091'000), kCnyJpy) == 0);
  CHECK(nest::convertAmount(50'000'000, rate(999'999'999), kCnyJpy) == 500'000'000);
}

TEST_CASE("convertAmount - scales both sides in integer arithmetic")
{
  constexpr auto usdEur = CurrencyPair{Currency::Usd, Currency::Eur};
  CHECK(nest::convertAmount(100, {.micro = 925'000}, usdEur) == 93);
  CHECK(nest::convertAmount(-5, {.micro = 7'000}, kJpyUsd) == -4);
  CHECK(nest::convertAmount(-50'000'000, {.micro = 1'000'000'000}, kJpyUsd) == -5'000'000'000'000);
  // The fractional cent is 0.4999, indistinguishable from 0.5 in a double at this size.
  CHECK(nest::convertAmount(49'999'999, {.micro = 999'995'001}, kJpyUsd) == 4'999'974'905'000);
}

TEST_CASE("parseRate - keeps the digits of the reply")
{
  for (auto const& [text, micro] : {std::pair{"24.133", 24'133'000},
                                    std::pair{"24", 24'000'000},
                                    std::pair{"0.041437", 41'437},
                                    std::pair{"24.1330004", 24'133'000},
                                    std::pair{"24.1330005", 24'133'001},
                                    std::pair{"999.999999", 999'999'999},
                                    std::pair{"1000", 1'000'000'000}})
  {
    INFO(text);
    auto const res = nest::parseRate(kCnyJpy, reply(text));
    REQUIRE(res.has_value());
    CHECK(res->micro == micro);
    CHECK(res->date == 2026y / std::chrono::December / 23d);
  }
}

TEST_CASE("parseRate - matches both currencies and selects the requested quote")
{
  constexpr auto body = R"({"amount":1,"base":"GBP","date":"2026-12-23","rates":{"JPY":200,"EUR":1.1654}})";
  CHECK(nest::parseRate({Currency::Gbp, Currency::Eur}, body).value().micro == 1'165'400);
  CHECK_FALSE(nest::parseRate({Currency::Gbp, Currency::Usd}, body).has_value());
  CHECK_FALSE(nest::parseRate({Currency::Usd, Currency::Eur}, body).has_value());
}

TEST_CASE("parseRate - refuses malformed replies and unusable rates")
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
                           reply("1000.000001"),
                           reply("10000"),
                           reply("\"24.1\""),
                           reply("null"),
                           reply("24.1", "2026-12-32"),
                           reply("24.1", "")})
  {
    INFO(body);
    auto const res = nest::parseRate(kCnyJpy, body);
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == Error::Code::Unavailable);
  }
}

TEST_CASE("RateBook - a failed pair does not block or borrow another pair's preview")
{
  constexpr auto cnyUsd = CurrencyPair{Currency::Cny, Currency::Usd};
  constexpr auto usdJpy = CurrencyPair{Currency::Usd, Currency::Jpy};
  constexpr auto jpyCny = CurrencyPair{Currency::Jpy, Currency::Cny};
  auto asked = std::vector<CurrencyPair>{};
  auto book = nest::RateBook{[&](CurrencyPair const pair, std::chrono::year_month_day const day) -> Result<ExchangeRate>
                             {
                               asked.push_back(pair);
                               if (pair == kCnyJpy)
                               {
                                 return nest::makeError(Error::Code::Unavailable, "down");
                               }
                               return ExchangeRate{.micro = static_cast<std::int64_t>(asked.size()), .date = day};
                             },
                             60s};
  auto const now = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  CHECK_FALSE(book.rateFor(kCnyJpy, kDay, now).has_value());
  CHECK(book.rateFor(cnyUsd, kDay, now).value().micro == 2);
  CHECK(book.rateFor(usdJpy, kDay, now).value().micro == 3);
  CHECK(book.rateFor(jpyCny, kDay, now).value().micro == 4);
  CHECK_FALSE(book.rateFor(kCnyJpy, kDay, now + 1s).has_value());
  CHECK(book.rateFor(cnyUsd, kDay, now + 1s).value().micro == 2);
  CHECK(book.rateFor(usdJpy, kDay, now + 1s).value().micro == 3);
  CHECK(asked == std::vector<CurrencyPair>{kCnyJpy, cnyUsd, usdJpy, jpyCny});
}

TEST_CASE("RateBook - asks again only when a newer rate may have come out")
{
  auto asked = 0;
  auto answer = Result<ExchangeRate>{ExchangeRate{.micro = 1, .date = kDay.year() / kDay.month() / 23d}};
  auto book = nest::RateBook{[&](CurrencyPair, std::chrono::year_month_day)
                             {
                               ++asked;
                               return answer;
                             },
                             60s};
  auto const start = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  REQUIRE(book.rateFor(kCnyJpy, kDay, start).has_value());
  CHECK(book.rateFor(kCnyJpy, kDay, start + 59min).value().micro == 1);
  CHECK(asked == 1);

  // The one of the day itself is final.
  answer = ExchangeRate{.micro = 2, .date = kDay};
  CHECK(book.rateFor(kCnyJpy, kDay, start + 60min).value().micro == 2);
  CHECK(book.rateFor(kCnyJpy, kDay, start + 1000h).value().micro == 2);
  CHECK(asked == 2);

  // Another day has its own.
  CHECK(book.rateFor(kCnyJpy, 2026y / std::chrono::December / 25d, start).value().micro == 2);
  CHECK(asked == 3);
}

TEST_CASE("RateBook - passes on neither a failure as an answer nor a rate of the wrong day")
{
  auto answer = Result<ExchangeRate>{nest::makeError(Error::Code::Unavailable, "down")};
  auto book = nest::RateBook{[&](CurrencyPair, std::chrono::year_month_day) { return answer; }, 0s};
  auto const now = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  CHECK_FALSE(book.rateFor(kCnyJpy, kDay, now).has_value());

  for (auto const micro : {-1, 0, 1'000'000'001})
  {
    answer = ExchangeRate{.micro = micro, .date = kDay};
    CHECK_FALSE(book.rateFor(kCnyJpy, kDay, now).has_value());
  }

  for (auto const date : {2026y / std::chrono::December / 16d, 2026y / std::chrono::December / 25d})
  {
    answer = ExchangeRate{.micro = 1, .date = date};
    auto const res = book.rateFor(kCnyJpy, kDay, now);
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == Error::Code::Unavailable);
  }

  answer = ExchangeRate{.micro = 1, .date = 2026y / std::chrono::December / 17d};
  CHECK(book.rateFor(kCnyJpy, kDay, now).has_value());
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
  auto book = nest::RateBook{[&](CurrencyPair, std::chrono::year_month_day) -> Result<ExchangeRate>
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
  auto first = std::async(std::launch::async, [&] { return book.rateFor(kCnyJpy, kDay, now); });
  started.wait();
  auto const fresh = book.rateFor(kCnyJpy, kDay, now + 1s);
  resume.count_down();
  CHECK(fresh.value().micro == 2);
  CHECK(first.get().value().micro == 2);
  CHECK(book.rateFor(kCnyJpy, kDay, now + 2s).value().micro == 2);
}

TEST_CASE("RateBook - leaves a service that failed alone for a while, whatever the day")
{
  auto const eve = 2026y / std::chrono::December / 23d;
  auto asked = 0;
  auto answer = Result<ExchangeRate>{ExchangeRate{.micro = 1, .date = eve}};
  auto book = nest::RateBook{[&](CurrencyPair, std::chrono::year_month_day)
                             {
                               ++asked;
                               return answer;
                             },
                             60s};
  auto const start = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  REQUIRE(book.rateFor(kCnyJpy, kDay, start).has_value());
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
  CHECK(book.rateFor(kCnyJpy, kDay, failedAt).value().micro == 1);
  CHECK(asked == 2);
  answer = ExchangeRate{.micro = 2, .date = eve};
  CHECK(book.rateFor(kCnyJpy, kDay, failedAt + 59s).value().micro == 1);
  CHECK_FALSE(book.rateFor(kCnyJpy, eve, failedAt + 59s).has_value());
  CHECK(asked == 2);
  CHECK(book.rateFor(kCnyJpy, kDay, failedAt + 60s).value().micro == 2);
  CHECK(book.rateFor(kCnyJpy, eve, failedAt + 60s).value().micro == 2);
  CHECK(asked == 4);
}
