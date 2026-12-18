# Functions to change the pinned artifacts of the standard contracts. They run from noir-projects/noir-contracts, and
# return 1 without having changed anything if they cannot do what they are asked.

DEPRECATED_STANDARD_ARTIFACTS=../../yarn-project/standard-contracts/artifacts-deprecated
# The version of a pinned artifact that no stable release has shipped. The others are named after the first that did.
UNSTABLE_VERSION=unstable

# Prints the name of the artifact of each given standard contract, such as HandshakeRegistry, one per line.
function get_standard_artifacts {
  local contract contracts
  contracts=$(jq -r 'keys | map(sub(".*-"; "")) | join(", ")' standard_contracts.json)
  if [ "$#" -eq 0 ]; then
    echo "Name the standard contracts to pin: $contracts" >&2
    return 1
  fi
  for contract in "$@"; do
    if ! jq -er --arg contract "$contract" 'keys[] | select(sub(".*-"; "") == $contract)' standard_contracts.json; then
      echo "$contract is not a standard contract. They are: $contracts" >&2
      return 1
    fi
  done
}

# Prints an artifact without the parts that its contract's address does not depend on.
function get_addressed_parts {
  jq -S 'del(.file_map, .noir_version, .aztec_version, .functions[].debug_symbols)' "$1"
}

# Replaces the given pinned artifacts with the ones in target/, which become the unstable version of their contracts,
# and keeps the rest as they are. If a stable release shipped the version being replaced, it is kept as deprecated,
# because contracts compiled with that release still call it. If it was unstable, nothing is kept of it. An artifact
# that has not changed stays pinned.
function replace_pinned_artifacts {
  local artifact version deprecated unpacked target
  local replaced=()
  unpacked=$(mktemp -d)
  # shellcheck disable=SC2064
  trap "rm -rf '$unpacked'; trap - RETURN" RETURN
  if [ -f pinned-standard-contracts.tar.gz ]; then
    tar xzf pinned-standard-contracts.tar.gz -C "$unpacked" || return 1
  fi

  local -A deprecate=()
  for artifact in $(printf '%s\n' "$@" | sort -u); do
    if [ ! -f "target/$artifact.json" ]; then
      echo "Missing artifact target/$artifact.json." >&2
      return 1
    fi
    if [ -f "$unpacked/$artifact.json" ]; then
      if cmp -s <(get_addressed_parts "$unpacked/$artifact.json") <(get_addressed_parts "target/$artifact.json"); then
        echo "$artifact has not changed, so it stays pinned." >&2
        continue
      fi
      version=$(jq -r --arg artifact "$artifact" '.[$artifact]' standard_contracts.json)
      if [ "$version" != "$UNSTABLE_VERSION" ]; then
        deprecated="$DEPRECATED_STANDARD_ARTIFACTS/${artifact##*-}-$version.json"
        if [ -e "$deprecated" ]; then
          echo "$deprecated already exists." >&2
          return 1
        fi
        deprecate[$artifact]=$deprecated
      fi
    fi
    replaced+=("$artifact")
  done
  [ "${#replaced[@]}" -eq 0 ] && return

  for artifact in $(jq -r 'keys[]' standard_contracts.json); do
    if [ ! -f "$unpacked/$artifact.json" ] && [[ " ${replaced[*]} " != *" $artifact "* ]]; then
      echo "$artifact has never been pinned, so it has to be pinned too." >&2
      return 1
    fi
  done

  # Each output is written to $unpacked first, and maps the file it replaces to where it was written.
  local -A outputs=()
  cp standard_contracts.json "$unpacked/versions" || return 1
  for artifact in "${replaced[@]}"; do
    if [ -n "${deprecate[$artifact]:-}" ]; then
      jq -cj '.file_map = {} | .functions[].debug_symbols = ""' "$unpacked/$artifact.json" \
        > "$unpacked/$artifact.deprecated" || return 1
      outputs[${deprecate[$artifact]}]="$unpacked/$artifact.deprecated"
    fi
    cp "target/$artifact.json" "$unpacked/$artifact.json" || return 1
    jq --arg artifact "$artifact" --arg version "$UNSTABLE_VERSION" '.[$artifact] = $version' \
      "$unpacked/versions" > "$unpacked/versions.next" || return 1
    mv "$unpacked/versions.next" "$unpacked/versions" || return 1
  done
  outputs[standard_contracts.json]="$unpacked/versions"
  tar czf "$unpacked/pinned.tar.gz" -C "$unpacked" $(jq -r 'keys_unsorted[] + ".json"' "$unpacked/versions") || return 1
  outputs[pinned-standard-contracts.tar.gz]="$unpacked/pinned.tar.gz"

  # Copies every output next to the file it replaces before renaming any of them, so that a failed write leaves every
  # file as it was.
  [ "${#deprecate[@]}" -gt 0 ] && { mkdir -p "$DEPRECATED_STANDARD_ARTIFACTS" || return 1; }
  for target in "${!outputs[@]}"; do
    if ! cp "${outputs[$target]}" "$target.next"; then
      for target in "${!outputs[@]}"; do
        rm -f "$target.next"
      done
      return 1
    fi
  done
  for target in "${!outputs[@]}"; do
    mv -f "$target.next" "$target" || return 1
  done

  for artifact in "${replaced[@]}"; do
    if [ -n "${deprecate[$artifact]:-}" ]; then
      echo "Kept the previous version as deprecated, in ${deprecate[$artifact]}." >&2
    fi
    echo "Pinned a new version of $artifact." >&2
  done
}
