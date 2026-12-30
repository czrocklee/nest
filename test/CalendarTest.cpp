// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Calendar.h>

#include "TestSupport.h"
#include <nest/Error.h>

#include <catch2/catch_message.hpp>
#include <catch2/catch_test_macros.hpp>

#include <chrono>

using namespace std::chrono_literals;
using nest::test::codeOf;

namespace
{
  constexpr auto kTokyoMidnightUtcOffset = std::chrono::hours{15};
  constexpr auto kHalfPastMidnightUtcOffset = kTokyoMidnightUtcOffset + std::chrono::minutes{30};

  std::chrono::sys_seconds utcTime(std::chrono::year_month_day const date, std::chrono::seconds const midnightOffset)
  {
    return std::chrono::sys_days{date} + midnightOffset;
  }
} // namespace

TEST_CASE("parseMonth accepts only canonical valid months")
{
  CHECK(nest::parseMonth("2027-01") == std::chrono::year_month{2027y, std::chrono::January});
  CHECK(nest::parseMonth("2027-12").has_value());

  for (auto const* text : {"2027-13", "2027-00", "2027-1", "2027/01", "+027-01", "-027-01", "abcd-01", ""})
  {
    INFO(text);
    CHECK_FALSE(nest::parseMonth(text).has_value());
  }
}

TEST_CASE("parseDate accepts only canonical dates that exist")
{
  CHECK(nest::parseDate("2028-02-29") == 2028y / std::chrono::February / 29d);
  CHECK(nest::formatDate(2027y / std::chrono::March / 4d) == "2027-03-04");

  for (auto const* text : {"2027-02-29", "2027-04-31", "2027-01-00", "2027-1-01", "2027-01-1", "2027-01/01", ""})
  {
    INFO(text);
    CHECK_FALSE(nest::parseDate(text).has_value());
  }
}

TEST_CASE("formatTimestamp writes UTC to the second")
{
  CHECK(nest::formatTimestamp(utcTime({2027y, std::chrono::January, 31d}, kHalfPastMidnightUtcOffset)) ==
        "2027-01-31T15:30:00Z");
}

TEST_CASE("Calendar - Tokyo local date crosses the month boundary at 15:00 UTC")
{
  auto const calendarRes = nest::Calendar::create("Asia/Tokyo");
  REQUIRE(calendarRes.has_value());

  auto const beforeMidnightTime =
    utcTime({2027y, std::chrono::January, 31d}, kTokyoMidnightUtcOffset - std::chrono::seconds{1});
  auto const afterMidnightTime = utcTime({2027y, std::chrono::January, 31d}, kHalfPastMidnightUtcOffset);

  CHECK(calendarRes->localDate(beforeMidnightTime) == std::chrono::year_month_day{2027y, std::chrono::January, 31d});
  CHECK(calendarRes->localDate(afterMidnightTime) == std::chrono::year_month_day{2027y, std::chrono::February, 1d});
  CHECK(calendarRes->localMonth(afterMidnightTime) == std::chrono::year_month{2027y, std::chrono::February});
  CHECK(calendarRes->monthStart(2027y / std::chrono::February) ==
        utcTime(2027y / std::chrono::January / 31, kTokyoMidnightUtcOffset));
}

TEST_CASE("Calendar - unknown time zone is an input error")
{
  CHECK(codeOf(nest::Calendar::create("Mars/Olympus_Mons")) == nest::Error::Code::InvalidInput);
}
