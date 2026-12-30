// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Calendar.h>
#include <nest/Error.h>

#include <cstdint>
#include <filesystem>
#include <span>
#include <string>
#include <string_view>

namespace nest::server
{
  // The server always binds 127.0.0.1; public traffic arrives only through the
  // local cloudflared tunnel, so there is deliberately no bind-address option.
  struct ServerOptions final
  {
    static constexpr std::uint16_t kDefaultPort = 8470;
    static constexpr std::uint16_t kDefaultHealthPort = 9470;

    std::filesystem::path databasePath{};
    std::filesystem::path webRoot{};
    std::uint16_t port = kDefaultPort;
    std::uint16_t healthPort = kDefaultHealthPort;
    std::string timeZone{kDefaultTimeZone};
    std::string accessTeamDomain{};
    std::string accessAudience{};
    std::filesystem::path membersPath{};
    std::string publicOrigin{};
  };

  Result<ServerOptions> parseServerOptions(std::span<char const* const> arguments);

  std::string_view serverUsage() noexcept;
} // namespace nest::server
