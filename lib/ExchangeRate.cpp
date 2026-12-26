// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/ExchangeRate.h>

#include <nest/Calendar.h>

#include <glaze/glaze.hpp>
#include <httplib.h>

#include <algorithm>
#include <cstdlib>
#include <format>
#include <optional>
#include <string>
#include <utility>

namespace nest
{
  namespace
  {
    constexpr std::int64_t kMicro = 1'000'000;
    constexpr std::int64_t kFenPerYuan = 100;
    constexpr auto kHost = "api.frankfurter.dev";

    // How long a rate of an earlier day is used before asking for a newer one.
    constexpr auto kFreshFor = std::chrono::hours{1};

    struct RatesReply final
    {
      glz::raw_json JPY{}; // its digits, since a double would not keep them
    };

    struct RateReply final
    {
      glz::raw_json amount{};
      std::string base{};
      std::string date{};
      RatesReply rates{};
    };

    struct RateOptions final : glz::opts
    {
      bool validate_trailing_whitespace = true;
      bool validate_skipped = true;
    };

    bool isUnit(std::string_view const amount)
    {
      return amount == "1" || (amount.starts_with("1.") && amount.size() > 2 &&
                               amount.find_first_not_of('0', 2) == std::string_view::npos);
    }

    bool isDigits(std::string_view const text)
    {
      return !text.empty() && std::ranges::all_of(text, [](char const c) { return c >= '0' && c <= '9'; });
    }

    // A plain decimal below 1000 in millionths, rounded; empty when it is none.
    std::optional<std::int64_t> parseMicro(std::string_view const text)
    {
      auto const point = text.find('.');
      auto const whole = text.substr(0, point);
      auto const fraction = point == std::string_view::npos ? std::string_view{"0"} : text.substr(point + 1);

      if (!isDigits(whole) || whole.size() > 3 || !isDigits(fraction))
      {
        return std::nullopt;
      }

      std::int64_t micro = std::stoll(std::string{whole});

      for (std::size_t i = 0; i < 6; ++i)
      {
        micro = micro * 10 + (i < fraction.size() ? fraction[i] - '0' : 0);
      }

      micro += fraction.size() > 6 && fraction[6] >= '5' ? 1 : 0;
      return micro > 0 ? std::optional{micro} : std::nullopt;
    }
  } // namespace

  std::int64_t toYen(std::int64_t const fen, ExchangeRate const& rate) noexcept
  {
    constexpr auto kDivisor = kMicro * kFenPerYuan;
    auto const yen = std::max<std::int64_t>((std::abs(fen) * rate.micro + kDivisor / 2) / kDivisor, 1);
    return fen < 0 ? -yen : yen;
  }

  Result<ExchangeRate> parseRate(std::string_view const json)
  {
    auto reply = RateReply{};

    if (glz::read<RateOptions{{.error_on_unknown_keys = false}}>(reply, json) || reply.base != "CNY" ||
        !isUnit(reply.amount.str))
    {
      return makeError(Error::Code::Unavailable, "the rate service sent something else than a rate of CNY");
    }

    auto const optMicro = parseMicro(reply.rates.JPY.str);
    auto const optDate = parseDate(reply.date);

    if (!optMicro || !optDate)
    {
      return makeError(Error::Code::Unavailable, "the rate service sent an unusable rate or date");
    }

    return ExchangeRate{.micro = *optMicro, .date = *optDate};
  }

  Result<ExchangeRate> fetchRate(std::chrono::year_month_day const day, std::chrono::seconds const timeout)
  {
    auto client = httplib::SSLClient{kHost, 443};
    client.enable_server_certificate_verification(true);
    client.set_connection_timeout(timeout);
    client.set_read_timeout(timeout);
    client.set_max_timeout(timeout); // the one before is for each piece of the answer

    auto const response = client.Get(std::format("/v1/{}?base=CNY&symbols=JPY", formatDate(day)));

    if (!response)
    {
      return makeError(Error::Code::Unavailable,
                       std::format("GET https://{} failed: {}", kHost, httplib::to_string(response.error())));
    }

    if (response->status != 200)
    {
      return makeError(Error::Code::Unavailable, std::format("GET https://{}: HTTP {}", kHost, response->status));
    }

    return parseRate(response->body);
  }

  RateBook::RateBook(RateFetcher fetch, std::chrono::seconds const restAfterFailure)
    : _fetch{std::move(fetch)}, _restAfterFailure{restAfterFailure}
  {
  }

  Result<ExchangeRate> RateBook::rateFor(std::chrono::year_month_day const day, std::chrono::sys_seconds const now)
  {
    auto const key = std::chrono::sys_days{day};

    {
      auto const lock = std::scoped_lock{_mutex};
      auto const resting = _optFailedAt && now - *_optFailedAt < _restAfterFailure;

      if (auto const it = _pages.find(key); it != _pages.end())
      {
        auto const& page = it->second;
        // The rate of the day itself stays the latest for it.
        if (resting || page.rate.date == day || now - page.fetchedAt < kFreshFor)
        {
          return page.rate;
        }
      }
      else if (resting)
      {
        return makeError(Error::Code::Unavailable, "the rate service has just failed");
      }
    }

    auto rateRes = _fetch(day);

    if (rateRes)
    {
      auto const age = key - std::chrono::sys_days{rateRes->date};
      if (!rateRes->date.ok() || age < std::chrono::days{0} || age > kMaxRateAge)
      {
        rateRes = makeError(Error::Code::Unavailable, "the rate service has no usable rate for " + formatDate(day));
      }
    }

    // A concurrent fetch may have published a newer quote while this one waited.
    auto const lock = std::scoped_lock{_mutex};
    auto const it = _pages.find(key);
    if (!rateRes)
    {
      _optFailedAt = std::max(now, _optFailedAt.value_or(now));
      return it == _pages.end() ? rateRes : Result<ExchangeRate>{it->second.rate};
    }

    if (it != _pages.end() && (it->second.rate.date > rateRes->date ||
                               (it->second.rate.date == rateRes->date && it->second.fetchedAt >= now)))
    {
      return it->second.rate;
    }

    _pages.insert_or_assign(key, Page{.rate = *rateRes, .fetchedAt = now});
    return rateRes;
  }
} // namespace nest
