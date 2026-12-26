// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <cstdint>
#include <filesystem>
#include <span>
#include <string>

namespace nest::server
{
  // The server always binds 127.0.0.1; public traffic arrives only through the
  // local cloudflared tunnel, so there is deliberately no bind-address option.
  struct ServerOptions final
  {
    std::filesystem::path databasePath{};
    std::filesystem::path webRoot{};
    std::uint16_t port = 8470;
    std::uint16_t healthPort = 9470;
    std::string timeZone = "Asia/Tokyo";
    std::string accessTeamDomain{};
    std::string accessAudience{};
    std::filesystem::path membersPath{};
    std::string publicOrigin{};
  };

  Result<ServerOptions> parseServerOptions(std::span<char const* const> arguments);

  std::string_view serverUsage() noexcept;
} // namespace nest::server
