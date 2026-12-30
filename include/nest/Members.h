// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>

#include <chrono>
#include <cstddef>
#include <filesystem>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace nest
{
  class AccessVerifier;

  struct Member final
  {
    std::string email{};
    std::string name{};
  };

  // The household whitelist: email -> display name. Emails compare
  // case-insensitively (ASCII) and are stored lowercased.
  class Members final
  {
  public:
    static constexpr std::size_t kMaxNameLength = 32;

    // A JSON object mapping each email to a non-empty display name.
    static Result<Members> parse(std::string_view json);
    static Result<Members> load(std::filesystem::path const& path);

    std::optional<Member> find(std::string_view email) const;

  private:
    explicit Members(std::vector<Member> members) noexcept;

    std::vector<Member> _members;
  };

  // Verifies the Access assertion, then requires a whitelisted email:
  // Unauthenticated/Unavailable come from the verifier, Forbidden from here.
  Result<Member> admitMember(AccessVerifier& verifier,
                             Members const& members,
                             std::string_view assertion,
                             std::chrono::sys_seconds now);
} // namespace nest
