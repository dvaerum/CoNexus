# conexus delivery bridge (ADR-0021): the AoE plugin built from ./aoe-bridge/.
#
# The worker is a crane build of the crate; the plugin tree is what AoE
# discovers under <app_dir>/plugins/<id>/. Its manifest is rewritten so the
# [runtime] points at the pre-built worker inside the tree, so nothing needs
# cargo at AoE runtime.
#
# AoE honors a capability grant only when `manifestHash` equals
# PluginManifest::hash_bytes over the installed manifest bytes (= "sha256:" +
# lowercase hex sha256) and the grant's capabilities cover the manifest's.
# Both values come from the same string the tree ships, so they stay in step
# across rebuilds. They are exposed as passthru so the deploy repo can declare
# the grant without re-deriving them.
{
  pkgs,
  lib,
  src,
  craneLib,
}:

let
  bridgeSrc = "${src}/aoe-bridge";

  commonArgs = {
    src = craneLib.cleanCargoSource bridgeSrc;
    strictDeps = true;
    # reqwest uses rustls-tls (no OpenSSL). rustls' default provider (aws-lc-rs)
    # needs cmake and a C toolchain.
    nativeBuildInputs = with pkgs; [
      pkg-config
      cmake
      perl
    ];
    buildInputs = [ ];
    cargoExtraArgs = "--locked";
  };

  cargoArtifacts = craneLib.buildDepsOnly commonArgs;

  # Bin name `aoe-bridge-worker`. doCheck runs the crate's unit tests, so a
  # broken bridge fails the build.
  worker = craneLib.buildPackage (
    commonArgs
    // {
      inherit cargoArtifacts;
      doCheck = true;
      meta.mainProgram = "aoe-bridge-worker";
    }
  );

  # The installed manifest: the crate manifest up to its [runtime] section
  # (keeps the settings schema the AoE UI renders and the worker reads), with
  # the build-from-source runtime replaced by the pre-built worker.
  # `splitString "\n[runtime]"` cannot false-match `[[runtime.build]]`.
  #
  # AoE rejects an absolute argv[0] in [runtime].command. The worker therefore
  # ships inside the tree at bin/aoe-bridge-worker (a symlink to the store
  # binary) and the command is that plugin-relative path.
  workerRel = "bin/aoe-bridge-worker";
  srcManifest = builtins.readFile "${bridgeSrc}/aoe-plugin.toml";
  beforeRuntime = builtins.head (lib.splitString "\n[runtime]" srcManifest);
  manifestText = beforeRuntime + ''

    [runtime]
    kind = "command"
    command = ["${workerRel}"]
  '';
  manifestHash = "sha256:" + builtins.hashString "sha256" manifestText;
  manifestFile = pkgs.writeText "aoe-plugin.toml" manifestText;

  # Kept in sync with the crate manifest's `capabilities`; the declared grant
  # must be a superset (grant_covers). `session.mcp` gates session.mcp.set,
  # the bridge injecting conexus's tools per session.
  capabilities = [
    "runtime.worker"
    "session.read"
    "session.mcp"
    "net"
    "notifications"
  ];
  pluginId = "dev.dvaerum.conexus-delivery";

  pluginTree =
    pkgs.runCommand "aoe-bridge-plugin-tree"
      {
        passthru = {
          inherit
            worker
            manifestHash
            capabilities
            pluginId
            ;
        };
      }
      ''
        mkdir -p "$out/bin"
        cp ${manifestFile} "$out/aoe-plugin.toml"
        cp ${bridgeSrc}/README.md "$out/README.md"
        ln -s ${lib.getExe worker} "$out/${workerRel}"
      '';
in
{
  inherit worker pluginTree;
}
