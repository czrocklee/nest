// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/JwksClient.h>

#include "HttpsGet.h"
#include <nest/Error.h>

#include <jwt-cpp/jwt.h>
#include <jwt-cpp/traits/nlohmann-json/traits.h>

#include <chrono>
#include <exception>
#include <format>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

namespace nest
{
  Result<std::vector<AccessKey>> parseAccessKeys(std::string_view const jwksJson)
  {
    auto keys = std::vector<AccessKey>{};

    // jwt-cpp reports malformed key sets by throwing; contain it here.
    try
    {
      for (auto const& key : jwt::parse_jwks<jwt::traits::nlohmann_json>(std::string{jwksJson}))
      {
        if (key.get_key_type() != "RSA" || !key.has_key_id() || !key.has_jwk_claim("n") || !key.has_jwk_claim("e") ||
            (key.has_algorithm() && key.get_algorithm() != "RS256"))
        {
          continue;
        }

        auto ec = std::error_code{};
        auto pem = jwt::helper::create_public_key_from_rsa_components(
          key.get_jwk_claim("n").as_string(), key.get_jwk_claim("e").as_string(), ec);

        if (ec)
        {
          return makeError(Error::Code::Unavailable,
                           std::format("Access key {} is not a valid RSA key: {}", key.get_key_id(), ec.message()));
        }

        keys.push_back(AccessKey{.keyId = key.get_key_id(), .publicKeyPem = std::move(pem)});
      }
    }
    catch (std::exception const& exception)
    {
      return makeError(Error::Code::Unavailable, std::format("cannot parse Access key set: {}", exception.what()));
    }

    if (keys.empty())
    {
      return makeError(Error::Code::Unavailable, "Access key set contains no usable RS256 key");
    }

    return keys;
  }

  Result<std::vector<AccessKey>> fetchAccessKeys(std::string_view const teamDomain, std::chrono::seconds const timeout)
  {
    return detail::httpsGet(std::string{teamDomain}, "/cdn-cgi/access/certs", timeout).and_then(parseAccessKeys);
  }
} // namespace nest
