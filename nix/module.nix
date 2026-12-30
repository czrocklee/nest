self: {
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.services.nest;
  inherit (lib) mkOption mkEnableOption types;

  dnsLabel = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
  isOctet = label: builtins.match "0|[1-9][0-9]{0,2}" label != null && lib.toInt label <= 255;
  isPublicOrigin = origin: let
    parts = builtins.match "https://([a-z0-9.-]+)(:([1-9][0-9]{0,4}))?" origin;
    host = builtins.head parts;
    port = builtins.elemAt parts 2;
    labels = lib.splitString "." host;
  in
    parts
    != null
    && (port == null || (port != "443" && lib.toInt port <= 65535))
    && builtins.stringLength host <= 253
    && (
      if builtins.match "[0-9]+|0x[0-9a-f]*" (lib.last labels) != null
      then builtins.length labels == 4 && builtins.all isOctet labels
      else builtins.all (label: builtins.match dnsLabel label != null) labels
    );

  instanceModule = {name, ...}: {
    options = {
      port = mkOption {
        type = types.ints.between 1 65535;
        description = "Unprivileged loopback port for the application (tunnel ingress target).";
      };
      healthPort = mkOption {
        type = types.ints.between 1 65535;
        description = "Unprivileged loopback port for GET /healthz. Never route this through the tunnel.";
      };
      user = mkOption {
        type = types.str;
        default = "nest-${name}";
        description = "System account that runs this instance and owns its state, not a ledger member.";
      };
      publicOrigin = mkOption {
        type = types.addCheck types.str isPublicOrigin;
        example = "https://nest.example.com";
        description = "Public HTTPS origin in lowercase, including `https://` but no trailing slash or default port (`:443`). Writes from any other origin are refused.";
      };
      access.audience = mkOption {
        type = types.nonEmptyStr;
        description = "Application Audience (AUD) tag of this instance's Cloudflare Access application.";
      };
    };
  };

  emails = builtins.attrNames cfg.users;
  membersFile = pkgs.writeText "nest-members.json" (builtins.toJSON cfg.users);

  instances = lib.attrValues cfg.instances;
  ports = lib.concatMap (i: [i.port i.healthPort]) instances;
  firstPort = config.boot.kernel.sysctl."net.ipv4.ip_unprivileged_port_start" or null;
  unprivileged =
    if firstPort == null
    then 1024
    else lib.toInt (toString firstPort);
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
        Ledger members for all instances, keyed by email (ASCII case-insensitive)
        with display names of 1 to 32 UTF-8 bytes as values.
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
        assertion = lib.allUnique ports;
        message = "services.nest: every instance port and health port must be distinct";
      }
      {
        assertion = builtins.all (port: port >= unprivileged) ports;
        message = "services.nest: instance ports and health ports must be unprivileged (at least ${toString unprivileged})";
      }
      {
        assertion = lib.allUnique (map (i: i.publicOrigin) instances);
        message = "services.nest: each instance needs a distinct publicOrigin";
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
        assertion = builtins.all (email: builtins.match "[^@]+@.+" email != null) emails;
        message = "services.nest.users keys must be email addresses";
      }
      {
        assertion = lib.allUnique (map lib.toLower emails);
        message = "services.nest.users email addresses must be unique ignoring ASCII case";
      }
      {
        assertion = builtins.all (name: name != "" && builtins.stringLength name <= 32) (lib.attrValues cfg.users);
        message = "services.nest.users display names must be 1 to 32 UTF-8 bytes";
      }
      {
        assertion = builtins.match "${dnsLabel}[.]cloudflareaccess[.]com" cfg.access.teamDomain != null;
        message = "services.nest.access.teamDomain must be TEAM.cloudflareaccess.com with one lowercase DNS label";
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
