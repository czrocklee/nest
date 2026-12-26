// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#pragma once

#include <nest/AccessVerifier.h>
#include <nest/JwksClient.h>

#include <jwt-cpp/jwt.h>
#include <jwt-cpp/traits/nlohmann-json/traits.h>
#include <openssl/bio.h>
#include <openssl/bn.h>
#include <openssl/core_names.h>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/rsa.h>

#include <atomic>
#include <chrono>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace nest::test
{
  using JwtTraits = jwt::traits::nlohmann_json;

  inline constexpr auto kTeamDomain = "household.cloudflareaccess.com";
  inline constexpr auto kIssuer = "https://household.cloudflareaccess.com";
  inline constexpr auto kAudience = "test-audience-tag";

  // An RSA key pair generated for the test run, with its public half in both
  // PEM and JWK (base64url n/e) form.
  struct TestKey final
  {
    std::string privatePem{};
    std::string publicPem{};
    std::string modulus{};
    std::string exponent{};
  };

  inline TestKey generateTestKey()
  {
    auto const key = std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)>{EVP_RSA_gen(2048), &EVP_PKEY_free};

    if (!key)
    {
      throw std::runtime_error{"EVP_RSA_gen failed"};
    }

    auto const pem = [&key](bool const isPrivate)
    {
      auto const bio = std::unique_ptr<BIO, decltype(&BIO_free)>{BIO_new(BIO_s_mem()), &BIO_free};
      auto const ok = isPrivate ? PEM_write_bio_PrivateKey(bio.get(), key.get(), nullptr, nullptr, 0, nullptr, nullptr)
                                : PEM_write_bio_PUBKEY(bio.get(), key.get());

      if (ok != 1)
      {
        throw std::runtime_error{"PEM export failed"};
      }

      char* data = nullptr;
      auto const size = BIO_get_mem_data(bio.get(), &data);
      return std::string{data, static_cast<std::size_t>(size)};
    };

    auto const component = [&key](char const* name)
    {
      BIGNUM* number = nullptr;

      if (EVP_PKEY_get_bn_param(key.get(), name, &number) != 1)
      {
        throw std::runtime_error{"RSA component export failed"};
      }

      auto bytes = std::string(static_cast<std::size_t>(BN_num_bytes(number)), '\0');
      BN_bn2bin(number, reinterpret_cast<unsigned char*>(bytes.data()));
      BN_free(number);
      return jwt::base::trim<jwt::alphabet::base64url>(jwt::base::encode<jwt::alphabet::base64url>(bytes));
    };

    return TestKey{.privatePem = pem(true),
                   .publicPem = pem(false),
                   .modulus = component(OSSL_PKEY_PARAM_RSA_N),
                   .exponent = component(OSSL_PKEY_PARAM_RSA_E)};
  }

  // Generated once per process: RSA generation is slow.
  inline TestKey const& testKey(std::size_t const index)
  {
    static auto const keys = std::vector<TestKey>{generateTestKey(), generateTestKey()};
    return keys.at(index);
  }

  struct TokenSpec final
  {
    std::string keyId = "key-1";
    std::string issuer = kIssuer;
    std::string audience = kAudience;
    std::optional<std::chrono::sys_seconds> optExpiresAt{};
    std::optional<std::chrono::sys_seconds> optNotBefore{};
    std::optional<std::string> optEmail = std::string{"Member.A@Example.Test"};
  };

  // Signs like Cloudflare Access: RS256, kid header, audience as an array.
  inline std::string signToken(TestKey const& key, TokenSpec const& spec)
  {
    auto builder = jwt::create<JwtTraits>()
                     .set_type("JWT")
                     .set_key_id(spec.keyId)
                     .set_issuer(spec.issuer)
                     .set_audience(JwtTraits::array_type{spec.audience});

    if (spec.optExpiresAt)
    {
      builder.set_expires_at(*spec.optExpiresAt);
    }

    if (spec.optNotBefore)
    {
      builder.set_not_before(*spec.optNotBefore);
    }

    if (spec.optEmail)
    {
      builder.set_payload_claim("email", jwt::basic_claim<JwtTraits>{*spec.optEmail});
    }

    return builder.sign(jwt::algorithm::rs256{"", key.privatePem});
  }

  inline AccessKey accessKey(std::string keyId, TestKey const& key)
  {
    return AccessKey{.keyId = std::move(keyId), .publicKeyPem = key.publicPem};
  }

  // A key endpoint the test controls: serves `keys`, or fails, and counts
  // every fetch.
  struct FakeKeySource final
  {
    std::mutex mutex{};
    std::vector<AccessKey> keys{};
    bool fails = false;
    bool throws = false;
    std::chrono::milliseconds delay{0};
    std::atomic<int> fetches = 0;

    void serve(std::vector<AccessKey> newKeys)
    {
      auto const lock = std::scoped_lock{mutex};
      keys = std::move(newKeys);
      fails = false;
      throws = false;
    }

    void fail()
    {
      auto const lock = std::scoped_lock{mutex};
      fails = true;
    }

    void throwOnFetch()
    {
      auto const lock = std::scoped_lock{mutex};
      throws = true;
    }

    AccessKeyFetcher fetcher()
    {
      return [this]() -> Result<std::vector<AccessKey>>
      {
        ++fetches;
        auto const lock = std::scoped_lock{mutex};
        std::this_thread::sleep_for(delay);

        if (throws)
        {
          throw std::runtime_error{"key endpoint threw"};
        }

        if (fails)
        {
          return makeError(Error::Code::Unavailable, "key endpoint unreachable");
        }

        return keys;
      };
    }
  };
} // namespace nest::test
