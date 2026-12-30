#!/usr/bin/env bash
# Runs in an init container, since the node of operator A never has the mnemonic. Fails if the payee is not an account of
# that mnemonic, because nobody could get back what the relayer earns.
set -euo pipefail
set +x

declared=$(jq -er '.relayer.payee | ascii_downcase' "$(dirname "${BASH_SOURCE[0]}")/accounts.json")
derived=$(cast wallet address --mnemonic "$MNEMONIC" --mnemonic-index "$PAYEE_KEY_INDEX")
if [ "${derived,,}" != "$declared" ]; then
  echo "The payee $declared is not of the mnemonic of this operator, where account $PAYEE_KEY_INDEX is $derived" >&2
  exit 1
fi
echo "The payee is of the mnemonic of this operator"
