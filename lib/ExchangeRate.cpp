// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/ExchangeRate.h>

#include <nest/Calendar.h>

#include <glaze/glaze.hpp>
#include <httplib.h>

#include <algorithm>
#include <cstdint>
#include <format>
#include <functional>
#include <map>
#include <optional>
#include <string>
#include <utility>

namespace nest
{
  namespace
  {
    constexpr std::int64_t kMaxRateMicro = 1'000'000'000;
    constexpr auto kHost = "api.frankfurter.dev";

    // How long a rate of an earlier day is used before asking for a newer one.
    constexpr auto kFreshFor = std::chrono::hours{1};

    struct RateReply final
    {
      glz::raw_json amount{};
      std::string base{};
      std::string date{};
      // Keep the decimal digits rather than rounding through a double.
      std::map<std::string, glz::raw_json, std::less<>> rates{};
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

    // A plain decimal in millionths, rounded; empty when out of range.
    std::optional<std::int64_t> parseMicro(std::string_view const text)
    {
      auto const point = text.find('.');
      auto const whole = text.substr(0, point);
      auto const fraction = point == std::string_view::npos ? std::string_view{"0"} : text.substr(point + 1);

      if (!isDigits(whole) || whole.size() > 4 || !isDigits(fraction))
      {
        return std::nullopt;
      }

      std::int64_t micro = std::stoll(std::string{whole});

      for (std::size_t i = 0; i < 6; ++i)
      {
        micro = micro * 10 + (i < fraction.size() ? fraction[i] - '0' : 0);
      }

      micro += fraction.size() > 6 && fraction[6] >= '5' ? 1 : 0;
      return micro > 0 && micro <= kMaxRateMicro ? std::optional{micro} : std::nullopt;
    }
  } // namespace

  Result<ExchangeRate> parseRate(CurrencyPair const pair, std::string_view const json)
  {
    auto reply = RateReply{};

    if (glz::read<RateOptions{{.error_on_unknown_keys = false}}>(reply, json) ||
        reply.base != currencyName(pair.from) || !isUnit(reply.amount.str))
    {
      return makeError(Error::Code::Unavailable, "the rate service sent an unexpected base or amount");
    }

    auto const it = reply.rates.find(currencyName(pair.to));
    if (it == reply.rates.end())
    {
      return makeError(Error::Code::Unavailable, "the rate service omitted the requested currency");
    }

    auto const optMicro = parseMicro(it->second.str);
    auto const optDate = parseDate(reply.date);

    if (!optMicro || !optDate)
    {
      return makeError(Error::Code::Unavailable, "the rate service sent an unusable rate or date");
    }

    return ExchangeRate{.micro = *optMicro, .date = *optDate};
  }

  Result<ExchangeRate> fetchRate(CurrencyPair const pair,
                                 std::chrono::year_month_day const day,
                                 std::chrono::seconds const timeout)
  {
    auto client = httplib::SSLClient{kHost, 443};
    client.enable_server_certificate_verification(true);
    client.set_connection_timeout(timeout);
    client.set_read_timeout(timeout);
    client.set_max_timeout(timeout); // the one before is for each piece of the answer

    auto const response = client.Get(
      std::format("/v1/{}?base={}&symbols={}", formatDate(day), currencyName(pair.from), currencyName(pair.to)));

    if (!response)
    {
      return makeError(Error::Code::Unavailable,
                       std::format("GET https://{} failed: {}", kHost, httplib::to_string(response.error())));
    }

    if (response->status != 200)
    {
      return makeError(Error::Code::Unavailable, std::format("GET https://{}: HTTP {}", kHost, response->status));
    }

    return parseRate(pair, response->body);
  }

  RateBook::RateBook(RateFetcher fetch, std::chrono::seconds const restAfterFailure)
    : _fetch{std::move(fetch)}, _restAfterFailure{restAfterFailure}
  {
  }

  Result<ExchangeRate> RateBook::rateFor(CurrencyPair const pair,
                                         std::chrono::year_month_day const day,
                                         std::chrono::sys_seconds const now)
  {
    auto const key = std::chrono::sys_days{day};

    {
      auto const lock = std::scoped_lock{_mutex};
      auto const& cache = _cache[pair];
      auto const resting = cache.optFailedAt && now - *cache.optFailedAt < _restAfterFailure;

      if (auto const it = cache.pages.find(key); it != cache.pages.end())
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

    auto rateRes = _fetch(pair, day);

    if (rateRes)
    {
      auto const age = key - std::chrono::sys_days{rateRes->date};
      if (rateRes->micro <= 0 || rateRes->micro > kMaxRateMicro || !rateRes->date.ok() || age < std::chrono::days{0} ||
          age > kMaxRateAge)
      {
        rateRes = makeError(Error::Code::Unavailable, "the rate service has no usable rate for " + formatDate(day));
      }
    }

    // A concurrent fetch may have published a newer quote while this one waited.
    auto const lock = std::scoped_lock{_mutex};
    auto& cache = _cache[pair];
    auto const it = cache.pages.find(key);
    if (!rateRes)
    {
      cache.optFailedAt = std::max(now, cache.optFailedAt.value_or(now));
      return it == cache.pages.end() ? rateRes : Result<ExchangeRate>{it->second.rate};
    }

    if (it != cache.pages.end() && (it->second.rate.date > rateRes->date ||
                                    (it->second.rate.date == rateRes->date && it->second.fetchedAt >= now)))
    {
      return it->second.rate;
    }

    cache.pages.insert_or_assign(key, Page{.rate = *rateRes, .fetchedAt = now});
    return rateRes;
  }
} // namespace nest
