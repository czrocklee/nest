// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "ServerOptions.h"

#include "../CommandLine.h"
#include <nest/AccessVerifier.h>
#include <nest/Error.h>
#include <nest/detail/Text.h>

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <expected>
#include <filesystem>
#include <format>
#include <optional>
#include <ranges>
#include <span>
#include <string>
#include <string_view>
#include <utility>

namespace nest::server
{
  namespace
  {
    std::optional<std::uint16_t> parsePort(std::string_view const text)
    {
      return detail::parseNumber<std::uint16_t>(text).and_then(
        [](std::uint16_t const port) { return port == 0 ? std::nullopt : std::optional<std::uint16_t>{port}; });
    }

    bool isPublicHost(std::string_view const host)
    {
      constexpr std::size_t kMaxHostLength = 253;

      if (host.empty() || host.size() > kMaxHostLength)
      {
        return false;
      }

      // URL parsers treat a host ending in a number as IPv4, not as a DNS name.
      auto const dot = host.rfind('.');
      auto const last = dot == std::string_view::npos ? host : host.substr(dot + 1);

      if (last.find_first_not_of("0123456789") == std::string_view::npos ||
          (last.starts_with("0x") && last.find_first_not_of("0123456789abcdef", 2) == std::string_view::npos))
      {
        // Accepts only four decimal octets without leading zeros.
        auto address = in_addr{};
        return ::inet_pton(AF_INET, std::string{host}.c_str(), &address) == 1;
      }

      return std::ranges::all_of(
        std::views::split(host, '.'), [](auto const& label) { return isDnsLabel(std::string_view{label}); });
    }

    // Exactly what a browser sends in Origin: a lowercase host, no path, and
    // a port only when it is not the default one.
    bool isPublicOrigin(std::string_view const text)
    {
      constexpr auto kScheme = std::string_view{"https://"};
      constexpr std::uint16_t kDefaultHttpsPort = 443;

      if (!text.starts_with(kScheme))
      {
        return false;
      }

      auto const authority = text.substr(kScheme.size());
      auto const host = authority.substr(0, authority.find(':'));

      if (host.size() < authority.size())
      {
        auto const portText = authority.substr(host.size() + 1);

        if (auto const optPort = parsePort(portText);
            !optPort || *optPort == kDefaultHttpsPort || portText != std::to_string(*optPort))
        {
          return false;
        }
      }

      return isPublicHost(host);
    }

    // There is no unauthenticated mode: every API request needs Access.
    constexpr auto kRequiredFlags = std::to_array<std::string_view>(
      {"--db", "--web-root", "--access-team-domain", "--access-audience", "--members", "--public-origin"});
    constexpr auto kOptionalFlags = std::to_array<std::string_view>({"--port", "--health-port", "--time-zone"});
  } // namespace

  Result<ServerOptions> parseServerOptions(std::span<char const* const> const arguments)
  {
    auto const valuesRes = parseCommandLine(arguments, "", kRequiredFlags, kOptionalFlags);

    if (!valuesRes)
    {
      return std::unexpected{valuesRes.error()};
    }

    auto const& values = *valuesRes;
    auto options = ServerOptions{
      .accessTeamDomain = std::string{values.at("--access-team-domain")},
      .accessAudience = std::string{values.at("--access-audience")},
      .publicOrigin = std::string{values.at("--public-origin")},
    };

    for (auto const& [flag, path] : {
           std::pair{std::string_view{"--db"}, &ServerOptions::databasePath},
           std::pair{std::string_view{"--web-root"}, &ServerOptions::webRoot},
           std::pair{std::string_view{"--members"}, &ServerOptions::membersPath},
         })
    {
      (options.*path).assign(std::filesystem::path::string_type{values.at(flag)});
    }

    if (!isAccessTeamDomain(options.accessTeamDomain))
    {
      return makeError(
        Error::Code::InvalidInput,
        std::format("--access-team-domain must be TEAM.cloudflareaccess.com, got '{}'", options.accessTeamDomain));
    }

    if (!isPublicOrigin(options.publicOrigin))
    {
      return makeError(Error::Code::InvalidInput,
                       std::format("--public-origin must be https://HOST[:PORT], got '{}'", options.publicOrigin));
    }

    if (values.contains("--time-zone"))
    {
      options.timeZone = values.at("--time-zone");
    }

    for (auto const& [flag, port] : {
           std::pair{std::string_view{"--port"}, &ServerOptions::port},
           std::pair{std::string_view{"--health-port"}, &ServerOptions::healthPort},
         })
    {
      if (!values.contains(flag))
      {
        continue;
      }

      auto const optPort = parsePort(values.at(flag));

      if (!optPort)
      {
        return makeError(
          Error::Code::InvalidInput, std::format("{} must be a port number, got '{}'", flag, values.at(flag)));
      }

      options.*port = *optPort;
    }

    if (options.port == options.healthPort)
    {
      return makeError(Error::Code::InvalidInput, "--port and --health-port must differ");
    }

    return options;
  }

  std::string_view serverUsage() noexcept
  {
    return "usage: nest-server --db PATH --web-root DIR --access-team-domain TEAM.cloudflareaccess.com\n"
           "                   --access-audience AUD --members FILE --public-origin https://HOST[:PORT]\n"
           "                   [--port N] [--health-port N] [--time-zone NAME]\n";
  }
} // namespace nest::server
