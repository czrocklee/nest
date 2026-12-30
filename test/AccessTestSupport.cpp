// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Nest Contributors

#include "AccessTestSupport.h"

#include <nest/AccessVerifier.h>
#include <nest/Error.h>
#include <nest/JwksClient.h>

#include <jwt-cpp/base.h>
#include <jwt-cpp/jwt.h>
#include <openssl/bio.h>
#include <openssl/bn.h>
#include <openssl/core_names.h>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/rsa.h>
#include <openssl/types.h>

#include <chrono>
#include <cstddef>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <utility>
#include <vector>

namespace nest::test
{
  TestKey generateTestKey()
  {
    auto const keyPtr = std::unique_ptr<EVP_PKEY, decltype(&::EVP_PKEY_free)>{EVP_RSA_gen(2048), &::EVP_PKEY_free};

    if (!keyPtr)
    {
      throw std::runtime_error{"EVP_RSA_gen failed"};
    }

    auto const pem = [&keyPtr](bool const isPrivate)
    {
      auto const bioPtr = std::unique_ptr<BIO, decltype(&::BIO_free)>{::BIO_new(::BIO_s_mem()), &::BIO_free};
      auto const ok = isPrivate
                        ? ::PEM_write_bio_PrivateKey(bioPtr.get(), keyPtr.get(), nullptr, nullptr, 0, nullptr, nullptr)
                        : ::PEM_write_bio_PUBKEY(bioPtr.get(), keyPtr.get());

      if (ok != 1)
      {
        throw std::runtime_error{"PEM export failed"};
      }

      char* data = nullptr;
      auto const size = BIO_get_mem_data(bioPtr.get(), &data);
      return std::string{data, static_cast<std::size_t>(size)};
    };

    auto const component = [&keyPtr](char const* name)
    {
      BIGNUM* number = nullptr;

      if (::EVP_PKEY_get_bn_param(keyPtr.get(), name, &number) != 1)
      {
        throw std::runtime_error{"RSA component export failed"};
      }

      auto const numberPtr = std::unique_ptr<BIGNUM, decltype(&::BN_free)>{number, &::BN_free};
      auto bytes = std::vector<unsigned char>(static_cast<std::size_t>(BN_num_bytes(numberPtr.get())));
      ::BN_bn2bin(numberPtr.get(), bytes.data());
      return jwt::base::trim<jwt::alphabet::base64url>(
        jwt::base::encode<jwt::alphabet::base64url>(std::string{bytes.begin(), bytes.end()}));
    };

    return TestKey{
      .privatePem = pem(true),
      .publicPem = pem(false),
      .modulus = component(OSSL_PKEY_PARAM_RSA_N),
      .exponent = component(OSSL_PKEY_PARAM_RSA_E),
    };
  }

  TestKey const& testKey(std::size_t const index)
  {
    static auto const kKeys = std::vector{generateTestKey(), generateTestKey()};
    return kKeys.at(index);
  }

  TokenSpec validSpec(std::chrono::sys_seconds const now)
  {
    return {.optExpiresAt = now + kTokenTtl, .optNotBefore = now - std::chrono::minutes{1}};
  }

  std::string signToken(TestKey const& key, TokenSpec const& spec)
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

  JwtTraits::value_type jwk(std::string const& keyId, TestKey const& key)
  {
    return JwtTraits::value_type{
      {"kid", keyId},
      {"kty", "RSA"},
      {"alg", "RS256"},
      {"use", "sig"},
      {"e", key.exponent},
      {"n", key.modulus},
    };
  }

  AccessKey accessKey(std::string keyId, TestKey const& key)
  {
    return AccessKey{.keyId = std::move(keyId), .publicKeyPem = key.publicPem};
  }

  void FakeKeySource::serve(std::vector<AccessKey> newKeys)
  {
    auto const lock = std::scoped_lock{mutex};
    keys = std::move(newKeys);
    fails = false;
    throws = false;
  }

  void FakeKeySource::fail()
  {
    auto const lock = std::scoped_lock{mutex};
    fails = true;
  }

  void FakeKeySource::throwOnFetch()
  {
    auto const lock = std::scoped_lock{mutex};
    throws = true;
  }

  AccessKeyFetcher FakeKeySource::fetcher()
  {
    return [this] -> Result<std::vector<AccessKey>>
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
} // namespace nest::test
