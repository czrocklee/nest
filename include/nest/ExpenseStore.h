// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/Error.h>
#include <nest/ExchangeRate.h>
#include <nest/LedgerStore.h>

#include <SQLiteCpp/Database.h>

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace nest
{
  inline constexpr std::int64_t kMaxExpenseAmount = 10'000'000;
  inline constexpr std::int64_t kMaxCnyAmount = 50'000'000;
  inline constexpr std::size_t kMaxMerchantLength = 64;
  inline constexpr std::size_t kMaxNoteLength = 200;

  // The content of a creation request, already checked for format: a canonical
  // UUID, a non-zero amount in yen or fen within the limit of its currency,
  // normalized text (an empty merchant is no merchant) and a real calendar date.
  struct ExpenseDraft final
  {
    std::string requestId{};
    std::int64_t amount = 0;
    Currency currency = Currency::Jpy;
    std::int64_t categoryId = 0;
    std::optional<std::string> optMerchant{};
    std::string note{};
    std::chrono::year_month_day spentOn{};
    std::optional<std::int64_t> optBillId{}; // only for a one-tap payment
    std::optional<std::string> optEventId{};
  };

  // The content that replaces an entry's, checked for format like a draft, and
  // the version it was read at.
  struct ExpenseUpdate final
  {
    std::int64_t version = 0;
    std::int64_t amount = 0;
    Currency currency = Currency::Jpy;
    std::int64_t categoryId = 0;
    std::optional<std::string> optMerchant{};
    std::string note{};
    std::chrono::year_month_day spentOn{};
    std::optional<std::string> optEventId{};
  };

  // The sum in fen that an amount in yen stands for, and the rate between them.
  struct Conversion final
  {
    std::int64_t originalAmount = 0;
    ExchangeRate rate{};
  };

  struct Expense final
  {
    std::int64_t id = 0;
    std::string requestId{};
    std::int64_t amount = 0; // in yen, whatever it was entered in
    std::optional<Conversion> optConversion{};
    std::int64_t categoryId = 0;
    std::optional<std::string> optMerchant{};
    std::string note{};
    std::string spentOn{};
    std::int64_t version = 0;
    std::string createdBy{};
    std::string createdAt{};
    std::optional<std::string> optDeletedAt{};
    std::optional<std::string> optEventId{};
  };

  struct ExpenseVersion final
  {
    std::int64_t id = 0;
    std::int64_t version = 0;
  };

  struct EventAssignment final
  {
    std::string eventId{};
    std::vector<ExpenseVersion> expenses{};
  };

  inline constexpr std::size_t kMaxEventAssignmentSize = 200;

  struct ExpenseCreation final
  {
    Expense expense{};
    bool isReplay = false;
  };

  // What a search finds: the newest entries, and what all of them come to.
  struct FoundExpenses final
  {
    std::vector<Expense> expenses{};
    std::int64_t count = 0;
    std::int64_t amount = 0; // net of refunds
  };

  inline constexpr std::size_t kMaxFoundExpenses = 100;

  // Callers hold the connection exclusively (Database::exclusive) for the
  // lifetime of an ExpenseStore.
  class ExpenseStore final
  {
  public:
    explicit ExpenseStore(SQLite::Database& connection) noexcept;

    // The epoch check, replay lookup and insertion of the expense and its
    // audit record share one transaction (design §7.3). A request ID already
    // stored with the same actor and content is a replay: it returns the entry's
    // current state and writes nothing. A new entry in fen without a rate is
    // Unavailable.
    Result<ExpenseCreation> create(ExpenseDraft const& draft,
                                   Writer const& writer,
                                   std::optional<ExchangeRate> const& optRate);

    // Closes a request ID so that no late send can store it, with one audit
    // record. Returns the entry, and writes nothing, when it is already stored.
    Result<std::optional<Expense>> abandon(std::string const& requestId, Writer const& writer);

    // What a RequestIdConflict is about, whoever recorded it; empty when the
    // request ID was abandoned instead.
    Result<std::optional<Expense>> findConflicting(std::string const& requestId) const;

    // Design §7.3 "Update / delete / restore": each writes the entry and one
    // audit record in one transaction and returns the new state. Another version
    // or the wrong deletion state is a VersionConflict. An entry in fen keeps its
    // rate while neither its sum nor its date changes, and needs one otherwise.
    Result<Expense> update(std::int64_t id,
                           ExpenseUpdate const& update,
                           Writer const& writer,
                           std::optional<ExchangeRate> const& optRate);
    Result<Expense> setDeleted(std::int64_t id, std::int64_t version, bool isDeleted, Writer const& writer);

    // All or none: each entry must be live, unassigned and at the given version.
    Result<std::int64_t> assignEvent(EventAssignment const& assignment, Writer const& writer);

    // The entry in whatever state it is, for the reply to a VersionConflict.
    Result<std::optional<Expense>> find(std::int64_t id) const;

    // Whether storing this entry in fen will take a rate: not when it is stored
    // already, or keeps the one it has.
    Result<bool> needsRate(std::string const& requestId) const;
    Result<bool> needsRate(std::int64_t id, ExpenseUpdate const& update) const;

    // The latest rate of any entry that may be used for this day.
    Result<std::optional<ExchangeRate>> findRate(std::chrono::year_month_day day) const;

    // The month's entries, newest first.
    Result<std::vector<Expense>> list(std::chrono::year_month month,
                                      std::chrono::year_month currentMonth,
                                      bool includeDeleted = false) const;

    // All live entries of the event, even outside its dates, newest first.
    Result<std::vector<Expense>> listEvent(std::string const& eventId, std::chrono::year_month currentMonth) const;

    // The entries of every month that have each of the words somewhere in their
    // merchant, their note or the name of their category, without deleted ones.
    // Only A to Z match in either case, as in merchants. FoundExpenses has the
    // newest kMaxFoundExpenses of them.
    Result<FoundExpenses> search(std::vector<std::string> const& words, std::chrono::year_month currentMonth) const;

  private:
    SQLite::Database& _connection;
  };
} // namespace nest
