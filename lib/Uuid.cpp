// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Uuid.h>

#include <array>
#include <cstddef>
#include <cstdint>
#include <random>
#include <string>
#include <string_view>

namespace nest
{
  namespace
  {
    constexpr std::string_view kHexDigits = "0123456789abcdef";
    constexpr std::size_t kCanonicalLength = 36;
  } // namespace

  std::string generateUuid()
  {
    // std::random_device reads the kernel CSPRNG on Linux (libstdc++ "default"
    // token selects getentropy/urandom), which is sufficient for identifiers.
    auto device = std::random_device{};
    auto bytes = std::array<std::uint8_t, 16>{};

    for (auto& byte : bytes)
    {
      byte = static_cast<std::uint8_t>(device() & 0xFFU);
    }

    bytes[6] = static_cast<std::uint8_t>((bytes[6] & 0x0FU) | 0x40U);
    bytes[8] = static_cast<std::uint8_t>((bytes[8] & 0x3FU) | 0x80U);

    auto text = std::string{};
    text.reserve(kCanonicalLength);

    for (std::size_t i = 0; i < bytes.size(); ++i)
    {
      if (i == 4 || i == 6 || i == 8 || i == 10)
      {
        text.push_back('-');
      }

      text.push_back(kHexDigits[bytes[i] >> 4U]);
      text.push_back(kHexDigits[bytes[i] & 0x0FU]);
    }

    return text;
  }

  bool isCanonicalUuid(std::string_view const text) noexcept
  {
    if (text.size() != kCanonicalLength)
    {
      return false;
    }

    for (std::size_t i = 0; i < text.size(); ++i)
    {
      auto const isDash = i == 8 || i == 13 || i == 18 || i == 23;

      if (isDash ? text[i] != '-' : !kHexDigits.contains(text[i]))
      {
        return false;
      }
    }

    return true;
  }
} // namespace nest
