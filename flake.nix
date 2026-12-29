{
  description = "Nest: a household budget ledger for two";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";
    # Only Bazel 9.2 and its JDK come from the toolchain's snapshot.
    bazelPkgs.url = "github:NixOS/nixpkgs/f4a03c008967841f2a0b3cb7c436fc6fc31671f6";
    aobusToolchain = {
      url = "github:czrocklee/aobus-toolchain/2bd8cda3589971f3a6cfbd00854f2c5408bcd064";
      flake = false;
    };
  };

  outputs = {
    self,
    nixpkgs,
    bazelPkgs,
    aobusToolchain,
  }: let
    systems = ["x86_64-linux" "aarch64-linux"];
    vendorHashes.x86_64-linux = "sha256-e2V1dCnVTB6WPUo6250Wlm/Bp+IHSNW7W1TI0sQXFK0=";
    pkgsFor = system:
      import nixpkgs {
        inherit system;
        # The package ships the app icons under the bundled-distribution license.
        config.allowUnfreePackages = ["nest"];
      };
    forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f (pkgsFor system));
  in {
    packages = forAllSystems (pkgs: let
      inherit (pkgs.stdenv.hostPlatform) system;
      nest = pkgs.callPackage ./nix/package.nix {};
    in
      {
        inherit nest;
        default = nest;
      }
      // pkgs.lib.optionalAttrs (vendorHashes ? ${system}) {
        nest-bazel = pkgs.callPackage ./nix/bazel.nix {
          inherit nest aobusToolchain;
          tools = bazelPkgs.legacyPackages.${system};
          vendorHash = vendorHashes.${system};
        };
      });

    checks = forAllSystems (pkgs: {
      # The package runs ctest in its checkPhase.
      nest = self.packages.${pkgs.stdenv.hostPlatform.system}.nest;
    });

    devShells = forAllSystems (pkgs: let
      tools = bazelPkgs.legacyPackages.${pkgs.stdenv.hostPlatform.system};
    in {
      bazel = pkgs.mkShell {
        packages = [tools.bazel_9 pkgs.git pkgs.python3 pkgs.nodejs-slim];
        JAVA_HOME = "${tools.jdk21_headless}/lib/openjdk";
        env = import ./nix/sdk.nix pkgs;
      };

      default = pkgs.mkShell {
        inputsFrom = [self.packages.${pkgs.stdenv.hostPlatform.system}.nest];
        packages = [
          pkgs.clang-tools
          pkgs.sqlite-interactive
        ];
      };
    });

    overlays.default = final: _prev: {
      nest = final.callPackage ./nix/package.nix {};
    };

    nixosModules.default = import ./nix/module.nix self;

    formatter = forAllSystems (pkgs: pkgs.alejandra);
  };
}
