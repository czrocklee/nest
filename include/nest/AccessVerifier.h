// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>
#include <nest/JwksClient.h>

#include <chrono>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace nest
{
  using AccessKeyFetcher = std::function<Result<std::vector<AccessKey>>()>;

  // Verifies Cloudflare Access assertions (RS256 only) for one application.
  //
  // Keys are cached for an hour and refetched when stale or when a token names
  // an unknown key. Fetch attempts are at least a minute apart, which also
  // merges concurrent refreshes into one, and a failed refresh keeps the
  // cached keys until they are a day old. With no usable keys every token is
  // refused as Unavailable; verification never degrades.
  class AccessVerifier final
  {
  public:
    static constexpr auto kKeyTtl = std::chrono::hours{1};
    static constexpr auto kKeyMaxAge = std::chrono::hours{24};
    static constexpr auto kMinRefreshInterval = std::chrono::minutes{1};
    static constexpr auto kClockSkewThreshold = std::chrono::seconds{60};

    AccessVerifier(std::string teamDomain, std::string audience, AccessKeyFetcher fetchKeys);

    // Returns the token's email claim as signed. Unauthenticated when the
    // token is missing, malformed or fails any check; Unavailable when no
    // trusted key set is available, or when the token names a key that is not
    // cached while the key set cannot be refreshed.
    Result<std::string> verify(std::string_view token, std::chrono::sys_seconds now);

  private:
    struct KeyView final
    {
      std::optional<std::string> optPem{};
      std::optional<std::chrono::sys_seconds> optFetchedAt{};
      std::optional<std::string> optRefreshError{};
    };

    KeyView lookup(std::string const& keyId) const;
    void refresh(std::chrono::sys_seconds now);
    Result<std::vector<AccessKey>> fetchContained() const;

    std::string _issuer;
    std::string _audience;
    AccessKeyFetcher _fetchKeys;

    std::mutex _refreshMutex;
    mutable std::mutex _mutex;
    std::vector<AccessKey> _keys{};
    std::optional<std::chrono::sys_seconds> _optFetchedAt{};
    std::optional<std::chrono::sys_seconds> _optLastAttempt{};
    std::optional<std::string> _optRefreshError{}; // set while the latest attempt has failed
  };

  // A Cloudflare Access team domain: one lowercase DNS label followed by
  // ".cloudflareaccess.com".
  bool isAccessTeamDomain(std::string_view text) noexcept;
} // namespace nest
