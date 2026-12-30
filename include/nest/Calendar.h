// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <chrono>
#include <optional>
#include <string>
#include <string_view>

namespace nest
{
  // The server and nest-admin must agree on it: the zone decides the ledger's days and months.
  inline constexpr auto kDefaultTimeZone = std::string_view{"Asia/Tokyo"};

  // Maps instants to the household's local calendar. Ledger dates and months
  // are local values; timestamps are stored in UTC.
  class Calendar final
  {
  public:
    static Result<Calendar> create(std::string_view timeZoneName);

    std::chrono::year_month_day localDate(std::chrono::sys_seconds instant) const;
    std::chrono::year_month localMonth(std::chrono::sys_seconds instant) const;
    std::string_view timeZoneName() const noexcept;

    // The instant at which a local month begins.
    std::chrono::sys_seconds monthStart(std::chrono::year_month month) const;

  private:
    explicit Calendar(std::chrono::time_zone const& zone) noexcept;

    std::chrono::time_zone const* _zone;
  };

  // Strict "YYYY-MM"; rejects anything std::chrono does not consider ok().
  std::optional<std::chrono::year_month> parseMonth(std::string_view text);
  std::string formatMonth(std::chrono::year_month month);

  // Strict "YYYY-MM-DD"; rejects dates that do not exist.
  std::optional<std::chrono::year_month_day> parseDate(std::string_view text);
  std::string formatDate(std::chrono::year_month_day date);

  // UTC "YYYY-MM-DDTHH:MM:SSZ".
  std::string formatTimestamp(std::chrono::sys_seconds instant);
} // namespace nest
