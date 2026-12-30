// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include <nest/Error.h>

#include <string_view>

namespace nest
{
  std::string_view errorCodeName(Error::Code const code) noexcept
  {
    switch (code)
    {
      case Error::Code::BudgetRevisionConflict: return "budget_revision_conflict";
      case Error::Code::CategoryNameTaken: return "category_name_taken";
      case Error::Code::InvalidInput: return "invalid_input";
      case Error::Code::Unauthenticated: return "unauthenticated";
      case Error::Code::Forbidden: return "forbidden";
      case Error::Code::IncompatibleDatabase: return "incompatible_database";
      case Error::Code::LedgerInitialized: return "ledger_initialized";
      case Error::Code::LedgerNotInitialized: return "ledger_not_initialized";
      case Error::Code::LedgerNotStarted: return "ledger_not_started";
      case Error::Code::LedgerRestored: return "ledger_restored";
      case Error::Code::MemberMismatch: return "member_mismatch";
      case Error::Code::OriginMismatch: return "origin_mismatch";
      case Error::Code::PreviewStale: return "preview_stale";
      case Error::Code::NotFound: return "not_found";
      case Error::Code::RequestAbandoned: return "request_abandoned";
      case Error::Code::BillNotDue: return "bill_not_due";
      case Error::Code::RequestIdConflict: return "request_id_conflict";
      case Error::Code::Storage: return "storage";
      case Error::Code::Busy: return "busy";
      case Error::Code::Unavailable: return "unavailable";
      case Error::Code::VersionConflict: return "version_conflict";
      case Error::Code::Internal: return "internal";
    }

    return "internal";
  }
} // namespace nest
