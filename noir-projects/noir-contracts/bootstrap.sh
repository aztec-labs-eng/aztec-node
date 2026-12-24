#!/usr/bin/env bash
#
# Some notes if you have to work on this script.
# - First of all, I'm sorry (edit: not sorry). It's a beautiful script but it's no fun to debug. I got carried away.
# - You can enable BUILD_SYSTEM_DEBUG=1 but the output is quite verbose that it's not much use by default.
# - This flag however, isn't carried into exported functions. You need to do "set -x" in those functions manually.
# - You can call ./bootstrap.sh compile <contract names> to compile and process select contracts.
# - You can disable further parallelism by setting passing 1 as arg to 'parallelize' and with PARALLELISM=1.
# - The exported functions called by parallel must enable their own flags at the start e.g. set -euo pipefail
# - The exported functions are using stdin/stdout, so be very careful about what's printed where.
# - The exported functions need to have external variables they require, to have been exported first.
# - You can't export bash arrays or maps to be used by external functions, only strings.
# - If you want to echo something, send it to stderr e.g. echo_stderr "My debug"
# - If you call another script, be sure it also doesn't output something you don't want.
# - Local assignments with sub-shells don't propagate errors e.g. local capture=$(false). Declare locals separately.
# - Just ask me (charlie) for guidance if you're suffering.
# - I remain convinced we don't need node for these kinds of things, and we can be more performant/expressive with bash.
# - We could perhaps make it less tricky to work with by leveraging more tempfiles and less stdin/stdout.
"$(git rev-parse --show-toplevel)/bootstrap.sh" init || exit 1
source $(git rev-parse --show-toplevel)/ci3/source_bootstrap

# entrypoint for docs
if [ -n "${DOCS_WORKING_DIR:-}" ]; then
  cd "$DOCS_WORKING_DIR"
fi

export RAYON_NUM_THREADS=${RAYON_NUM_THREADS:-16}
export HARDWARE_CONCURRENCY=${HARDWARE_CONCURRENCY:-16}
export PLATFORM_TAG=any

ROOT=$(git rev-parse --show-toplevel)
export BB=${BB:-"$ROOT/labs-aztec-toolchain/bin/bb"}
export NARGO=${NARGO:-"$ROOT/labs-aztec-toolchain/bin/nargo"}
AZTEC_TOOLCHAIN_HASH=${AZTEC_TOOLCHAIN_HASH:-$($ROOT/labs-aztec-toolchain/bootstrap.sh hash)}
export AZTEC_TOOLCHAIN_HASH
AZTEC_NR_HASH=${AZTEC_NR_HASH:-$($ROOT/noir-projects/aztec-nr/bootstrap.sh hash)}
export AZTEC_NR_HASH
# Below the Linux ephemeral range (32768-60999) to reduce accidental port conflicts.
DEFAULT_TXE_PORT=14730

# Set common flags for parallel.
export PARALLEL_FLAGS="-j${PARALLELISM:-16} --halt now,fail=1 --memsuspend $(memsuspend_limit)"

# Prints a cache pattern for the folder of a package, and for each package of this workspace that it depends on.
function get_source_patterns {
  local -a pending=("$(realpath "$1")")
  local -A seen
  local dir dependency
  while [ "${#pending[@]}" -gt 0 ]; do
    dir=${pending[0]}
    pending=("${pending[@]:1}")
    [ -n "${seen[$dir]:-}" ] && continue
    seen[$dir]=1
    echo "^noir-projects/noir-contracts/$(realpath --relative-to=. "$dir")/"
    for dependency in $(grep -oP '\bpath = "\K[^"]+' "$dir/Nargo.toml" || true); do
      dependency=$(realpath "$dir/$dependency")
      if [[ "$dependency" == "$PWD/"* ]]; then
        pending+=("$dependency")
      fi
    done
  done
}
export -f get_source_patterns

# Compute hash for a given contract.
# $1 is the contract name, $2 is the folder name (e.g. "contracts" or "examples")
function get_contract_hash {
  local contract_path=$(get_contract_path "$1" "$2")

  # aztec-nr's hash will include the Nargo.toml and therefore the pinned noir-protocol-circuit
  # in the "aztec" subdirectory (as long as it's pinned to a version and not a path).
  if [ "$2" = "examples" ]; then
    # Called from docs
    hash_str \
      $AZTEC_TOOLCHAIN_HASH \
      $AZTEC_NR_HASH \
      $(cache_content_hash \
        "^docs/examples/$contract_path/")
  else
    # Called from noir-contracts
    hash_str \
      $AZTEC_TOOLCHAIN_HASH \
      $AZTEC_NR_HASH \
      $(cache_content_hash $(get_source_patterns "$2/$contract_path"))
  fi
}
export -f get_contract_hash

# Extract contract path from Nargo.toml based on argument
# Handle both formats: full path relative to contracts/ or just contract name
# E.g. for both "ecdsa_k_account_contract" and "account/ecdsa_k_account_contractor" returns
# "account/ecdsa_k_account_contractor"
#
# $1 is the contract input, $2 is the folder name (e.g. "contracts" or "examples")
# This is done to ensure that both paths can be provided as inputs to the script.
function get_contract_path {
  local input=$1
  local folder_name=$2
  local contract_path
  if [[ $input == *"/"* ]]; then
    # Full path provided (e.g. account/ecdsa_k_account_contract)
    contract_path=$input
  else
    # Just contract name provided (e.g. ecdsa_k_account_contract)
    contract_path=$(grep -oP "(?<=$folder_name/)[^\"]+/$input" Nargo.toml)
    if [ -z "$contract_path" ]; then
      echo "Contract $input not found in Nargo.toml" >&2
      exit 1
    fi
  fi
  echo "$contract_path"
}
export -f get_contract_path

# Stamps "dev" (DEV_VERSION) as the artifact's aztec_version - that is the expected version of a locally checked out
# monorepo. The real release version is applied at publish time by whichever path owns it:
# ci3/release_prep_package_json for npm packages, release-image/Dockerfile for the docker image.
function stamp_dev_aztec_version {
  local json_path=$1
  local tmp=$(mktemp)
  jq '.aztec_version = "dev"' "$json_path" > "$tmp"
  cat "$tmp" > "$json_path"
  rm "$tmp"
}
export -f stamp_dev_aztec_version

# This compiles a noir contract, transpiles public functions, strips internal prefixes,
# and generates verification keys for private functions via 'bb aztec_process'.
# $1 is the input package name, $2 is the folder name (e.g. "contracts" or "examples")
# On exit its fully processed json artifact is in the target dir.
# The function is exported and called by a sub-shell in parallel, so we must "set -eu" etc..
function compile {
  set -euo pipefail

  local contract_path=$(get_contract_path "$1" "$2")
  local contract=$(grep -oP '(?<=^name = ")[^"]+' "$2/$contract_path/Nargo.toml")
  # Calculate filename because nargo...
  local contract_name=$(cat $2/$contract_path/src/main.nr | awk '/^contract / { print $2 } /^pub contract / { print $3 }')
  local filename="$contract-$contract_name.json"
  local json_path="./target/$filename"
  local contract_hash=$(get_contract_hash $1 $2)
  if ! cache_download contract-$contract_hash.tar.gz; then
    # Aztec private app circuits intentionally defer validation of some oracle outputs (including
    # note-read requests) to the private kernels. Noir's local underconstrained and Brillig coverage
    # checks cannot see those downstream constraints. Every other diagnostic is an error:
    # the fixed PrivateCircuitPublicInputs ABI carries constant fields, and the entrypoint the
    # aztec-nr macro generates silences that one lint with #[allow(constant_return)].
    $NARGO compile \
      --package $contract \
      --inliner-aggressiveness 0 \
      --skip-underconstrained-check \
      --skip-brillig-constraints-check \
      --deny-warnings
    $BB aztec_process -i $json_path
    cache_upload contract-$contract_hash.tar.gz $json_path
  fi
  # Stamp the version after the cache block so the field is always present, whether the artifact came from a fresh
  # compile or a cache hit.
  stamp_dev_aztec_version "$json_path"
}
export -f compile

# If given an argument, it's the contract to compile.
# Otherwise parse out all relevant contracts from the root Nargo.toml and process them in parallel.
function build {
  echo_stderr "Compiling contracts (toolchain hash: $AZTEC_TOOLCHAIN_HASH)..."
  local folder_name
  if [ -n "${DOCS_WORKING_DIR:-}" ]; then
    folder_name="examples"
  else
    folder_name="contracts"
    # test_token_contract is generated from canonical app/token_contract. Locally, regenerate it in
    # place so an edited Token is reflected in TestToken-based tests before you commit (the precommit
    # hook also regenerates it on commit). In CI we verify instead of regenerate: the committed copy
    # must already be in sync, and a CI build must not modify checked-in files. See gen_test_token.sh.
    if [ "$CI" -eq 1 ]; then
      ./scripts/gen_test_token.sh --check
    else
      ./scripts/gen_test_token.sh
    fi
  fi

  if [ "$#" -eq 0 ]; then
    rm -rf target
    mkdir -p target
    local member contracts=""
    for member in $(grep -oP "(?<=$folder_name/)[^\"]+" Nargo.toml); do
      # The workspace also has libraries, which have no artifact.
      if grep -q '^type = "contract"' "$folder_name/$member/Nargo.toml"; then
        contracts+="$member"$'\n'
      fi
    done

    # If a pinned standard-contracts archive is present, extract it into target/ and skip
    # recompilation of those contracts. The archive pins the canonical standard-contract
    # artifacts so their deterministic addresses can never silently drift; when it is absent,
    # everything compiles fresh.
    if [ -f pinned-standard-contracts.tar.gz ]; then
      echo_stderr "Using pinned-standard-contracts.tar.gz for pinned standard contracts."
      tar xzf pinned-standard-contracts.tar.gz -C target
      contracts=$(echo "$contracts" | grep -vE "^standard/")
    fi
  else
    local contracts="$@"
  fi
  set +e
  parallel $PARALLEL_FLAGS --joblog joblog.txt -v --line-buffer --tag compile {} $folder_name ::: ${contracts[@]}
  code=$?
  cat joblog.txt
  return $code
}

function test_cmds {
  local txe_port=${1:-$DEFAULT_TXE_PORT}
  local folder_name
  if [ -n "${DOCS_WORKING_DIR:-}" ]; then
    folder_name="examples"
  else
    folder_name="contracts"
  fi

  # Tests run against the TXE server, so inject that dependency: key on the TXE entry point's
  # dependency closure (computed by yarn-project's build) rather than the whole yarn-project
  # hash, so unrelated yarn-project changes don't invalidate contract tests. The scripts that select
  # and run each chunk's tests are inputs too.
  local txe_hash scripts_hash
  txe_hash=$($ROOT/yarn-project/bootstrap.sh require_dep_hash txe/src/bin/index.ts)
  scripts_hash=$(cache_content_hash "^noir-projects/scripts/")
  function get_contract_hash_for_testing {
    hash_str $txe_hash $scripts_hash $(get_contract_hash "$1" "$2")
  }

  # Test bb aztec_process command
  echo "$AZTEC_TOOLCHAIN_HASH noir-projects/noir-contracts/scripts/test_aztec_process.sh"

  # Test the functions that pin the standard contracts
  if [ -z "${DOCS_WORKING_DIR:-}" ]; then
    local pin_scripts_hash
    pin_scripts_hash=$(cache_content_hash "^noir-projects/noir-contracts/scripts/pinned_standard_contracts")
    echo "$pin_scripts_hash noir-projects/noir-contracts/scripts/pinned_standard_contracts.test.sh"
  fi

  # Chunks spread over the NUM_TXES TXEs on consecutive ports from $txe_port.
  local -A cache
  $NARGO test --list-tests --silence-warnings | $ROOT/noir-projects/scripts/test_chunks.sh |
    while read -r package kind chunk; do
      [ -z "${cache[$package]:-}" ] && cache[$package]=$(get_contract_hash_for_testing $package $folder_name)
      echo "${cache[$package]} noir-projects/scripts/run_test_chunk.sh noir-contracts $package $kind $chunk" \
        "$txe_port ${NUM_TXES:-1}"
    done
}

function start_txe {
  local txe_port=$1
  trap 'kill $(jobs -p) &>/dev/null || true' EXIT

  check_port "$txe_port" || echo "WARNING: port $txe_port is in use, TXE may fail to start"
  (cd $root/yarn-project/txe && UV_THREADPOOL_SIZE=8 LOG_LEVEL=silent TXE_PORT=$txe_port yarn start) >/dev/null &

  echo "Waiting for TXE to start..."
  local j=0
  while ! nc -z 127.0.0.1 "$txe_port" &>/dev/null; do
    if [ $j == 60 ]; then
      echo "TXE failed to start on port $txe_port after 60s." >&2
      check_port "$txe_port"
      exit 1
    fi
    sleep 1
    j=$((j+1))
  done

  export NARGO_FOREIGN_CALL_TIMEOUT=300000
}

function test {
  local txe_port=$DEFAULT_TXE_PORT
  start_txe "$txe_port"
  NUM_TXES=1 test_cmds "$txe_port" | filter_test_cmds | parallelize
}

function test-package {
  if [ "$#" -ne 1 ]; then
    echo_stderr "Usage: ./bootstrap.sh test-package <package>"
    return 1
  fi

  local package=$1
  local txe_port=$DEFAULT_TXE_PORT
  start_txe "$txe_port"

  $NARGO test \
    --silence-warnings \
    --skip-brillig-constraints-check \
    --oracle-resolver "http://127.0.0.1:$txe_port" \
    --package "$package"
}

function test-one {
  if [ "$#" -ne 2 ]; then
    echo_stderr "Usage: ./bootstrap.sh test-one <package> <exact_test_name>"
    return 1
  fi

  local package=$1
  local test_name=$2
  local txe_port=$DEFAULT_TXE_PORT
  start_txe "$txe_port"

  $root/noir-projects/scripts/run_test.sh noir-contracts "$package" "$test_name" "$txe_port"
}

function format {
  $NARGO fmt
}

function bench_cmds {
  # Size every compiled contract artifact (total JSON size + public bytecode size). Reads the
  # artifacts produced by `build`, so it runs after the contracts are compiled. Keyed on the noir/bb
  # toolchain plus the contract sources (the same inputs as get_contract_hash, but covering all
  # contracts) so it re-runs whenever any artifact could change. Skipped in the docs/examples flow.
  [ -n "${DOCS_WORKING_DIR:-}" ] && return
  local hash=$(hash_str \
    $AZTEC_TOOLCHAIN_HASH \
    $(cache_content_hash \
      "^noir-projects/noir-contracts/" \
      "^noir-projects/aztec-nr/" \
      "^noir-projects/noir-contracts/scripts/bench_artifact_sizes.sh"))
  echo "$hash noir-projects/noir-contracts/scripts/bench_artifact_sizes.sh"
}

# Compiles the given standard contracts (e.g. HandshakeRegistry) from the current sources and replaces their artifacts
# in pinned-standard-contracts.tar.gz, leaving those of the other standard contracts as they are.
#
# WARNING: a contract whose artifact changes moves to a new address, so contracts compiled from then on call it there.
# See README.md#pinned-standard-contracts.
function pin-standard-build {
  source ./scripts/pinned_standard_contracts.sh
  local artifacts
  artifacts=$(get_standard_artifacts "$@") || return 1
  build $(sed 's/-.*//' <<< "$artifacts") || { echo_stderr "Build failed, so nothing was pinned."; return 1; }
  replace_pinned_artifacts $artifacts
}

case "$cmd" in
  "clean-keys")
    for artifact in target/*.json; do
      echo_stderr "Scrubbing vk from $artifact..."
      jq '.functions |= map(del(.verification_key))' "$artifact" > "${artifact}.tmp"
      mv "${artifact}.tmp" "$artifact"
    done
    ;;
  "")
    build
    ;;
  "compile")
    VERBOSE=${VERBOSE:-1} build "$@"
    ;;
  "pin-standard-build")
    pin-standard-build "$@"
    ;;
  "hash")
    hash_str $AZTEC_TOOLCHAIN_HASH $AZTEC_NR_HASH $(cache_content_hash "^noir-projects/noir-contracts/")
    ;;
  *)
    default_cmd_handler "$@"
    ;;
esac
