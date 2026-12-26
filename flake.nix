{
  description = "Nest: a household budget ledger for two";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.05";

  outputs = {
    self,
    nixpkgs,
  }: let
    systems = ["x86_64-linux" "aarch64-linux"];
    pkgsFor = system:
      import nixpkgs {
        inherit system;
        # The package ships the app icons under the bundled-distribution license.
        config.allowUnfreePackages = ["nest"];
      };
    forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f (pkgsFor system));
  in {
    packages = forAllSystems (pkgs: rec {
      nest = pkgs.callPackage ./nix/package.nix {};
      default = nest;
    });

    checks = forAllSystems (pkgs: {
      # The package runs ctest in its checkPhase.
      nest = self.packages.${pkgs.stdenv.hostPlatform.system}.nest;
    });

    devShells = forAllSystems (pkgs: {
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
