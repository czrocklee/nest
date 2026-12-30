// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>
#include <nest/LedgerStore.h>

#include <SQLiteCpp/Database.h>

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace nest
{
  struct Category final
  {
    std::int64_t id = 0;
    std::optional<std::string> optRequestId{}; // none for the default ones
    std::string name{};
    std::string icon{};
    std::int64_t version = 0;
  };

  inline constexpr std::size_t kMaxCategoryNameLength = 32;
  inline constexpr std::size_t kMaxCategoryIconLength = 16;

  // Texts are normalized by the caller: not empty and within the limits.
  struct CategoryDraft final
  {
    std::string requestId{};
    std::string name{};
    std::string icon{};
  };

  struct CategoryUpdate final
  {
    std::int64_t version = 0;
    std::string name{};
    std::string icon{};
  };

  struct Catalog final
  {
    std::optional<std::string> optEpoch{};
    std::vector<Category> categories{};
    std::vector<std::int64_t> byUse{};
    std::vector<std::int64_t> lately{};
  };

  // A merchant under one of the categories it was recorded with.
  struct Merchant final
  {
    std::string name{};
    std::int64_t categoryId = 0;
  };

  // What the entry page offers to choose from, and its changes. Callers hold the
  // connection exclusively (Database::exclusive) for the lifetime of a
  // CatalogStore.
  class CatalogStore final
  {
  public:
    explicit CatalogStore(SQLite::Database& connection) noexcept;

    // Every category, in display order.
    Result<std::vector<Category>> categories() const;

    // The same with their IDs, the most used first: by the expenses recorded from
    // one instant until another, as they were recorded then. So nothing that
    // happens later, neither an entry, back-dated or not, nor a change of an old
    // one, moves a category for the same period. Those used alike keep the order of
    // categories(). Beside them, those with two entries or more recorded in the 24
    // hours before now.
    Result<Catalog> catalog(std::chrono::sys_seconds periodStart,
                            std::chrono::sys_seconds periodEnd,
                            std::chrono::sys_seconds now) const;

    // The merchants of the entries, latest first. Under one category, names that
    // differ only in the case of A to Z are one merchant, spelled as in its
    // latest entry.
    Result<LedgerList<Merchant>> merchants() const;

    // Both write the category and its audit record in one transaction, and
    // return every category as it is then. CategoryNameTaken for a name that
    // another category has.

    // Adds a category after the others. The same request again adds nothing;
    // RequestIdConflict when what it added is no longer as this one wants it.
    Result<std::vector<Category>> create(CategoryDraft const& draft, Writer const& writer);

    // VersionConflict unless the category still has that version.
    Result<std::vector<Category>> update(std::int64_t id, CategoryUpdate const& update, Writer const& writer);

  private:
    SQLite::Database& _connection;
  };
} // namespace nest
