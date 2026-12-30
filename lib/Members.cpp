// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Members.h>

#include <nest/AccessVerifier.h>
#include <nest/Error.h>
#include <nest/detail/Text.h>

#include <nlohmann/json.hpp>
#include <nlohmann/json_fwd.hpp>

#include <algorithm>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <expected>
#include <filesystem>
#include <format>
#include <fstream>
#include <ios>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace nest
{
  namespace
  {
    constexpr std::size_t kMaxNameLength = 32;
  } // namespace

  Members::Members(std::vector<Member> members) noexcept
    : _members{std::move(members)}
  {
  }

  Result<Members> Members::parse(std::string_view const json)
  {
    // nlohmann_json treats a raw NUL after a complete value as end of input.
    if (json.contains('\0'))
    {
      return makeError(Error::Code::InvalidInput, "members file is not valid JSON: unexpected NUL byte");
    }

    auto members = std::vector<Member>{};

    // The callback sees every top-level key before equal keys collapse into one entry.
    try
    {
      auto seen = std::vector<std::string>{};
      auto optDuplicate = std::optional<std::string>{};
      auto const document = nlohmann::json::parse(
        json,
        [&seen, &optDuplicate](
          std::int32_t const depth, nlohmann::json::parse_event_t const event, nlohmann::json& parsed)
        {
          if (depth == 1 && event == nlohmann::json::parse_event_t::key)
          {
            auto email = detail::lowercaseAscii(parsed.get<std::string>());

            if (std::ranges::contains(seen, email))
            {
              optDuplicate = email;
            }

            seen.push_back(std::move(email));
          }

          return true;
        });

      if (optDuplicate)
      {
        return makeError(Error::Code::InvalidInput, std::format("member {} is listed more than once", *optDuplicate));
      }

      if (!document.is_object())
      {
        return makeError(Error::Code::InvalidInput, "members must be a JSON object of email to name");
      }

      for (auto const& [listedEmail, name] : document.items())
      {
        auto email = detail::lowercaseAscii(listedEmail);

        if (auto const at = email.find('@'); at == std::string::npos || at == 0 || at + 1 == email.size())
        {
          return makeError(Error::Code::InvalidInput, std::format("member '{}' is not an email address", email));
        }

        if (!name.is_string() || name.get_ref<std::string const&>().empty() ||
            name.get_ref<std::string const&>().size() > kMaxNameLength)
        {
          return makeError(
            Error::Code::InvalidInput, std::format("member {} needs a name of 1 to {} bytes", email, kMaxNameLength));
        }

        members.push_back(Member{.email = std::move(email), .name = name.get<std::string>()});
      }
    }
    catch (nlohmann::json::exception const& exception)
    {
      return makeError(Error::Code::InvalidInput, std::format("members file is not valid JSON: {}", exception.what()));
    }

    if (members.empty())
    {
      return makeError(Error::Code::InvalidInput, "members list is empty");
    }

    return Members{std::move(members)};
  }

  Result<Members> Members::load(std::filesystem::path const& path)
  {
    auto stream = std::ifstream{};
    stream.open(path, std::ios::binary);

    if (!stream)
    {
      return makeError(Error::Code::InvalidInput, std::format("cannot read members file {}", path.native()));
    }

    auto buffer = std::ostringstream{};
    buffer << stream.rdbuf();
    return parse(buffer.str());
  }

  std::optional<Member> Members::find(std::string_view const email) const
  {
    if (auto const it = std::ranges::find(_members, detail::lowercaseAscii(email), &Member::email);
        it != _members.end())
    {
      return *it;
    }

    return std::nullopt;
  }

  Result<Member> admitMember(AccessVerifier& verifier,
                             Members const& members,
                             std::string_view const assertion,
                             std::chrono::sys_seconds const now)
  {
    auto const emailRes = verifier.verify(assertion, now);

    if (!emailRes)
    {
      return std::unexpected{emailRes.error()};
    }

    if (auto optMember = members.find(*emailRes))
    {
      return std::move(*optMember);
    }

    return makeError(Error::Code::Forbidden, std::format("{} is not a member of this ledger", *emailRes));
  }
} // namespace nest
