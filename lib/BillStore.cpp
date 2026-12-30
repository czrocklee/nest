// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/BillStore.h>

#include "AuditLog.h"
#include "SqliteError.h"
#include <nest/Calendar.h>
#include <nest/Database.h>
#include <nest/Error.h>
#include <nest/LedgerStore.h>
#include <nest/detail/Json.h>

#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/Transaction.h>
#include <SQLiteCpp/VariadicBind.h>
#include <glaze/core/common.hpp>
#include <glaze/forward.hpp>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <expected>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace nest
{
  struct BillRecord final
  {
    std::int64_t categoryId = 0;
    std::string merchant{};
    std::optional<std::int64_t> optAmount{};
    std::optional<std::string> optSkippedMonth{};

    bool operator==(BillRecord const&) const = default;
  };

  constexpr auto kBillRecordFields = glz::object(&BillRecord::categoryId,
                                                 &BillRecord::merchant,
                                                 "amount",
                                                 &BillRecord::optAmount,
                                                 "skippedMonth",
                                                 &BillRecord::optSkippedMonth);
} // namespace nest

template<>
struct glz::meta<nest::BillRecord> final : nest::detail::JsonMeta<nest::kBillRecordFields>
{};

namespace nest
{
  namespace
  {
    // ?1 is the month to look for entries in.
    constexpr auto kSelect =
      "SELECT id, category_id, merchant, amount, skipped_month, EXISTS (SELECT 1 FROM expense "
      "WHERE expense.category_id = bill.category_id AND expense.merchant = bill.merchant COLLATE NOCASE "
      "AND expense.deleted_at IS NULL AND expense.amount > 0 AND spent_on BETWEEN ?1 || '-01' AND ?1 || '-31') "
      "FROM bill ";

    Result<Bill> readBill(SQLite::Statement const& query)
    {
      constexpr std::int32_t kRecordedColumn = 5;
      auto const optSkipped = detail::optionalText(query.getColumn(4));
      auto const optSkippedMonth = optSkipped.and_then(parseMonth);

      if (optSkipped && !optSkippedMonth)
      {
        return makeError(Error::Code::Storage, "bill.skipped_month is not a valid month");
      }

      return Bill{
        .id = query.getColumn(0).getInt64(),
        .content =
          {
            .categoryId = query.getColumn(1).getInt64(),
            .merchant = query.getColumn(2).getString(),
            .optAmount = detail::optionalInteger(query.getColumn(3)),
            .optSkippedMonth = optSkippedMonth,
          },
        .isRecorded = query.getColumn(kRecordedColumn).getInt() != 0,
      };
    }

    Result<std::optional<Bill>> readOptionalBill(SQLite::Statement& query)
    {
      if (!query.executeStep())
      {
        return std::nullopt;
      }

      return readBill(query);
    }

    Result<std::vector<Bill>> readBills(SQLite::Database const& connection, std::chrono::year_month const month)
    {
      auto query = SQLite::Statement{connection, std::string{kSelect} + "ORDER BY id"};
      query.bind(1, formatMonth(month));
      auto bills = std::vector<Bill>{};

      while (query.executeStep())
      {
        auto billRes = readBill(query);

        if (!billRes)
        {
          return std::unexpected{billRes.error()};
        }

        bills.push_back(std::move(*billRes));
      }

      return bills;
    }

    Result<std::optional<Bill>> findBill(SQLite::Database const& connection,
                                         BillContent const& content,
                                         std::chrono::year_month const month)
    {
      auto query =
        SQLite::Statement{connection, std::string{kSelect} + "WHERE category_id = ?2 AND merchant = ?3 COLLATE NOCASE"};
      SQLite::bind(query, formatMonth(month), content.categoryId, content.merchant);
      return readOptionalBill(query);
    }

    BillRecord recordOf(BillContent const& content)
    {
      return {
        .categoryId = content.categoryId,
        .merchant = content.merchant,
        .optAmount = content.optAmount,
        .optSkippedMonth = content.optSkippedMonth.transform(formatMonth),
      };
    }

    // The bill after a put; the ID is that of the one it replaces, if any.
    std::int64_t store(SQLite::Database const& connection,
                       std::optional<Bill> const& optBefore,
                       BillRecord const& after)
    {
      auto statement = SQLite::Statement{
        connection,
        optBefore ? "UPDATE bill SET category_id = ?, merchant = ?, amount = ?, skipped_month = ? WHERE id = ?"
                  : "INSERT INTO bill (category_id, merchant, amount, skipped_month) VALUES (?, ?, ?, ?)"};
      SQLite::bind(statement, after.categoryId, after.merchant);

      detail::bindOptional(statement, 3, after.optAmount);
      detail::bindOptional(statement, 4, after.optSkippedMonth);

      if (optBefore)
      {
        constexpr std::int32_t kIdIndex = 5;
        statement.bind(kIdIndex, optBefore->id);
      }

      statement.exec();
      return optBefore ? optBefore->id : connection.getLastInsertRowid();
    }
  } // namespace

  BillStore::BillStore(SQLite::Database& connection) noexcept
    : _connection{connection}
  {
  }

  Result<std::optional<Bill>> BillStore::find(std::int64_t const id, std::chrono::year_month const month) const
  {
    try
    {
      auto query = SQLite::Statement{_connection, std::string{kSelect} + "WHERE id = ?2"};
      SQLite::bind(query, formatMonth(month), id);
      return readOptionalBill(query);
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot read a bill")};
    }
  }

  Result<LedgerList<Bill>> BillStore::list(std::chrono::year_month const month) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};
      auto bills = LedgerList<Bill>{.optEpoch = detail::readEpoch(_connection)};
      auto rowsRes = readBills(_connection, month);

      if (!rowsRes)
      {
        return std::unexpected{rowsRes.error()};
      }

      bills.rows = std::move(*rowsRes);
      return bills;
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot list the bills")};
    }
  }

  Result<std::vector<Bill>> BillStore::put(BillContent const& content, Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.writtenAt};
      auto const readyRes = LedgerStore{_connection}
                              .read(writer.currentMonth(), writer.epoch)
                              .and_then(requireStarted)
                              .and_then([&](auto) { return detail::requireCategory(_connection, content.categoryId); });

      if (!readyRes)
      {
        return std::unexpected{readyRes.error()};
      }

      auto const foundRes = findBill(_connection, content, writer.currentMonth());

      if (!foundRes)
      {
        return std::unexpected{foundRes.error()};
      }

      auto const optBefore = foundRes->transform([](Bill const& bill) { return recordOf(bill.content); });

      auto const after = recordOf(content);

      if (optBefore == after)
      {
        return readBills(_connection, writer.currentMonth());
      }

      auto const id = store(_connection, *foundRes, after);
      auto billsRes = readBills(_connection, writer.currentMonth());

      if (!billsRes)
      {
        return billsRes;
      }

      auto const audit = detail::AuditRecord<BillRecord>{
        .command = "bill.put",
        .entityId = std::to_string(id),
        .optBefore = optBefore,
        .optAfter = after,
      };
      return transaction.commit(audit, std::move(*billsRes));
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot save a bill")};
    }
  }

  Result<std::vector<Bill>> BillStore::remove(std::int64_t const id, Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.writtenAt};
      auto const readyRes = LedgerStore{_connection}.read(writer.currentMonth(), writer.epoch).and_then(requireStarted);

      if (!readyRes)
      {
        return std::unexpected{readyRes.error()};
      }

      auto billsRes = readBills(_connection, writer.currentMonth());

      if (!billsRes)
      {
        return billsRes;
      }

      auto const it = std::ranges::find(*billsRes, id, &Bill::id);

      if (it == billsRes->end())
      {
        return billsRes;
      }

      auto statement = SQLite::Statement{_connection, "DELETE FROM bill WHERE id = ?"};
      statement.bind(1, id);
      statement.exec();
      auto const audit = detail::AuditRecord<BillRecord>{
        .command = "bill.delete",
        .entityId = std::to_string(id),
        .optBefore = recordOf(it->content),
      };
      billsRes->erase(it);
      return transaction.commit(audit, std::move(*billsRes));
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot delete a bill")};
    }
  }
} // namespace nest
