// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/CatalogStore.h>

#include "AuditLog.h"
#include "SqliteError.h"
#include <nest/Calendar.h>
#include <nest/Database.h>

#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/Transaction.h>
#include <SQLiteCpp/VariadicBind.h>

#include <algorithm>
#include <utility>

namespace nest
{
  namespace
  {
    struct CategoryRecord final
    {
      std::string name{};
      std::string icon{};
      std::int64_t version = 0;
    };

    CategoryRecord recordOf(Category const& category)
    {
      return {.name = category.name, .icon = category.icon, .version = category.version};
    }

    Result<> checkName(std::vector<Category> const& categories, std::string const& name, std::int64_t const exceptId)
    {
      if (auto const it = std::ranges::find(categories, name, &Category::name);
          it != categories.end() && it->id != exceptId)
      {
        return makeError(Error::Code::CategoryNameTaken, "another category has this name");
      }

      return {};
    }

    std::vector<Category> readCategories(SQLite::Database& connection)
    {
      auto query = SQLite::Statement{
        connection, "SELECT id, request_id, name, icon, version FROM category ORDER BY sort_order, id"};
      auto categories = std::vector<Category>{};

      while (query.executeStep())
      {
        categories.push_back(Category{.id = query.getColumn(0).getInt64(),
                                      .optRequestId = detail::optionalText(query.getColumn(1)),
                                      .name = query.getColumn(2).getString(),
                                      .icon = query.getColumn(3).getString(),
                                      .version = query.getColumn(4).getInt64()});
      }

      return categories;
    }
  } // namespace

  CatalogStore::CatalogStore(SQLite::Database& connection) noexcept
    : _connection{connection}
  {
  }

  Result<std::vector<Category>> CatalogStore::categories() const
  {
    try
    {
      return readCategories(_connection);
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot list categories"));
    }
  }

  Result<Catalog> CatalogStore::catalog(std::chrono::sys_seconds const from,
                                        std::chrono::sys_seconds const until,
                                        std::chrono::sys_seconds const now) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};
      auto catalog = Catalog{.optEpoch = detail::readEpoch(_connection), .categories = readCategories(_connection)};
      // The audit record keeps an expense as it was recorded.
      auto query = SQLite::Statement{
        _connection,
        "WITH use AS (SELECT after_json ->> 'categoryId' AS category_id, count(*) AS times FROM audit_log "
        "WHERE command = 'expense.create' AND at >= ?1 AND at < ?2 AND after_json ->> 'amount' > 0 GROUP BY 1) "
        "SELECT category.id FROM category LEFT JOIN use ON use.category_id = category.id "
        "ORDER BY coalesce(use.times, 0) DESC, category.sort_order, category.id"};
      SQLite::bind(query, formatTimestamp(from), formatTimestamp(until));

      while (query.executeStep())
      {
        catalog.byUse.push_back(query.getColumn(0).getInt64());
      }

      auto recent = SQLite::Statement{_connection,
                                      "SELECT category_id FROM expense WHERE created_at > ? AND deleted_at IS NULL "
                                      "GROUP BY category_id HAVING count(*) >= 2 ORDER BY category_id"};
      recent.bind(1, formatTimestamp(now - std::chrono::days{1}));

      while (recent.executeStep())
      {
        catalog.lately.push_back(recent.getColumn(0).getInt64());
      }

      return catalog;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot order categories"));
    }
  }

  Result<LedgerList<Merchant>> CatalogStore::merchants() const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};
      auto merchants = LedgerList<Merchant>{.optEpoch = detail::readEpoch(_connection)};
      // Beside max(), merchant is that of the latest entry.
      auto query = SQLite::Statement{_connection,
                                     "SELECT merchant, category_id, max(id) AS latest FROM expense "
                                     "WHERE merchant IS NOT NULL AND deleted_at IS NULL "
                                     "GROUP BY category_id, merchant COLLATE NOCASE ORDER BY latest DESC"};

      while (query.executeStep())
      {
        merchants.rows.push_back(
          Merchant{.name = query.getColumn(0).getString(), .categoryId = query.getColumn(1).getInt64()});
      }

      return merchants;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot list merchants"));
    }
  }

  Result<std::vector<Category>> CatalogStore::create(CategoryDraft const& draft, Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.at};
      if (auto const res = LedgerStore{_connection}.read(writer.currentMonth(), writer.epoch); !res)
      {
        return std::unexpected(res.error());
      }

      auto categories = readCategories(_connection);
      auto const it = std::ranges::find(categories, draft.requestId, &Category::optRequestId);

      if (it != categories.end())
      {
        if (it->name != draft.name || it->icon != draft.icon)
        {
          return makeError(Error::Code::RequestIdConflict, "this requestId was already used");
        }

        return categories;
      }

      if (auto const res = checkName(categories, draft.name, 0); !res)
      {
        return std::unexpected(res.error());
      }

      auto insert = SQLite::Statement{_connection,
                                      "INSERT INTO category (request_id, name, icon, sort_order) "
                                      "SELECT ?, ?, ?, coalesce(max(sort_order), 0) + 1 FROM category"};
      SQLite::bind(insert, draft.requestId, draft.name, draft.icon);
      insert.exec();

      auto const& created = categories.emplace_back(Category{.id = _connection.getLastInsertRowid(),
                                                             .optRequestId = draft.requestId,
                                                             .name = draft.name,
                                                             .icon = draft.icon,
                                                             .version = 1});
      auto const audit = detail::AuditRecord<CategoryRecord>{
        .command = "category.create", .entityId = std::to_string(created.id), .optAfter = recordOf(created)};

      return transaction.commit(audit, std::move(categories));
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot add a category"));
    }
  }

  Result<std::vector<Category>> CatalogStore::update(std::int64_t const id,
                                                     CategoryUpdate const& update,
                                                     Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.at};
      if (auto const res = LedgerStore{_connection}.read(writer.currentMonth(), writer.epoch); !res)
      {
        return std::unexpected(res.error());
      }

      auto categories = readCategories(_connection);
      auto const it = std::ranges::find(categories, id, &Category::id);

      if (it == categories.end())
      {
        return makeError(Error::Code::NotFound, "there is no such category");
      }

      if (it->version != update.version)
      {
        return makeError(Error::Code::VersionConflict, "the category has changed since it was read");
      }

      if (auto const res = checkName(categories, update.name, id); !res)
      {
        return std::unexpected(res.error());
      }

      auto const before = recordOf(*it);
      it->name = update.name;
      it->icon = update.icon;
      ++it->version;
      auto change = SQLite::Statement{_connection, "UPDATE category SET name = ?, icon = ?, version = ? WHERE id = ?"};
      SQLite::bind(change, it->name, it->icon, it->version, id);
      change.exec();

      auto const audit = detail::AuditRecord<CategoryRecord>{
        .command = "category.update", .entityId = std::to_string(id), .optBefore = before, .optAfter = recordOf(*it)};

      return transaction.commit(audit, std::move(categories));
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected(detail::sqliteError(exception, "cannot change a category"));
    }
  }
} // namespace nest
