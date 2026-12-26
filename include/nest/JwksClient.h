// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <chrono>
#include <string>
#include <string_view>
#include <vector>

namespace nest
{
  struct AccessKey final
  {
    std::string keyId{};
    std::string publicKeyPem{};
  };

  // Parses a JWK set, keeping RSA keys that have a key ID and are not marked
  // for another algorithm. A set with no usable key is an error.
  Result<std::vector<AccessKey>> parseAccessKeys(std::string_view jwksJson);

  // Fetches and parses https://<teamDomain>/cdn-cgi/access/certs.
  Result<std::vector<AccessKey>> fetchAccessKeys(std::string_view teamDomain, std::chrono::seconds timeout);
} // namespace nest
