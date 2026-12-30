// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "ServerOptions.h"

#include <nest/AccessVerifier.h>
#include <nest/Error.h>

#include <algorithm>
#include <charconv>
#include <cstddef>
#include <cstdint>
#include <expected>
#include <format>
#include <ranges>
#include <span>
#include <string>
#include <string_view>
#include <system_error>
#include <vector>

namespace nest::server
{
  namespace
  {
    Result<std::uint16_t> parsePort(std::string_view const name, std::string_view const text)
    {
      std::uint16_t value = 0;
      auto const [end, ec] = std::from_chars(text.data(), text.data() + text.size(), value);

      if (ec != std::errc{} || end != text.data() + text.size() || value == 0)
      {
        return makeError(Error::Code::InvalidInput, std::format("{} must be a port number, got '{}'", name, text));
      }

      return value;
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

        if (auto const portRes = parsePort("port", portText);
            !portRes || *portRes == kDefaultHttpsPort || portText != std::to_string(*portRes))
        {
          return false;
        }
      }

      return std::ranges::all_of(
               host | std::views::split('.'),
               [](auto const& label)
               {
                 return !std::ranges::empty(label) &&
                        std::ranges::all_of(
                          label,
                          [](char const ch)
                          { return (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-'; });
               }) &&
             !host.empty();
    }

    Result<void> setOption(ServerOptions& options, std::string_view const flag, std::string_view const value)
    {
      if (flag == "--db")
      {
        options.databasePath = value;
      }
      else if (flag == "--web-root")
      {
        options.webRoot = value;
      }
      else if (flag == "--port" || flag == "--health-port")
      {
        auto const res = parsePort(flag, value);

        if (!res)
        {
          return std::unexpected{res.error()};
        }

        (flag == "--port" ? options.port : options.healthPort) = *res;
      }
      else if (flag == "--time-zone")
      {
        options.timeZone = value;
      }
      else if (flag == "--access-team-domain")
      {
        if (!isAccessTeamDomain(value))
        {
          return makeError(Error::Code::InvalidInput,
                           std::format("--access-team-domain must be TEAM.cloudflareaccess.com, got '{}'", value));
        }

        options.accessTeamDomain = value;
      }
      else if (flag == "--access-audience")
      {
        options.accessAudience = value;
      }
      else if (flag == "--members")
      {
        options.membersPath = value;
      }
      else if (flag == "--public-origin")
      {
        if (!isPublicOrigin(value))
        {
          return makeError(
            Error::Code::InvalidInput, std::format("--public-origin must be https://HOST[:PORT], got '{}'", value));
        }

        options.publicOrigin = value;
      }
      else
      {
        return makeError(Error::Code::InvalidInput, std::format("unknown option {}", flag));
      }

      return {};
    }
  } // namespace

  Result<ServerOptions> parseServerOptions(std::span<char const* const> const arguments)
  {
    auto options = ServerOptions{};
    auto seen = std::vector<std::string_view>{};

    for (std::size_t i = 1; i < arguments.size(); ++i)
    {
      auto const flag = std::string_view{arguments[i]};

      if (i + 1 >= arguments.size())
      {
        return makeError(Error::Code::InvalidInput, std::format("{} requires a value", flag));
      }

      if (std::ranges::contains(seen, flag))
      {
        return makeError(Error::Code::InvalidInput, std::format("option {} given more than once", flag));
      }

      seen.push_back(flag);
      auto const value = std::string_view{arguments[++i]};

      if (value.empty() || value.starts_with("--"))
      {
        return makeError(Error::Code::InvalidInput, std::format("{} requires a value", flag));
      }

      if (auto const res = setOption(options, flag, value); !res)
      {
        return std::unexpected{res.error()};
      }
    }

    // There is no unauthenticated mode: every API request needs Access.
    if (options.databasePath.empty() || options.webRoot.empty() || options.accessTeamDomain.empty() ||
        options.accessAudience.empty() || options.membersPath.empty() || options.publicOrigin.empty())
    {
      return makeError(Error::Code::InvalidInput,
                       "--db, --web-root, --access-team-domain, --access-audience, --members and --public-origin are "
                       "required");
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
           "                   --access-audience AUD --members FILE --public-origin https://HOST\n"
           "                   [--port N] [--health-port N] [--time-zone NAME]\n";
  }
} // namespace nest::server
