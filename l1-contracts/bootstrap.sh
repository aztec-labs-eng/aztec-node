#!/usr/bin/env bash
"$(git rev-parse --show-toplevel)/bootstrap.sh" init || exit 1
source $(git rev-parse --show-toplevel)/ci3/source_bootstrap

# The hash covers yarn.lock, which pins the l1-artifacts package that the contracts compile against, and the image that
# pins forge.
export hash=$(cache_content_hash .rebuild_patterns)

l1_artifacts=../yarn-project/node_modules/@aztec-foundation/l1-artifacts

function foundry_setting {
  sed -nE "s/^($1) = [\"'](\.\/solc-)?([^\"']+)[\"'].*/\3/p" "$2" | head -n1
}

# The Solidity dependencies come from the l1-artifacts package that yarn-project pins and installs.
function check_l1_artifacts {
  local pinned installed
  pinned=$(jq -r '.resolutions["@aztec-foundation/l1-artifacts"]' ../yarn-project/package.json)
  installed=$(jq -r .version $l1_artifacts/package.json 2>/dev/null || echo none)
  # A checkout linked in place of the package (portal:) has no version to compare.
  if [ "$installed" == none ] || [[ "$pinned" != portal:* && "$installed" != "$pinned" ]]; then
    echo_stderr "ERROR: l1-contracts needs @aztec-foundation/l1-artifacts $pinned, but found $installed." \
      "Run 'yarn-project/bootstrap.sh install_deps' first."
    exit 1
  fi

  local setting ours theirs
  for setting in 'solc|solc_version' evm_version; do
    ours=$(foundry_setting "$setting" foundry.toml)
    theirs=$(foundry_setting "$setting" $l1_artifacts/l1-contracts/foundry.toml)
    if [ -z "$ours" ] || [ "$ours" != "$theirs" ]; then
      echo_stderr "ERROR: ${setting#*|} is '$ours' in l1-contracts/foundry.toml, but '$theirs' in l1-artifacts $installed."
      exit 1
    fi
  done
}

function build {
  echo_header "l1-contracts build"
  check_l1_artifacts

  local artifact=l1-contracts-$hash.tar.gz
  rm -rf out cache
  if ! cache_download $artifact; then
    denoise "forge build"
    cache_upload $artifact out
  fi
}

function test_cmds {
  local test_hash=$(hash_str $hash $(cache_content_hash '^yarn-project/relay-lib/fixtures/'))
  local solhint=../yarn-project/node_modules/.bin/solhint
  # Forge compiles again when the checkout path or the file times change. These commands run in parallel, and with the
  # build of yarn-project, which reads out/. So each one that compiles has its own output.
  echo "$test_hash cd l1-contracts && forge fmt --check"
  echo "$test_hash cd l1-contracts && $solhint --disc --config .solhint.json 'src/**/*.sol'"
  echo "$test_hash cd l1-contracts && forge build --sizes src --out cache/sizes/out --cache-path cache/sizes"
  echo "$test_hash cd l1-contracts && forge test --out cache/test/out --cache-path cache/test"
  echo "$test_hash cd l1-contracts && FOUNDRY_PROFILE=amsterdam forge test"
}

function test {
  echo_header "l1-contracts test"
  test_cmds | filter_test_cmds | parallelize
}

case "$cmd" in
  "")
    build
    ;;
  "hash")
    echo $hash
    ;;
  *)
    default_cmd_handler "$@"
    ;;
esac
