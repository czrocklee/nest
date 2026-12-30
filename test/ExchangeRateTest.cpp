// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/ExchangeRate.h>

#include <nest/Currency.h>
#include <nest/Error.h>

#include <catch2/catch_message.hpp>
#include <catch2/catch_test_macros.hpp>

#include <atomic>
#include <chrono>
#include <cstdint>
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
  constexpr auto kPreviousDay = 2026y / std::chrono::December / 23d;
  constexpr auto kNextDay = 2026y / std::chrono::December / 25d;
  constexpr auto kExpiredDate = 2026y / std::chrono::December / 16d;
  constexpr auto kRetryDelay = std::chrono::seconds{60};
  constexpr auto kCnyJpy = CurrencyPair{.from = Currency::Cny, .to = Currency::Jpy};
  constexpr auto kJpyUsd = CurrencyPair{.from = Currency::Jpy, .to = Currency::Usd};

  std::string reply(std::string const& rate, std::string const& date = "2026-12-23")
  {
    return std::format(R"({{"amount":1.0,"base":"CNY","date":"{}","rates":{{"JPY":{}}}}})", date, rate);
  }
} // namespace

TEST_CASE("Currency - only supported uppercase codes name currencies")
{
  for (auto const& [currency, code] : {
         std::pair{Currency::Jpy, "JPY"},
         std::pair{Currency::Cny, "CNY"},
         std::pair{Currency::Usd, "USD"},
         std::pair{Currency::Eur, "EUR"},
         std::pair{Currency::Gbp, "GBP"},
       })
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
  constexpr auto kUsdEur = CurrencyPair{.from = Currency::Usd, .to = Currency::Eur};
  CHECK(nest::convertAmount(100, {.micro = 925'000}, kUsdEur) == 93);
  CHECK(nest::convertAmount(-5, {.micro = 7'000}, kJpyUsd) == -4);
  CHECK(nest::convertAmount(-50'000'000, {.micro = 1'000'000'000}, kJpyUsd) == -5'000'000'000'000);
  // The fractional cent is 0.4999, indistinguishable from 0.5 in a double at this size.
  CHECK(nest::convertAmount(49'999'999, {.micro = 999'995'001}, kJpyUsd) == 4'999'974'905'000);
}

TEST_CASE("parseRate - keeps the digits of the reply")
{
  using Quote = std::pair<char const*, std::int32_t>;

  for (auto const& [text, micro] : {
         Quote{"24.133", 24'133'000},
         Quote{"24", 24'000'000},
         Quote{"0.041437", 41'437},
         Quote{"24.1330004", 24'133'000},
         Quote{"24.1330005", 24'133'001},
         Quote{"999.999999", 999'999'999},
         Quote{"1000", 1'000'000'000},
       })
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
  constexpr auto kBody = R"({"amount":1,"base":"GBP","date":"2026-12-23","rates":{"JPY":200,"EUR":1.1654}})";
  CHECK(nest::parseRate({Currency::Gbp, Currency::Eur}, kBody).value().micro == 1'165'400);
  CHECK_FALSE(nest::parseRate({Currency::Gbp, Currency::Usd}, kBody).has_value());
  CHECK_FALSE(nest::parseRate({Currency::Usd, Currency::Eur}, kBody).has_value());
}

TEST_CASE("parseRate - refuses malformed replies and unusable rates")
{
  for (auto const& body : {
         std::string{},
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
         reply("24.1", ""),
       })
  {
    INFO(body);
    auto const res = nest::parseRate(kCnyJpy, body);
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == Error::Code::Unavailable);
  }
}

TEST_CASE("RateBook - a failed pair does not block or borrow another pair's preview")
{
  constexpr auto kCnyUsd = CurrencyPair{.from = Currency::Cny, .to = Currency::Usd};
  constexpr auto kUsdJpy = CurrencyPair{.from = Currency::Usd, .to = Currency::Jpy};
  constexpr auto kJpyCny = CurrencyPair{.from = Currency::Jpy, .to = Currency::Cny};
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
                             kRetryDelay};
  auto const now = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  CHECK_FALSE(book.rateFor(kCnyJpy, kDay, now).has_value());
  CHECK(book.rateFor(kCnyUsd, kDay, now).value().micro == 2);
  CHECK(book.rateFor(kUsdJpy, kDay, now).value().micro == 3);
  CHECK(book.rateFor(kJpyCny, kDay, now).value().micro == 4);
  auto const retryTime = now + std::chrono::seconds{1};
  CHECK_FALSE(book.rateFor(kCnyJpy, kDay, retryTime).has_value());
  CHECK(book.rateFor(kCnyUsd, kDay, retryTime).value().micro == 2);
  CHECK(book.rateFor(kUsdJpy, kDay, retryTime).value().micro == 3);
  CHECK(asked == std::vector<CurrencyPair>{kCnyJpy, kCnyUsd, kUsdJpy, kJpyCny});
}

TEST_CASE("RateBook - asks again only when a newer rate may have come out")
{
  std::int32_t asked = 0;
  auto answerRes = Result<ExchangeRate>{ExchangeRate{.micro = 1, .date = kPreviousDay}};
  auto book = nest::RateBook{[&](CurrencyPair, std::chrono::year_month_day)
                             {
                               ++asked;
                               return answerRes;
                             },
                             kRetryDelay};
  auto const start = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  REQUIRE(book.rateFor(kCnyJpy, kDay, start).has_value());
  CHECK(book.rateFor(kCnyJpy, kDay, start + std::chrono::minutes{59}).value().micro == 1);
  CHECK(asked == 1);

  // The one of the day itself is final.
  answerRes = ExchangeRate{.micro = 2, .date = kDay};
  CHECK(book.rateFor(kCnyJpy, kDay, start + std::chrono::minutes{60}).value().micro == 2);
  CHECK(book.rateFor(kCnyJpy, kDay, start + std::chrono::hours{1000}).value().micro == 2);
  CHECK(asked == 2);

  // Another day has its own.
  CHECK(book.rateFor(kCnyJpy, kNextDay, start).value().micro == 2);
  CHECK(asked == 3);
}

TEST_CASE("RateBook - passes on neither a failure as an answer nor a rate of the wrong day")
{
  auto answerRes = Result<ExchangeRate>{nest::makeError(Error::Code::Unavailable, "down")};
  auto book =
    nest::RateBook{[&](CurrencyPair, std::chrono::year_month_day) { return answerRes; }, std::chrono::seconds{0}};
  auto const now = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  CHECK_FALSE(book.rateFor(kCnyJpy, kDay, now).has_value());

  for (auto const micro : {-1, 0, 1'000'000'001})
  {
    answerRes = ExchangeRate{.micro = micro, .date = kDay};
    CHECK_FALSE(book.rateFor(kCnyJpy, kDay, now).has_value());
  }

  for (auto const date : {kExpiredDate, kNextDay})
  {
    answerRes = ExchangeRate{.micro = 1, .date = date};
    auto const res = book.rateFor(kCnyJpy, kDay, now);
    REQUIRE_FALSE(res.has_value());
    CHECK(res.error().code == Error::Code::Unavailable);
  }

  constexpr auto kOldestValidDate = 2026y / std::chrono::December / 17d;
  answerRes = ExchangeRate{.micro = 1, .date = kOldestValidDate};
  CHECK(book.rateFor(kCnyJpy, kDay, now).has_value());
}

TEST_CASE("RateBook - a late quote or failure cannot displace a newer one")
{
  auto started = std::latch{1};
  auto resume = std::latch{1};
  auto fetching = std::atomic_flag{};
  auto lateRes = Result<ExchangeRate>{};
  SECTION("older quote")
  {
    lateRes = ExchangeRate{.micro = 1, .date = kPreviousDay};
  }

  SECTION("failure")
  {
    lateRes = nest::makeError(Error::Code::Unavailable, "down");
  }

  auto book = nest::RateBook{[&](CurrencyPair, std::chrono::year_month_day) -> Result<ExchangeRate>
                             {
                               if (!fetching.test_and_set())
                               {
                                 started.count_down();
                                 resume.wait();
                                 return lateRes;
                               }

                               return ExchangeRate{.micro = 2, .date = kDay};
                             },
                             kRetryDelay};
  auto const now = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  auto first = std::async(std::launch::async, [&] { return book.rateFor(kCnyJpy, kDay, now); });
  started.wait();
  auto const freshRes = book.rateFor(kCnyJpy, kDay, now + std::chrono::seconds{1});
  resume.count_down();
  CHECK(freshRes.value().micro == 2);
  CHECK(first.get().value().micro == 2);
  CHECK(book.rateFor(kCnyJpy, kDay, now + std::chrono::seconds{2}).value().micro == 2);
}

TEST_CASE("RateBook - leaves a service that failed alone for a while, whatever the day")
{
  std::int32_t asked = 0;
  auto answerRes = Result<ExchangeRate>{ExchangeRate{.micro = 1, .date = kPreviousDay}};
  auto book = nest::RateBook{[&](CurrencyPair, std::chrono::year_month_day)
                             {
                               ++asked;
                               return answerRes;
                             },
                             kRetryDelay};
  auto const start = std::chrono::sys_seconds{std::chrono::sys_days{kDay}};
  REQUIRE(book.rateFor(kCnyJpy, kDay, start).has_value());
  SECTION("no answer")
  {
    answerRes = nest::makeError(Error::Code::Unavailable, "down");
  }

  SECTION("too old")
  {
    answerRes = ExchangeRate{.micro = 3, .date = kExpiredDate};
  }

  SECTION("in the future")
  {
    answerRes = ExchangeRate{.micro = 3, .date = kNextDay};
  }

  // What it said about this day before is better than nothing.
  auto const failedAt = start + std::chrono::hours{2};
  CHECK(book.rateFor(kCnyJpy, kDay, failedAt).value().micro == 1);
  CHECK(asked == 2);
  answerRes = ExchangeRate{.micro = 2, .date = kPreviousDay};
  auto const earlyRetryTime = failedAt + std::chrono::seconds{59};
  CHECK(book.rateFor(kCnyJpy, kDay, earlyRetryTime).value().micro == 1);
  CHECK_FALSE(book.rateFor(kCnyJpy, kPreviousDay, earlyRetryTime).has_value());
  CHECK(asked == 2);
  auto const retryAt = failedAt + std::chrono::seconds{60};
  CHECK(book.rateFor(kCnyJpy, kDay, retryAt).value().micro == 2);
  CHECK(book.rateFor(kCnyJpy, kPreviousDay, retryAt).value().micro == 2);
  CHECK(asked == 4);
}
