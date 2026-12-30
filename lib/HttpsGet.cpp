// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "HttpsGet.h"

#include <nest/Error.h>

#include <httplib.h>

#include <chrono>
#include <format>
#include <string>
#include <utility>

namespace nest::detail
{
  Result<std::string> httpsGet(std::string const& host, std::string const& path, std::chrono::seconds const timeout)
  {
    auto client = httplib::SSLClient{host};
    client.enable_server_certificate_verification(true);
    client.set_connection_timeout(timeout);
    client.set_read_timeout(timeout);
    client.set_max_timeout(timeout); // the one before is for each piece of the answer

    auto response = client.Get(path);

    if (!response)
    {
      return makeError(
        Error::Code::Unavailable, std::format("GET https://{} failed: {}", host, httplib::to_string(response.error())));
    }

    if (response->status != httplib::StatusCode::OK_200)
    {
      return makeError(Error::Code::Unavailable, std::format("GET https://{}: HTTP {}", host, response->status));
    }

    return std::move(response->body);
  }
} // namespace nest::detail
