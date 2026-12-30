// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/BudgetStore.h>

#include "AuditLog.h"
#include "SqliteError.h"
#include <nest/Calendar.h>
#include <nest/Database.h>
#include <nest/Error.h>
#include <nest/LedgerStore.h>

#include <SQLiteCpp/Exception.h>
#include <SQLiteCpp/Statement.h>
#include <SQLiteCpp/Transaction.h>
#include <SQLiteCpp/VariadicBind.h>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <expected>
#include <format>
#include <optional>
#include <string>
#include <string_view>
#include <utility>

namespace nest
{
  struct ChangeRecord final
  {
    std::string effectiveMonth{};
    std::int64_t amount = 0;
  };

  struct RevisionRecord final
  {
    std::int64_t revisionBefore = 0;
    std::int64_t revisionAfter = 0;
  };

  namespace
  {
    std::unexpected<Error> invalidMonth()
    {
      return makeError(Error::Code::Storage, "budget_change.effective_month is not a valid month");
    }

    Result<BudgetChanges> readChanges(SQLite::Database const& connection, std::int64_t const revision)
    {
      auto budget = BudgetChanges{.revision = revision};
      auto query = SQLite::Statement{
        connection, "SELECT effective_month, amount, set_by, set_at FROM budget_change ORDER BY effective_month"};

      while (query.executeStep())
      {
        auto month = query.getColumn(0).getString();

        if (!parseMonth(month))
        {
          return invalidMonth();
        }

        budget.changes.push_back(BudgetChange{
          .effectiveMonth = std::move(month),
          .amount = query.getColumn(1).getInt64(),
          .setBy = query.getColumn(2).getString(),
          .setAt = query.getColumn(3).getString(),
        });
      }

      return budget;
    }

    // An edit that the ledger allows, with the amount its month has set so far.
    struct CheckedEdit final
    {
      std::optional<std::int64_t> optAmountBefore{};
      BudgetPreview preview{};
    };

    Result<CheckedEdit> check(SQLite::Database& connection,
                              BudgetEdit const& edit,
                              std::string_view const epoch,
                              std::chrono::year_month const currentMonth)
    {
      if (auto const res = LedgerStore{connection}.read(currentMonth, epoch); !res)
      {
        return std::unexpected{res.error()};
      }

      // Only the change at this month and its two neighbours can affect the preview.
      auto query = SQLite::Statement{
        connection,
        "SELECT budget_revision, (SELECT amount FROM budget_change WHERE effective_month = ?1), "
        "previous.amount, (SELECT min(effective_month) FROM budget_change WHERE effective_month > ?1), "
        "previous.effective_month FROM ledger LEFT JOIN budget_change AS previous ON previous.effective_month = "
        "(SELECT max(effective_month) FROM budget_change WHERE effective_month < ?1) WHERE ledger.id = 1"};
      query.bind(1, formatMonth(edit.month));

      if (!query.executeStep())
      {
        return makeError(Error::Code::LedgerNotInitialized, "the ledger has not been set up");
      }

      if (query.getColumn(0).getInt64() != edit.expectedRevision)
      {
        return makeError(Error::Code::BudgetRevisionConflict, "the budget has changed since it was read");
      }

      if (edit.optAmount && (*edit.optAmount < 0 || *edit.optAmount > kMaxMonthlyBudget))
      {
        return makeError(Error::Code::InvalidInput, std::format("amount must be between 0 and {}", kMaxMonthlyBudget));
      }

      auto const optExisting = detail::optionalInteger(query.getColumn(1));
      auto const optPrevious = detail::optionalInteger(query.getColumn(2));

      // The first change is that of the start month.
      if (!optExisting && !optPrevious)
      {
        return makeError(Error::Code::InvalidInput, "the budget cannot change before the ledger starts");
      }

      if (!edit.optAmount && !optExisting)
      {
        return makeError(Error::Code::NotFound, "there is no budget change to delete for this month");
      }

      if (!edit.optAmount && !optPrevious)
      {
        return makeError(Error::Code::InvalidInput, "the first budget cannot be deleted");
      }

      constexpr std::int32_t kPreviousMonthColumn = 4;

      if (auto const previous = query.getColumn(kPreviousMonthColumn);
          !previous.isNull() && !parseMonth(previous.getString()))
      {
        return invalidMonth();
      }

      auto const amountBefore = optExisting ? *optExisting : *optPrevious;
      auto const amountAfter = edit.optAmount ? *edit.optAmount : *optPrevious;
      auto preview =
        BudgetPreview{.asOfMonth = currentMonth, .affectedFrom = edit.month, .deltaBase = amountAfter - amountBefore};

      if (auto const next = query.getColumn(3); !next.isNull())
      {
        preview.optAffectedUntil = parseMonth(next.getString());

        if (!preview.optAffectedUntil)
        {
          return invalidMonth();
        }
      }

      auto const afterAsOf = currentMonth + std::chrono::months{1};
      auto const end = std::min(preview.optAffectedUntil.value_or(afterAsOf), afterAsOf);
      preview.deltaRemainingAsOf = preview.deltaBase * std::max<std::int64_t>((end - edit.month).count(), 0);
      return CheckedEdit{.optAmountBefore = optExisting, .preview = preview};
    }
  } // namespace

  BudgetStore::BudgetStore(SQLite::Database& connection) noexcept
    : _connection{connection}
  {
  }

  Result<BudgetChanges> BudgetStore::read(std::string_view const expectedEpoch) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};
      auto ledger = SQLite::Statement{_connection, "SELECT budget_revision, epoch FROM ledger WHERE id = 1"};

      if (!ledger.executeStep())
      {
        return makeError(Error::Code::LedgerNotInitialized, "the ledger has not been set up");
      }

      if (!expectedEpoch.empty() && ledger.getColumn(1).getString() != expectedEpoch)
      {
        return makeError(Error::Code::LedgerRestored, "the ledger was restored after this page was loaded");
      }

      return readChanges(_connection, ledger.getColumn(0).getInt64());
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot read the budget")};
    }
  }

  Result<BudgetPreview> BudgetStore::preview(BudgetEdit const& edit,
                                             std::string_view const epoch,
                                             std::chrono::year_month const currentMonth) const
  {
    try
    {
      auto const snapshot = SQLite::Transaction{_connection, SQLite::TransactionBehavior::DEFERRED};
      return check(_connection, edit, epoch, currentMonth)
        .transform([](CheckedEdit const& checked) { return checked.preview; });
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot preview a budget change")};
    }
  }

  Result<BudgetChanges> BudgetStore::apply(BudgetEdit const& edit,
                                           std::chrono::year_month const expectedAsOfMonth,
                                           Writer const& writer)
  {
    try
    {
      auto transaction = detail::LedgerWrite{_connection, writer.actor, writer.writtenAt};
      auto const checkedRes = check(_connection, edit, writer.epoch, writer.currentMonth());

      if (!checkedRes)
      {
        return std::unexpected{checkedRes.error()};
      }

      if (expectedAsOfMonth != writer.currentMonth())
      {
        return makeError(Error::Code::PreviewStale, "a new month has begun since the preview");
      }

      auto const month = formatMonth(edit.month);

      if (edit.optAmount)
      {
        auto put = SQLite::Statement{
          _connection,
          "INSERT INTO budget_change (effective_month, amount, set_by, set_at) VALUES (?, ?, ?, ?) "
          "ON CONFLICT (effective_month) DO UPDATE SET amount = excluded.amount, set_by = excluded.set_by, "
          "set_at = excluded.set_at"};
        SQLite::bind(put, month, *edit.optAmount, writer.actor, formatTimestamp(writer.writtenAt));
        put.exec();
      }
      else
      {
        auto remove = SQLite::Statement{_connection, "DELETE FROM budget_change WHERE effective_month = ?"};
        remove.bind(1, month);
        remove.exec();
      }

      _connection.exec("UPDATE ledger SET budget_revision = budget_revision + 1 WHERE id = 1");

      auto const revision = edit.expectedRevision + 1;
      auto const recordOf = [&month](std::int64_t const amount)
      { return ChangeRecord{.effectiveMonth = month, .amount = amount}; };
      auto const audit = detail::AuditRecord<ChangeRecord, RevisionRecord>{
        .command = edit.optAmount ? "budget.put" : "budget.delete",
        .entityId = month,
        .optBefore = checkedRes->optAmountBefore.transform(recordOf),
        .optAfter = edit.optAmount.transform(recordOf),
        .optExtra = RevisionRecord{.revisionBefore = edit.expectedRevision, .revisionAfter = revision},
      };

      auto changesRes = readChanges(_connection, revision);

      if (!changesRes)
      {
        return changesRes;
      }

      return transaction.commit(audit, std::move(*changesRes));
    }
    catch (SQLite::Exception const& exception)
    {
      return std::unexpected{detail::sqliteError(exception, "cannot change the budget")};
    }
  }
} // namespace nest
