#!/usr/bin/env bash
# Runs in an init container of the prover node, before setup-prover-keystore.sh.
set -euo pipefail
set +x
umask 077

# Accounts carry the URL of the signer, since the default of the keystore belongs to the other roles.
publishers="[]"
for ((i = 0; i < RELAYER_PUBLISHER_COUNT; i++)); do
  private_key=$(cast wallet private-key --mnemonic "$MNEMONIC" --mnemonic-index "$((RELAYER_KEY_INDEX_START + i))")
  address=$(cast wallet address --private-key "$private_key")
  echo "Relayer publisher $i: $address"
  if [ -n "$WEB3_SIGNER_URL" ]; then
    publishers=$(jq --arg address "$address" --arg url "$WEB3_SIGNER_URL" '. + [{address: $address, remoteSignerUrl: $url}]' <<< "$publishers")
  else
    publishers=$(KEY="$private_key" jq '. + [env.KEY]' <<< "$publishers")
  fi
done

mkdir -p "$KEY_STORE_DIRECTORY"
PUBLISHERS="$publishers" jq -n --arg payee "$RELAYER_PAYEE_ADDRESS" \
  '{schemaVersion: 1, relayer: ({publisher: (env.PUBLISHERS | fromjson)} + if $payee == "" then {} else {payee: $payee} end)}' \
  > "$KEY_STORE_DIRECTORY/relayer.json"
