#!/usr/bin/env bash
# Tests for pinned_standard_contracts.sh. Run: noir-projects/noir-contracts/scripts/pinned_standard_contracts.test.sh
set -euo pipefail

source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/pinned_standard_contracts.sh"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT

passed=0
failed=0

function check {
  local description=$1 expected=$2 actual=$3
  if [ "$actual" == "$expected" ]; then
    echo "  ok: $description"
    ((++passed))
  else
    echo "  FAIL: $description"
    diff <(echo "$expected") <(echo "$actual") | sed 's/^/    /' || true
    ((++failed))
  fi
}

# Writes an artifact whose bytecode and debug information are the given ones, with the debug information where nargo
# puts it: the files in the artifact, and the symbols in each function.
function write_artifact {
  echo "{\"noir_version\":\"1\",\"name\":\"${1##*-}\",\"functions\":[{\"bytecode\":\"$2\",\"debug_symbols\":\"$3\"}],\"file_map\":{\"1\":\"$3\"}}"
}

# Starts a test in a copy of the directory layout with two pinned contracts: a_contract-A, which 6.0.0 shipped, and
# b_contract-B, which is unstable.
function setup {
  rm -rf "$root/repo"
  mkdir -p "$root/repo/noir-projects/noir-contracts/target" \
    "$root/repo/yarn-project/standard-contracts/artifacts-deprecated"
  cd "$root/repo/noir-projects/noir-contracts"
  echo '{"a_contract-A":"6.0.0","b_contract-B":"unstable"}' > standard_contracts.json
  write_artifact a_contract-A a1 debug > target/a_contract-A.json
  write_artifact b_contract-B b1 debug > target/b_contract-B.json
  tar czf pinned-standard-contracts.tar.gz -C target a_contract-A.json b_contract-B.json
}

function pinned {
  tar xzOf pinned-standard-contracts.tar.gz "$1.json"
}

function versions {
  jq -c . standard_contracts.json
}

function deprecated_files {
  ls "$DEPRECATED_STANDARD_ARTIFACTS"
}

# Prints everything that pinning can change.
function state {
  pinned a_contract-A
  pinned b_contract-B
  versions
  deprecated_files
}

# Runs a command that has to fail, and prints its error.
function error_of {
  local output
  if output=$("$@" 2>&1 >/dev/null); then
    echo "did not fail"
  else
    echo "$output"
  fi
}

echo "get_standard_artifacts"
setup
check "prints the artifact of each contract" $'b_contract-B\na_contract-A' "$(get_standard_artifacts B A)"
check "fails if given no contract" "Name the standard contracts to pin: A, B" "$(error_of get_standard_artifacts)"
check "fails if a contract is not a standard one" "C is not a standard contract. They are: A, B" \
  "$(error_of get_standard_artifacts A C)"
check "does not accept a package name for a contract" "a_contract is not a standard contract. They are: A, B" \
  "$(error_of get_standard_artifacts a_contract)"

echo "replace_pinned_artifacts, for a version that a stable release shipped"
setup
write_artifact a_contract-A a2 debug > target/a_contract-A.json
write_artifact b_contract-B b2 debug > target/b_contract-B.json
replace_pinned_artifacts a_contract-A 2>/dev/null
check "pins the new artifact" "$(write_artifact a_contract-A a2 debug)" "$(pinned a_contract-A)"
check "records it as the unstable version" '{"a_contract-A":"unstable","b_contract-B":"unstable"}' "$(versions)"
check "keeps the previous one as deprecated, without its debug information" \
  '{"noir_version":"1","name":"A","functions":[{"bytecode":"a1","debug_symbols":""}],"file_map":{}}' \
  "$(cat "$DEPRECATED_STANDARD_ARTIFACTS/A-6.0.0.json")"
check "leaves a contract it was not given as it was" "$(write_artifact b_contract-B b1 debug)" "$(pinned b_contract-B)"
write_artifact a_contract-A a3 debug > target/a_contract-A.json
replace_pinned_artifacts a_contract-A 2>/dev/null
check "replaces that new version in turn" "$(write_artifact a_contract-A a3 debug)" "$(pinned a_contract-A)"
check "keeps only the version that was released" "A-6.0.0.json" "$(deprecated_files)"

setup
rmdir "$DEPRECATED_STANDARD_ARTIFACTS"
write_artifact a_contract-A a2 debug > target/a_contract-A.json
replace_pinned_artifacts a_contract-A 2>/dev/null || true
check "deprecates the first version when the directory does not exist yet" "A-6.0.0.json" "$(deprecated_files 2>/dev/null)"

echo "replace_pinned_artifacts, for an unstable version"
setup
write_artifact b_contract-B b2 debug > target/b_contract-B.json
replace_pinned_artifacts b_contract-B 2>/dev/null
check "pins the new artifact" "$(write_artifact b_contract-B b2 debug)" "$(pinned b_contract-B)"
check "deprecates nothing" "" "$(deprecated_files)"
check "leaves the recorded versions as they were" '{"a_contract-A":"6.0.0","b_contract-B":"unstable"}' "$(versions)"

echo "replace_pinned_artifacts, for several contracts"
setup
write_artifact a_contract-A a2 debug > target/a_contract-A.json
write_artifact b_contract-B b2 debug > target/b_contract-B.json
replace_pinned_artifacts a_contract-A b_contract-B 2>/dev/null
check "pins and deprecates each one" \
  "$(write_artifact a_contract-A a2 debug; write_artifact b_contract-B b2 debug; \
    echo '{"a_contract-A":"unstable","b_contract-B":"unstable"}'; echo A-6.0.0.json)" "$(state)"

setup
write_artifact a_contract-A a2 debug > target/a_contract-A.json
replace_pinned_artifacts a_contract-A a_contract-A 2>/dev/null
check "deprecates the previous version of a contract given twice" "a1" \
  "$(jq -r '.functions[0].bytecode' "$DEPRECATED_STANDARD_ARTIFACTS/A-6.0.0.json")"

echo "replace_pinned_artifacts, for an artifact that has not changed"
setup
before=$(state)
write_artifact a_contract-A a1 "other debug" > target/a_contract-A.json
replace_pinned_artifacts a_contract-A 2>/dev/null
check "changes nothing when only debug information differs" "$before" "$(state)"

echo "replace_pinned_artifacts, for a new standard contract"
setup
echo '{"a_contract-A":"6.0.0","b_contract-B":"unstable","c_contract-C":"unstable"}' > standard_contracts.json
write_artifact c_contract-C c1 debug > target/c_contract-C.json
replace_pinned_artifacts c_contract-C 2>/dev/null
check "pins it" "$(write_artifact c_contract-C c1 debug)" "$(pinned c_contract-C)"
check "deprecates nothing" "" "$(deprecated_files)"

echo "replace_pinned_artifacts, when it cannot pin"
setup
before=$(state)
write_artifact a_contract-A a2 debug > target/a_contract-A.json
rm target/b_contract-B.json
check "fails if an artifact was not compiled" "Missing artifact target/b_contract-B.json." \
  "$(error_of replace_pinned_artifacts a_contract-A b_contract-B)"
check "changes nothing" "$before" "$(state)"
setup
write_artifact a_contract-A a2 debug > target/a_contract-A.json
echo other > "$DEPRECATED_STANDARD_ARTIFACTS/A-6.0.0.json"
before=$(state)
check "fails if the release already has a deprecated version" "$DEPRECATED_STANDARD_ARTIFACTS/A-6.0.0.json already exists." \
  "$(error_of replace_pinned_artifacts a_contract-A)"
check "changes nothing" "$before" "$(state)"
check "keeps the deprecated version" "other" "$(cat "$DEPRECATED_STANDARD_ARTIFACTS/A-6.0.0.json")"
setup
write_artifact a_contract-A a2 debug > target/a_contract-A.json
echo '{"a_contract-A":"6.0.0","b_contract-B":"unstable","c_contract-C":"unstable"}' > standard_contracts.json
check "fails if a contract it was not given has never been pinned" \
  "c_contract-C has never been pinned, so it has to be pinned too." "$(error_of replace_pinned_artifacts a_contract-A)"
check "deprecates nothing" "" "$(deprecated_files)"
setup
write_artifact a_contract-A a2 debug > target/a_contract-A.json
before=$(state)
ln -s "$root/missing/pinned.tar.gz" pinned-standard-contracts.tar.gz.next
check "fails if an output cannot be written" "failed" \
  "$(replace_pinned_artifacts a_contract-A 2>/dev/null && echo "did not fail" || echo failed)"
check "changes nothing" "$before" "$(state)"
check "leaves no partly written output" "" "$(find . "$DEPRECATED_STANDARD_ARTIFACTS" -name '*.next')"

echo "$passed passed, $failed failed"
[ "$failed" -eq 0 ]
