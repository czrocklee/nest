{
  description = "Nest: a household budget ledger for two";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
    # Pin Bazel, its JDK and LLVM separately from the product SDK.
    toolPkgs.url = "github:NixOS/nixpkgs/f4a03c008967841f2a0b3cb7c436fc6fc31671f6";
    aobusToolchain = {
      url = "github:czrocklee/aobus-toolchain/2bd8cda3589971f3a6cfbd00854f2c5408bcd064";
      flake = false;
    };
  };

  outputs = {
    self,
    nixpkgs,
    toolPkgs,
    aobusToolchain,
  }: let
    systems = ["x86_64-linux" "aarch64-linux"];
    vendorHashes = {
      aarch64-linux = "sha256-lGGVCo+xLwrHDcfSCa1klgU59GRzvqLpBB6aXDcvk5E=";
      x86_64-linux = "sha256-e2V1dCnVTB6WPUo6250Wlm/Bp+IHSNW7W1TI0sQXFK0=";
    };
    pkgsFor = system:
      import nixpkgs {
        inherit system;
        # The package ships the app icons under the bundled-distribution license.
        config.allowUnfreePackages = ["nest"];
      };
    forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f (pkgsFor system));
    nestFor = pkgs: pkgs.callPackage ./nix/package.nix {stdenv = pkgs.gcc16Stdenv;};
  in {
    packages = forAllSystems (pkgs: let
      inherit (pkgs.stdenv.hostPlatform) system;
      nest = nestFor pkgs;
    in {
      inherit nest;
      default = nest;
      nest-bazel = pkgs.callPackage ./nix/bazel.nix {
        inherit nest aobusToolchain;
        tools = toolPkgs.legacyPackages.${system};
        vendorHash = vendorHashes.${system};
      };
    });

    checks = forAllSystems (pkgs: {
      # The package runs ctest in its checkPhase.
      nest = self.packages.${pkgs.stdenv.hostPlatform.system}.nest;
    });

    devShells = forAllSystems (pkgs: let
      inherit (pkgs.stdenv.hostPlatform) system;
      inherit (self.packages.${system}) nest;
      llvm = tools.llvmPackages_23;
      tools = toolPkgs.legacyPackages.${system};
      gcc = nest.stdenv.cc;
      # The LLVM snapshot targets a newer glibc. Keep Nest's headers and runtime for both compilers.
      clang = llvm.clang.override {
        inherit (gcc) bintools libc;
        gccForLibs = gcc.cc;
      };
      clangStdenv = pkgs.overrideCC pkgs.stdenv clang;
      cmakeShell = stdenv:
        (pkgs.mkShell.override {inherit stdenv;}) {
          inputsFrom = [nest];
          packages = [(llvm.clang-tools.override {inherit clang;}) pkgs.sqlite-interactive];
        };
      bazelShell = stdenv:
        (pkgs.mkShell.override {inherit stdenv;}) {
          packages = [tools.bazel_9 pkgs.git pkgs.python3 pkgs.nodejs-slim];
          JAVA_HOME = "${tools.jdk21_headless}/lib/openjdk";
          env = import ./nix/sdk.nix pkgs;
        };
    in
      {
        default = cmakeShell nest.stdenv;
        bazel = bazelShell nest.stdenv;
        clang = cmakeShell clangStdenv;
        bazel-clang = bazelShell clangStdenv;
      }
      // pkgs.lib.optionalAttrs (system == "x86_64-linux") {
        lint = (bazelShell clangStdenv).overrideAttrs (prev: {
          nativeBuildInputs = prev.nativeBuildInputs ++ [llvm.llvm.dev];
          CLANG_INCLUDE_DIR = "${llvm.clang-unwrapped.dev}/include";
        });
      });

    overlays.default = final: _prev: {
      nest = nestFor final;
    };

    nixosModules.default = import ./nix/module.nix self;

    formatter = forAllSystems (pkgs: pkgs.alejandra);
  };
}
