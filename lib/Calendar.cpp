// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Calendar.h>

#include <charconv>
#include <exception>
#include <format>
#include <system_error>

namespace nest
{
  namespace
  {
    // from_chars accepts no sign for an unsigned type.
    std::optional<unsigned> parseDigits(std::string_view const text)
    {
      unsigned value = 0;
      auto const [end, ec] = std::from_chars(text.data(), text.data() + text.size(), value);

      if (ec != std::errc{} || end != text.data() + text.size())
      {
        return std::nullopt;
      }

      return value;
    }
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
    auto const local = _zone->to_local(instant);
    return std::chrono::year_month_day{std::chrono::floor<std::chrono::days>(local)};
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

  std::chrono::sys_seconds Calendar::startOf(std::chrono::year_month const month) const
  {
    return _zone->to_sys(std::chrono::local_seconds{std::chrono::local_days{month / 1}}, std::chrono::choose::earliest);
  }

  std::optional<std::chrono::year_month> parseMonth(std::string_view const text)
  {
    if (text.size() != 7 || text[4] != '-')
    {
      return std::nullopt;
    }

    auto const optYear = parseDigits(text.substr(0, 4));
    auto const optMonth = parseDigits(text.substr(5, 2));

    if (!optYear || !optMonth)
    {
      return std::nullopt;
    }

    auto const month =
      std::chrono::year_month{std::chrono::year{static_cast<int>(*optYear)}, std::chrono::month{*optMonth}};

    if (!month.ok())
    {
      return std::nullopt;
    }

    return month;
  }

  std::string formatMonth(std::chrono::year_month const month)
  {
    return std::format("{:04}-{:02}", static_cast<int>(month.year()), static_cast<unsigned>(month.month()));
  }

  std::optional<std::chrono::year_month_day> parseDate(std::string_view const text)
  {
    if (text.size() != 10 || text[7] != '-')
    {
      return std::nullopt;
    }

    auto const optMonth = parseMonth(text.substr(0, 7));
    auto const optDay = parseDigits(text.substr(8));

    if (!optMonth || !optDay)
    {
      return std::nullopt;
    }

    auto const date = *optMonth / std::chrono::day{*optDay};
    return date.ok() ? std::optional{date} : std::nullopt;
  }

  std::string formatDate(std::chrono::year_month_day const date)
  {
    return std::format("{}-{:02}", formatMonth(date.year() / date.month()), static_cast<unsigned>(date.day()));
  }

  std::string formatTimestamp(std::chrono::sys_seconds const instant)
  {
    return std::format("{:%Y-%m-%dT%H:%M:%SZ}", instant);
  }
} // namespace nest
