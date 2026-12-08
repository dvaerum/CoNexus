#!/usr/bin/env bash
# Regression guard for the OpenCode plugin package (ADR-0032).
#
# The plugin is TypeScript that OpenCode loads as-is, so the flake
# package is a source selection, not a build. This check pins what that
# selection must look like and that the unit tests pass under the flake's
# own Node (type stripping, no npm dependencies):
#
#   - every file `package.json` exports is in the package;
#   - tests are not shipped;
#   - `node --test` over the plugin sources passes.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$REPO_ROOT"

fail() { echo "FAIL: $*" >&2; exit 1; }

OUT="$(nix build --no-link --print-out-paths .#opencode-plugin)"
[ -d "$OUT" ] || fail "packages.opencode-plugin did not build to a directory"

[ -f "$OUT/package.json" ] || fail "package.json missing from the package"

# Every export target must exist in the package (OpenCode resolves the parts through them).
while IFS= read -r target; do
    [ -f "$OUT/$target" ] || fail "package.json exports $target but the package does not contain it"
done < <(nix shell --inputs-from . nixpkgs#jq -c jq -r '.exports | values[]' "$OUT/package.json")

if find -L "$OUT" -name '*.test.ts' | grep -q .; then
    fail "test files are shipped in the package"
fi

# The unit tests run from the repo sources with the flake's own Node.
(
    cd opencode-plugin
    nix shell --inputs-from . nixpkgs#nodejs_24 -c node --test "src/**/*.test.ts"
) || fail "opencode-plugin unit tests failed"

echo "ok: opencode-plugin package selection and unit tests"
