self: {
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.services.nest;
  inherit (lib) mkOption mkEnableOption types;

  instanceModule = {name, ...}: {
    options = {
      port = mkOption {
        type = types.ints.between 1 65535;
        description = "Loopback port for the application (tunnel ingress target).";
      };
      healthPort = mkOption {
        type = types.ints.between 1 65535;
        description = "Loopback port for GET /healthz. Never route this through the tunnel.";
      };
      user = mkOption {
        type = types.str;
        default = "nest-${name}";
        description = "System account that runs this instance and owns its state, not a ledger member.";
      };
      publicOrigin = mkOption {
        type =
          types.addCheck
          (types.strMatching "https://[a-z0-9-]+([.][a-z0-9-]+)*(:[1-9][0-9]{0,4})?")
          (origin: let
            port = builtins.match "https://[^:]*:([0-9]+)" origin;
          in
            port == null || (lib.head port != "443" && lib.toInt (lib.head port) <= 65535));
        example = "https://nest.example.com";
        description = "Public HTTPS origin in lowercase, including `https://` but no trailing slash or default port (`:443`). Writes from any other origin are refused.";
      };
      access.audience = mkOption {
        type = types.nonEmptyStr;
        description = "Application Audience (AUD) tag of this instance's Cloudflare Access application.";
      };
    };
  };

  membersFile = pkgs.writeText "nest-members.json" (builtins.toJSON cfg.users);

  instances = lib.attrValues cfg.instances;
  instanceUsers = map (i: i.user) instances;
  stateDirectory = name: "nest/${name}";
in {
  options.services.nest = {
    enable = mkEnableOption "Nest household ledger";

    package = mkOption {
      type = types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.nest;
      defaultText = lib.literalExpression "nest.packages.\${system}.nest";
    };

    timeZone = mkOption {
      type = types.str;
      default = "Asia/Tokyo";
      description = "IANA time zone that defines ledger dates and months.";
    };

    access.teamDomain = mkOption {
      type = types.str;
      example = "household.cloudflareaccess.com";
      description = "Cloudflare Access team domain (`TEAM.cloudflareaccess.com`), without `https://` or a path. Nest uses it to verify the token issuer and fetch signing keys.";
    };

    users = mkOption {
      type = types.attrsOf types.str;
      example = {"a@example.com" = "A";};
      description = ''
        Ledger members for all instances, keyed by email with display names as values.
        Access-authenticated emails outside this list get HTTP 403. All local users
        can read the emails and display names in the Nix store.
      '';
    };

    instances = mkOption {
      type = types.attrsOf (types.submodule instanceModule);
      default = {};
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.allUnique (lib.concatMap (i: [i.port i.healthPort]) instances);
        message = "services.nest: every instance port and health port must be distinct";
      }
      {
        assertion = lib.allUnique (map (i: i.access.audience) instances);
        message = "services.nest: each instance needs its own Access application (distinct access.audience)";
      }
      {
        assertion = cfg.users != {};
        message = "services.nest.users must list at least one member";
      }
      {
        assertion = lib.allUnique instanceUsers;
        message = "services.nest: each instance needs its own system account (user)";
      }
    ];

    environment.systemPackages = [cfg.package];

    users.groups = lib.genAttrs instanceUsers (_: {});
    users.users = lib.genAttrs instanceUsers (user: {
      isSystemUser = true;
      group = user;
    });

    systemd.services = lib.mapAttrs' (name: instance:
      lib.nameValuePair "nest-${name}" {
        description = "Nest ledger (${name})";
        wantedBy = ["multi-user.target"];
        after = ["network-online.target"];
        wants = ["network-online.target"];
        environment.SSL_CERT_FILE = "/etc/ssl/certs/ca-certificates.crt";
        serviceConfig = {
          ExecStart = lib.escapeShellArgs [
            (lib.getExe' cfg.package "nest-server")
            "--db"
            "/var/lib/${stateDirectory name}/nest.sqlite"
            "--web-root"
            "${cfg.package}/share/nest/web"
            "--port"
            (toString instance.port)
            "--health-port"
            (toString instance.healthPort)
            "--time-zone"
            cfg.timeZone
            "--access-team-domain"
            cfg.access.teamDomain
            "--access-audience"
            instance.access.audience
            "--public-origin"
            instance.publicOrigin
            "--members"
            membersFile
          ];
          User = instance.user;
          Group = instance.user;
          StateDirectory = stateDirectory name;
          StateDirectoryMode = "0700";
          Restart = "on-failure";
          RestartSec = 5;

          CapabilityBoundingSet = "";
          LockPersonality = true;
          MemoryDenyWriteExecute = true;
          NoNewPrivileges = true;
          PrivateDevices = true;
          PrivateTmp = true;
          ProtectClock = true;
          ProtectControlGroups = true;
          ProtectHome = true;
          ProtectHostname = true;
          ProtectKernelLogs = true;
          ProtectKernelModules = true;
          ProtectKernelTunables = true;
          ProtectProc = "invisible";
          ProtectSystem = "strict";
          RestrictAddressFamilies = ["AF_INET" "AF_INET6" "AF_UNIX"];
          RestrictNamespaces = true;
          RestrictRealtime = true;
          RestrictSUIDSGID = true;
          SystemCallArchitectures = "native";
          SystemCallFilter = ["@system-service" "~@privileged" "~@resources"];
          UMask = "0077";
        };
      })
    cfg.instances;
  };
}
