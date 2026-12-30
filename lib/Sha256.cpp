// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "Sha256.h"

#include <nest/Error.h>

#include <openssl/evp.h>

#include <array>
#include <cstdint>
#include <format>
#include <string>
#include <string_view>

namespace nest::detail
{
  Result<std::string> sha256Hex(std::string_view const text)
  {
    auto digest = std::array<std::uint8_t, 32>{};

    if (::EVP_Digest(text.data(), text.size(), digest.data(), nullptr, ::EVP_sha256(), nullptr) != 1)
    {
      return makeError(Error::Code::Internal, "SHA-256 is unavailable");
    }

    auto hex = std::string{};

    for (auto const byte : digest)
    {
      hex += std::format("{:02x}", byte);
    }

    return hex;
  }
} // namespace nest::detail
