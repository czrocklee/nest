// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Calendar.h>

#include <nest/Error.h>
#include <nest/detail/Text.h>

#include <chrono>
#include <cstdint>
#include <exception>
#include <format>
#include <optional>
#include <string>
#include <string_view>

namespace nest
{
  namespace
  {
    constexpr auto kMonthLength = std::string_view{"YYYY-MM"}.size();
    constexpr auto kDateLength = std::string_view{"YYYY-MM-DD"}.size();
  } // namespace

  Result<Calendar> Calendar::create(std::string_view const timeZoneName)
  {
    try
    {
      return Calendar{*std::chrono::locate_zone(timeZoneName)};
    }
    catch (std::exception const& exception)
    {
      return makeError(
        Error::Code::InvalidInput, std::format("unknown time zone '{}': {}", timeZoneName, exception.what()));
    }
  }

  Calendar::Calendar(std::chrono::time_zone const& zone) noexcept
    : _zone{&zone}
  {
  }

  std::chrono::year_month_day Calendar::localDate(std::chrono::sys_seconds const instant) const
  {
    auto const localTime = _zone->to_local(instant);
    return std::chrono::year_month_day{std::chrono::floor<std::chrono::local_days::duration>(localTime)};
  }

  std::chrono::year_month Calendar::localMonth(std::chrono::sys_seconds const instant) const
  {
    auto const date = localDate(instant);
    return std::chrono::year_month{date.year(), date.month()};
  }

  std::string_view Calendar::timeZoneName() const noexcept
  {
    return _zone->name();
  }

  std::chrono::sys_seconds Calendar::monthStart(std::chrono::year_month const month) const
  {
    return _zone->to_sys(std::chrono::local_seconds{std::chrono::local_days{month / 1}}, std::chrono::choose::earliest);
  }

  std::optional<std::chrono::year_month> parseMonth(std::string_view const text)
  {
    if (text.size() != kMonthLength || text[4] != '-')
    {
      return std::nullopt;
    }

    auto const optYear = detail::parseNumber<std::uint32_t>(text.substr(0, 4));
    auto const optMonth = detail::parseNumber<std::uint32_t>(text.substr(5, 2));

    if (!optYear || !optMonth)
    {
      return std::nullopt;
    }

    auto const month =
      std::chrono::year_month{std::chrono::year{static_cast<std::int32_t>(*optYear)}, std::chrono::month{*optMonth}};

    if (!month.ok())
    {
      return std::nullopt;
    }

    return month;
  }

  std::string formatMonth(std::chrono::year_month const month)
  {
    return std::format("{:%Y-%m}", month);
  }

  std::optional<std::chrono::year_month_day> parseDate(std::string_view const text)
  {
    if (text.size() != kDateLength || text[kMonthLength] != '-')
    {
      return std::nullopt;
    }

    auto const optMonth = parseMonth(text.substr(0, kMonthLength));
    auto const optDay = detail::parseNumber<std::uint32_t>(text.substr(kMonthLength + 1));

    if (!optMonth || !optDay)
    {
      return std::nullopt;
    }

    auto const date = *optMonth / std::chrono::day{*optDay};
    return date.ok() ? std::optional{date} : std::nullopt;
  }

  std::string formatDate(std::chrono::year_month_day const date)
  {
    return std::format("{:%F}", date);
  }

  std::string formatTimestamp(std::chrono::sys_seconds const instant)
  {
    return std::format("{:%Y-%m-%dT%H:%M:%SZ}", instant);
  }
} // namespace nest
