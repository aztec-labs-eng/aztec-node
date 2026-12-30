#!/usr/bin/env bash
# Runs before the node starts. Fails if its keystores do not have exactly the accounts in accounts.json, so that a wrong
# secret or a wrong index does not spend from another account.
set -euo pipefail
set +x

keystores="${KEY_STORE_DIRECTORY:-/shared/config/keys}"
declared_file="${1:-$(dirname "${BASH_SOURCE[0]}")/accounts.json}"

# Prints the addresses of the private keys in the JSON array in stdin, as a sorted JSON array.
get_addresses() {
  local key
  jq -r '.[]' | while read -r key; do cast wallet address --private-key "$key"; done | jq -R 'ascii_downcase' | jq -sc sort
}

actual='{}'
for role in $(jq -r 'keys[]' "$declared_file"); do
  if ! keystore=$(jq -ce --arg role "$role" '.[$role]' "$keystores/$role.json"); then
    echo "The keystore of the $role is missing in $keystores" >&2
    exit 1
  fi
  publishers=$(jq -c '.publisher' <<< "$keystore" | get_addresses)
  actual=$(jq -c --arg role "$role" --argjson keystore "$keystore" --argjson publishers "$publishers" \
    '.[$role] = ($keystore | { id, payee } | with_entries(select(.value != null) | .value |= ascii_downcase)) + { $publishers }' <<< "$actual")
done

declared=$(jq -c 'map_values(map_values(if type == "array" then map(ascii_downcase) | sort else ascii_downcase end))' "$declared_file")
if ! jq -en --argjson actual "$actual" --argjson declared "$declared" '$actual == $declared' > /dev/null; then
  echo "The keys of this node are not those of the declared accounts, so it does not start." >&2
  echo "Declared: $declared" >&2
  echo "Actual:   $actual" >&2
  exit 1
fi
echo "The keys of this node are those of the declared accounts"
