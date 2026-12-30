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
    constexpr std::string_view kPattern = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx";
    constexpr std::uint8_t kLowNibble = 0x0F;
    constexpr std::size_t kVersionByte = 6;
    constexpr std::uint8_t kVersion4 = 0x40;
    constexpr std::size_t kVariantByte = 8;
    constexpr std::uint8_t kVariantPayload = 0x3F;
    constexpr std::uint8_t kRfcVariant = 0x80;
  } // namespace

  std::string generateUuid()
  {
    // std::random_device reads the kernel CSPRNG on Linux (libstdc++ "default"
    // token selects getentropy/urandom), which is sufficient for identifiers.
    auto device = std::random_device{};
    auto bytes = std::array<std::uint8_t, 16>{};

    for (auto& byte : bytes)
    {
      byte = static_cast<std::uint8_t>(device());
    }

    bytes[kVersionByte] = static_cast<std::uint8_t>((bytes[kVersionByte] & kLowNibble) | kVersion4);
    bytes[kVariantByte] = static_cast<std::uint8_t>((bytes[kVariantByte] & kVariantPayload) | kRfcVariant);

    auto text = std::string{};
    text.reserve(kPattern.size());

    for (auto const byte : bytes)
    {
      if (kPattern[text.size()] == '-')
      {
        text.push_back('-');
      }

      text.push_back(kHexDigits[byte >> 4U]);
      text.push_back(kHexDigits[byte & kLowNibble]);
    }

    return text;
  }

  bool isCanonicalUuid(std::string_view const text) noexcept
  {
    if (text.size() != kPattern.size())
    {
      return false;
    }

    for (std::size_t i = 0; i < text.size(); ++i)
    {
      if (kPattern[i] == '-' ? text[i] != '-' : !kHexDigits.contains(text[i]))
      {
        return false;
      }
    }

    return true;
  }
} // namespace nest
