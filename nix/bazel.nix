{
  pkgs,
  nest,
  tools,
  aobusToolchain,
  vendorHash,
  distdir ? null,
}: let
  inherit (pkgs) lib;
  inherit (nest) stdenv;
  inherit (stdenv) cc;
  toolchainPin = ''
    git_override(
        module_name = "aobus_toolchain",
        commit = "${aobusToolchain.rev}",
  '';
  offline = pkgs.callPackage "${aobusToolchain}/nix/offline.nix" {
    inherit stdenv;
    bazel = tools.bazel_9;
    inherit (tools) jdk21_headless;
  };
  src = import ./sources.nix lib [../BUILD.bazel ../MODULE.bazel ../MODULE.bazel.lock];
  plan = offline {
    inherit src vendorHash distdir;
    repoEnv = import ./sdk.nix pkgs;
    buildFlags = [
      "--compilation_mode=opt"
      "--override_module=aobus_toolchain=${aobusToolchain}"
      "--action_env=NIX_HARDENING_ENABLE_${cc.suffixSalt}=${lib.concatStringsSep " " cc.defaultHardeningFlags}"
      # rules_cc passes -fstack-protector after the wrapper's -fstack-protector-strong.
      "--copt=-fstack-protector-strong"
    ];
    targets = [
      "//:nest-admin"
      "//:nest-server"
      "//:core_tests"
      "//:app_tests"
      "//:cli"
      "//:web_tests"
    ];
  };
in
  assert lib.assertMsg (lib.hasInfix toolchainPin (builtins.readFile ../MODULE.bazel))
  "Keep the aobus_toolchain commit in MODULE.bazel and flake.nix in sync.";
    stdenv.mkDerivation {
      inherit (nest) pname version meta;
      inherit src;
      inherit (plan) buildPhase;
      passthru.vendor = plan.vendor;
      strictDeps = true;
      nativeBuildInputs = [pkgs.python3 pkgs.nodejs-slim];

      installPhase = ''
        runHook preInstall
        install -Dt "$out/bin" bazel-bin/nest-server bazel-bin/nest-admin
        # The default RPATH fixup keeps Bazel's relative runfiles directories.
        for program in "$out/bin/"*; do
          rpath=$(patchelf --print-rpath "$program" | tr : '\n' | grep '^${builtins.storeDir}/' | paste -sd:)
          patchelf --set-rpath "$rpath" "$program"
        done
        install -Dm644 LICENSE "$out/share/nest/LICENSE"
        install -Dm644 asset/brand/LICENSE.txt "$out/share/nest/asset/brand/LICENSE.txt"
        cp -r web "$out/share/nest/"
        runHook postInstall
      '';

      doInstallCheck = true;
      installCheckPhase = ''
        runHook preInstallCheck
        diff -qr web "$out/share/nest/web"
        env -i TMPDIR="$TMPDIR" ${pkgs.python3}/bin/python3 -I test/integration/cli_test.py \
          "$out/bin/nest-server" "$out/bin/nest-admin" "$out/share/nest/web" \
          bazel-bin/nest-test-server bazel-bin/nest-test-access
        runHook postInstallCheck
      '';
    }
