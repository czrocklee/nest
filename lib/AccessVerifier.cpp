// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/AccessVerifier.h>

#include <nest/Error.h>
#include <nest/JwksClient.h>

#include <jwt-cpp/jwt.h>
#include <jwt-cpp/traits/nlohmann-json/traits.h>

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <exception>
#include <expected>
#include <format>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

namespace nest
{
  namespace
  {
    using Traits = jwt::traits::nlohmann_json;

    constexpr std::string_view kTeamDomainSuffix = ".cloudflareaccess.com";
    constexpr auto kKeyTtl = std::chrono::hours{1};
    constexpr auto kKeyMaxAge = std::chrono::hours{24};
    constexpr auto kMinRefreshInterval = std::chrono::minutes{1};
    constexpr auto kClockSkewThreshold = std::chrono::seconds{60};

    // Verification uses the caller's instant, not the system clock.
    struct FixedClock final
    {
      jwt::date instant{};

      jwt::date now() const { return instant; }
    };

    std::unexpected<Error> unauthenticated(std::string message)
    {
      return makeError(Error::Code::Unauthenticated, std::move(message));
    }

    struct DecodedAssertion final
    {
      jwt::decoded_jwt<Traits> token;
      std::string keyId{};
    };

    // jwt-cpp reports malformed tokens and claims of the wrong type by
    // throwing; every such failure is an unauthenticated request.
    Result<DecodedAssertion> decodeAssertion(std::string_view const token)
    {
      try
      {
        auto decoded = jwt::decode<Traits>(std::string{token});

        if (!decoded.has_algorithm() || decoded.get_algorithm() != "RS256")
        {
          return unauthenticated("Access assertion is not signed with RS256");
        }

        if (!decoded.has_key_id())
        {
          return unauthenticated("Access assertion names no signing key");
        }

        auto keyId = decoded.get_key_id();
        return DecodedAssertion{.token = std::move(decoded), .keyId = std::move(keyId)};
      }
      catch (std::exception const& exception)
      {
        return unauthenticated(std::format("malformed Access assertion: {}", exception.what()));
      }
    }

    Result<std::string> checkAssertion(jwt::decoded_jwt<Traits> const& decoded,
                                       std::string const& publicKeyPem,
                                       std::string const& issuer,
                                       std::string const& audience,
                                       std::chrono::sys_seconds const now)
    {
      try
      {
        // expires_at_leeway replaces the default check, which accepts a token
        // without `exp`, with one that requires it.
        auto const leeway = static_cast<std::size_t>(kClockSkewThreshold.count());
        auto const verifier = jwt::verify<FixedClock, Traits>(FixedClock{.instant = now})
                                .allow_algorithm(jwt::algorithm::rs256{publicKeyPem})
                                .with_issuer(issuer)
                                .with_audience(audience)
                                .leeway(leeway)
                                .expires_at_leeway(leeway);
        auto ec = std::error_code{};
        verifier.verify(decoded, ec);

        if (ec)
        {
          return unauthenticated(std::format("Access assertion rejected: {}", ec.message()));
        }

        if (!decoded.has_payload_claim("email"))
        {
          return unauthenticated("Access assertion has no email");
        }

        auto email = decoded.get_payload_claim("email").as_string();

        if (email.empty())
        {
          return unauthenticated("Access assertion has an empty email");
        }

        return email;
      }
      catch (std::exception const& exception)
      {
        return unauthenticated(std::format("malformed Access assertion: {}", exception.what()));
      }
    }

    std::unexpected<Error> keysUnavailable(std::string const& what, std::optional<std::string> const& optCause)
    {
      return makeError(Error::Code::Unavailable, optCause ? std::format("{}: {}", what, *optCause) : what);
    }
  } // namespace

  AccessVerifier::AccessVerifier(std::string teamDomain, std::string audience, AccessKeyFetcher fetchKeys)
    : _issuer{"https://" + std::move(teamDomain)}, _audience{std::move(audience)}, _fetchKeys{std::move(fetchKeys)}
  {
  }

  Result<std::string> AccessVerifier::verify(std::string_view const token, std::chrono::sys_seconds const now)
  {
    if (token.empty())
    {
      return unauthenticated("missing Access assertion");
    }

    auto const decodedRes = decodeAssertion(token);

    if (!decodedRes)
    {
      return std::unexpected{decodedRes.error()};
    }

    auto view = lookup(decodedRes->keyId);

    if (!view.optPem || !view.optFetchedAt || now - *view.optFetchedAt >= kKeyTtl)
    {
      refresh(now);
      view = lookup(decodedRes->keyId);
    }

    if (!view.optFetchedAt || now - *view.optFetchedAt > kKeyMaxAge)
    {
      return keysUnavailable("no trusted Access key set", view.optRefreshError);
    }

    if (!view.optPem)
    {
      // While refreshes fail, an unknown key may be a rotation this server
      // has not seen yet; signing in again would not help.
      if (view.optRefreshError)
      {
        return keysUnavailable(
          std::format("Access signing key '{}' is not cached and the key set cannot be refreshed", decodedRes->keyId),
          view.optRefreshError);
      }

      return unauthenticated(std::format("unknown Access signing key '{}'", decodedRes->keyId));
    }

    return checkAssertion(decodedRes->token, *view.optPem, _issuer, _audience, now);
  }

  AccessVerifier::KeyView AccessVerifier::lookup(std::string const& keyId) const
  {
    auto const lock = std::scoped_lock{_mutex};
    auto view = KeyView{.optFetchedAt = _optFetchedAt, .optRefreshError = _optRefreshError};

    if (auto const it = std::ranges::find(_keys, keyId, &AccessKey::keyId); it != _keys.end())
    {
      view.optPem = it->publicKeyPem;
    }

    return view;
  }

  void AccessVerifier::refresh(std::chrono::sys_seconds const now)
  {
    // Held across the fetch: a request that waited here finds the attempt it
    // waited for recorded below and uses that result.
    auto const refreshLock = std::scoped_lock{_refreshMutex};

    {
      auto const lock = std::scoped_lock{_mutex};

      if (_optLastAttempt && now - *_optLastAttempt < kMinRefreshInterval)
      {
        return;
      }

      _optLastAttempt = now;
    }

    auto keysRes = fetchContained();
    auto const lock = std::scoped_lock{_mutex};

    if (keysRes)
    {
      _keys = std::move(*keysRes);
      _optFetchedAt = now;
      _optRefreshError.reset();
    }
    else
    {
      _optRefreshError = std::move(keysRes.error().message);
    }
  }

  // Anything the fetcher throws is a failed fetch, never a verdict on a token.
  Result<std::vector<AccessKey>> AccessVerifier::fetchContained() const
  {
    try
    {
      return _fetchKeys();
    }
    catch (std::exception const& exception)
    {
      return makeError(Error::Code::Unavailable, std::format("Access key fetch failed: {}", exception.what()));
    }
  }

  bool isDnsLabel(std::string_view const text) noexcept
  {
    constexpr std::size_t kMaxLength = 63;
    auto const isLabelChar = [](char const ch)
    { return (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-'; };

    return !text.empty() && text.size() <= kMaxLength && text.front() != '-' && text.back() != '-' &&
           std::ranges::all_of(text, isLabelChar);
  }

  bool isAccessTeamDomain(std::string_view const text) noexcept
  {
    if (!text.ends_with(kTeamDomainSuffix))
    {
      return false;
    }

    return isDnsLabel(text.substr(0, text.size() - kTeamDomainSuffix.size()));
  }
} // namespace nest
