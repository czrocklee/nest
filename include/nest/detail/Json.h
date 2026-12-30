// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <glaze/core/opts.hpp>
#include <glaze/json/write.hpp>

#include <string>
#include <type_traits>

namespace nest::detail
{
  // Glaze reads meta<T>::value. The field map keeps the C++ opt prefix out of JSON keys.
  template<auto const& Fields>
  using JsonMeta = std::integral_constant<decltype(Fields), Fields>;

  template<typename T>
  concept JsonWritable = requires(T const& value, std::string& buffer) { glz::write_json(value, buffer); };

  inline constexpr auto kJsonOptions = glz::opt_true<glz::opts{}, glz::escape_control_characters_opt_tag{}>;

  // The page distinguishes an explicit null from a missing field. Audit snapshots omit absent values.
  bool tryWriteResponseJson(JsonWritable auto const& value, std::string& buffer)
  {
    return !glz::write<glz::opt_false<kJsonOptions, &glz::opts::skip_null_members>>(value, buffer);
  }

  bool tryWriteAuditJson(JsonWritable auto const& value, std::string& buffer)
  {
    return !glz::write<kJsonOptions>(value, buffer);
  }
} // namespace nest::detail
