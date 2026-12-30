#!/usr/bin/env bash
set -euo pipefail

# Renders the prover chart with the relayer and with the Oxide sidecar, and checks what it accepts and rejects, run as:
#
#   spartan/scripts/prover_relayer_chart.test.sh            # check
#   spartan/scripts/prover_relayer_chart.test.sh --update   # write the fixture again after a change to the chart
#
# The fixture has the environment and the keystores that the prover node gets. A unit test of the aztec-node package
# reads it with the config code of the node, so that the chart cannot render options that the node rejects.

spartan="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fixture="$spartan/../yarn-project/aztec-node/fixtures/prover-relayer-chart.json"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

failures=0
ok() { echo "ok   - $1"; }
not_ok() {
  echo "FAIL - $1" >&2
  failures=$((failures + 1))
}

# What a network sets without a relayer. The mnemonic is the public one of the development tools.
cat > "$work/base.yaml" <<'YAML'
global:
  aztecImage: { tag: test }
  l1ExecutionUrls: ["http://l1.invalid"]
node:
  persistence: { enabled: true }
  statefulSet:
    volumeClaimTemplates:
      - metadata: { name: data }
        spec: { accessModes: [ReadWriteOnce], resources: { requests: { storage: 1Gi } } }
  node:
    env: { KEY_INDEX_START: "7999", PUBLISHER_KEY_INDEX_START: "8000", PUBLISHERS_PER_PROVER: "2" }
    secret:
      mnemonic: "test test test test test test test test test test test junk"
YAML

cat > "$work/scheduler.yaml" <<'YAML'
node:
  node:
    relayer:
      mode: both
      vaultAddress: "0x1111111111111111111111111111111111111111"
      payeeAddress: "0x2222222222222222222222222222222222222222"
      executionRoute: public
      minProfitWei: "1000"
      publisherKeyIndexStart: 9000
      publisherCount: 2
      partialProofs: { minProfitWei: "2000" }
YAML

# The least that a relayer needs, as in the minimal configurations of the guide for operators.
cat > "$work/minimal.yaml" <<'YAML'
node:
  node:
    relayer:
      mode: both
      vaultAddress: "0x1111111111111111111111111111111111111111"
      payeeAddress: "0x2222222222222222222222222222222222222222"
      publisherKeyIndexStart: 9000
      publisherCount: 2
YAML

# The mnemonic in a Secret that the chart does not make.
cat > "$work/existing-secret.yaml" <<'YAML'
node:
  node:
    envFrom: { secrets: [{ name: prover-keys }] }
    secret: { envEnabled: false, mnemonic: null, mnemonicSecretName: prover-keys }
YAML

# A prover whose tips a relayer in another node collects.
cat > "$work/vault.yaml" <<'YAML'
node:
  node:
    relayer:
      vaultAddress: "0x1111111111111111111111111111111111111111"
YAML

cat > "$work/sidecar.yaml" <<'YAML'
node:
  node:
    oxideSidecar:
      enabled: true
      image: "oxide:test"
      manifestUrl: "http://manifest.invalid"
      portal: "0x5555555555555555555555555555555555555555"
      proofSubmissionTarget: "0x4444444444444444444444444444444444444444"
      provingCostPerCheckpoint: "0"
      minProfit: "0"
      minProfitMarginBps: "0"
YAML

# Renders the chart to stdout. Args: names of the values files above. More values come from stdin.
render() {
  local name args=(--namespace test -f "$work/base.yaml")
  for name in "$@"; do args+=(-f "$work/$name.yaml"); done
  helm template prover "$spartan/aztec-prover-stack" "${args[@]}" -f - 2> "$work/stderr"
}

# Args: label, text that the error has to include, names of values files. More values come from stdin.
expect_failure() {
  local label="$1" expected="$2"
  shift 2
  if render "$@" > /dev/null; then
    not_ok "$label: it rendered"
  elif grep -qF -- "$expected" "$work/stderr"; then
    ok "$label"
  else
    not_ok "$label: expected an error with '$expected', got: $(grep -v 'found symbolic link' "$work/stderr")"
  fi
}

# Prints what the prover node gets from a rendered chart in stdin, as JSON.
describe_node() {
  yq -o=json -I0 '.' | jq -s '
    (map(select(.kind == "StatefulSet" and .metadata.name == "prover-node"))[0].spec.template.spec) as $pod
    | (map(select(.kind == "ConfigMap" and .metadata.name == "prover-node-env"))[0].data) as $config
    | ($pod.containers | map(select(.name == "aztec"))[0]) as $node
    | {
        initContainers: ($pod.initContainers // [] | map(.name)),
        containers: ($pod.containers | map(.name)),
        isProver: ($node.command | tostring | contains("--prover-node")),
        relayerSetup: ($pod.initContainers // [] | map(select(.name == "setup-relayer-keystore"))[0]),
        explicitEnv: ($node.env | map(select(has("value")) | { (.name): .value }) | add),
        env: ($config + ($node.env | map(select(has("value")) | { (.name): .value }) | add)),
        # The same if a Secret in envFrom has all the variables of the ConfigMap, over which it wins.
        envWithSecret: ($config + ($config | map_values("from a Secret")) + ($node.env | map(select(has("value")) | { (.name): .value }) | add))
      }'
}

# Prints the options and the keystores of the prover node, from the output of describe_node in stdin. It runs the
# scripts of the pod, with its /shared volume in a temporary directory.
get_node_inputs() {
  local node shared keystores
  node=$(cat)
  shared=$(mktemp -d "$work/shared.XXXXXX")
  export_env() { jq -r 'to_entries[] | "export \(.key)=\(.value | @sh)"'; }
  (
    export MNEMONIC="test test test test test test test test test test test junk"
    if jq -e '.relayerSetup' <<< "$node" > /dev/null; then
      eval "$(jq '.relayerSetup.env | map(select(has("value")) | { (.name): .value }) | add' <<< "$node" | export_env)"
      KEY_STORE_DIRECTORY="${KEY_STORE_DIRECTORY/#\/shared/$shared}" bash -c "$(jq -r '.relayerSetup.command[2]' <<< "$node")"
    fi
    eval "$(jq '.env | with_entries(select(.key | test("KEY_INDEX_START$|^PUBLISHERS_PER_PROVER$|^WEB3_SIGNER_URL$")))' <<< "$node" | export_env)"
    sed "s|/shared|$shared|g" "$spartan/aztec-node/scripts/setup-prover-keystore.sh" | bash
  ) > "$work/setup.log" 2>&1 || {
    cat "$work/setup.log" >&2
    return 1
  }
  keystores=$(cd "$shared/config/keys" && jq -n '[inputs | { (input_filename): . }] | add' ./*.json | jq 'with_entries(.key |= ltrimstr("./"))')
  # Only the variables of the roles in question, so that other changes to the chart do not touch the fixture.
  jq -S --argjson keystores "$keystores" '{
    isProver,
    env: (.env | with_entries(select(.key | test("^(RELAYER_|PROVER_|PUBLISHER|DATA_DIRECTORY$|WEB3_SIGNER_URL$)")) | .value |= tostring)),
    keystores: $keystores
  }' <<< "$node"
}

# Args: label, jq condition on the output of describe_node, names of values files. More values come from stdin.
expect_node() {
  local label="$1" condition="$2"
  shift 2
  if ! render "$@" > "$work/manifest.yaml"; then
    not_ok "$label: $(grep -v 'found symbolic link' "$work/stderr")"
  elif describe_node < "$work/manifest.yaml" | jq -e "$condition" > /dev/null; then
    ok "$label"
  else
    not_ok "$label: the rendered node does not satisfy $condition"
  fi
}

no_relayer='(.env | keys | any(startswith("RELAYER_") or . == "PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS") | not) and (.initContainers | index("setup-relayer-keystore") | not)'
only_vault='(.env | with_entries(select(.key | startswith("RELAYER_"))) == { RELAYER_VAULT_ADDRESS: "0x1111111111111111111111111111111111111111" }) and (.initContainers | index("setup-relayer-keystore") | not)'
no_sidecar='(.containers | index("oxide-relayer") | not) and (.initContainers | index("derive-prover-identity") | not)'

expect_node "neither is on by default" "$no_relayer and $no_sidecar" <<< '{}'
expect_node "a relayer that is off without a vault leaves nothing" "$no_relayer and $no_sidecar" \
  scheduler <<< 'node: { node: { relayer: { mode: "off", vaultAddress: null } } }'
expect_node "a relayer that is off only leaves its vault, for the proofs of the prover" \
  "$only_vault and $no_sidecar and (.env | has(\"PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS\") | not)" \
  scheduler <<< 'node: { node: { relayer: { mode: "off", env: { RELAYER_OXIDE_ENABLED: true } } } }'
expect_node "off without quotes, which YAML takes for false" "$only_vault and $no_sidecar" scheduler <<< 'node: { node: { relayer: { mode: off } } }'
expect_node "a vault without a relayer" "$only_vault and $no_sidecar" vault <<< '{}'
expect_node "a vault and its forwarder without a relayer" \
  "$only_vault and .env.PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS == \"0x3333333333333333333333333333333333333333\"" \
  vault <<< 'node: { node: { relayer: { proofForwarderAddress: "0x3333333333333333333333333333333333333333" } } }'
expect_node "the sidecar works alone" "$no_relayer and (.containers | index(\"oxide-relayer\"))" sidecar <<< '{}'
expect_node "the scheduler works alone" "$no_sidecar and .env.RELAYER_MODE == \"both\" and (.initContainers | index(\"setup-relayer-keystore\"))" scheduler <<< '{}'
for mode in execute collect; do
  expect_node "the relayer works with the sidecar in the mode $mode" \
    ".env.RELAYER_MODE == \"$mode\" and (.containers | index(\"oxide-relayer\")) and ([\"derive-prover-identity\", \"setup-relayer-keystore\"] - .initContainers == [])" \
    scheduler sidecar <<< "node: { node: { relayer: { mode: $mode } } }"
done
expect_node "a Secret cannot turn on the scheduler next to the sidecar" '.explicitEnv.RELAYER_MODE == "execute"' \
  scheduler sidecar <<< 'node: { node: { envFrom: { secrets: [{ name: relayer }] }, relayer: { mode: execute } } }'
expect_node "a Secret cannot change any setting of the relayer that the chart checks" '
  (.envWithSecret | with_entries(select(.key | test("^RELAYER_|^PROVER_NODE_RELAY_")))) == {
    RELAYER_MODE: "both",
    RELAYER_VAULT_ADDRESS: "0x1111111111111111111111111111111111111111",
    RELAYER_PAYEE_ADDRESS: "0x2222222222222222222222222222222222222222",
    RELAYER_EXECUTION_ROUTE: "public",
    RELAYER_MIN_PROFIT_WEI: "1000",
    RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI: "2000",
    RELAYER_PARTIAL_PROOFS_PROVING_TIME_S: "900",
    PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS: "0x3333333333333333333333333333333333333333"
  }' scheduler <<< 'node: { node: { envFrom: { secrets: [{ name: relayer }] }, relayer: { proofForwarderAddress: "0x3333333333333333333333333333333333333333", partialProofs: { provingTimeSeconds: 900 } } } }'
expect_node "the settings without a value are not there" '
  (.explicitEnv | keys | map(select(test("^RELAYER_|^PROVER_NODE_RELAY_")))) ==
    ["RELAYER_MODE", "RELAYER_VAULT_ADDRESS"]' \
  scheduler <<< 'node: { node: { relayer: { mode: collect, payeeAddress: null, executionRoute: null, minProfitWei: null, partialProofs: { minProfitWei: null } } } }'
expect_node "only the mode changes to stop the new work, and the other settings can stay" \
  '.env.RELAYER_MODE == "collect" and .env.RELAYER_EXECUTION_TIMING == "mempool" and .env.RELAYER_EXECUTION_ROUTE == "public"' \
  scheduler <<< 'node: { node: { relayer: { mode: collect, env: { RELAYER_EXECUTION_TIMING: mempool } } } }'
expect_node "the relayer signs where the prover does" '.relayerSetup.env | any(.name == "WEB3_SIGNER_URL" and .value == "http://signer.invalid:9000")' \
  scheduler <<< '{ global: { aztecEnv: { WEB3_SIGNER_URL: "http://signer.invalid:9000" } }, node: { node: { env: { WEB3_SIGNER_URL: null } } } }'
expect_node "the mnemonic comes from a Secret that already exists" \
  '.relayerSetup.env | any(.name == "MNEMONIC" and .valueFrom.secretKeyRef.name == "prover-keys")' scheduler existing-secret <<< '{}'

expect_failure "sidecar and scheduler" "Set oxideSidecar.enabled to false to use the scheduler of the node" scheduler sidecar <<< '{}'
expect_failure "sidecar and forwarder" "a proof forwarder would have no effect" \
  scheduler sidecar <<< 'node: { node: { relayer: { mode: execute, proofForwarderAddress: "0x3333333333333333333333333333333333333333" } } }'
expect_failure "scheduler and proof submission target" "PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS cannot be set with" \
  scheduler <<< 'node: { node: { env: { PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS: "0x4444444444444444444444444444444444444444" } } }'
expect_failure "mode that does not exist" "relayer.mode cannot be true. Set relayer.mode to off, execute, prove" \
  scheduler <<< 'node: { node: { relayer: { mode: true } } }'
expect_failure "switch of an earlier version" "relayer.enabled and relayer.partialProofs.enabled do not exist any more. Set relayer.mode" \
  vault <<< 'node: { node: { relayer: { enabled: false } } }'
expect_failure "switch of the scheduler of an earlier version" "relayer.enabled and relayer.partialProofs.enabled do not exist any more. Set relayer.mode" \
  scheduler <<< 'node: { node: { relayer: { partialProofs: { enabled: true } } } }'
expect_failure "setting to record proofs that was removed" "relayer.recordProofs is not a setting" \
  scheduler <<< 'node: { node: { relayer: { recordProofs: true } } }'
expect_failure "scheduler with one prover publisher" "Set PUBLISHERS_PER_PROVER to 2 or more" \
  scheduler <<< 'node: { node: { env: { PUBLISHERS_PER_PROVER: "1" }, relayer: { publisherCount: 1 } } }'
expect_failure "scheduler that does not publish" "Set PROVER_NODE_DISABLE_PROOF_PUBLISH to false" \
  scheduler <<< 'node: { node: { env: { PROVER_NODE_DISABLE_PROOF_PUBLISH: "true" } } }'
expect_node "no minimum profits, which leaves them to the node" \
  '(.env.RELAYER_MODE == "both") and ([.env, .explicitEnv] | all(has("RELAYER_MIN_PROFIT_WEI") or has("RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI") | not))' \
  scheduler <<< 'node: { node: { relayer: { minProfitWei: null, partialProofs: { minProfitWei: null } } } }'
expect_failure "minimum profit of a partial proof that is not an amount" "relayer.partialProofs.minProfitWei requires an explicit nonnegative integer" \
  scheduler <<< 'node: { node: { relayer: { partialProofs: { minProfitWei: "-1" } } } }'
expect_failure "minimum profit of an execution that is not an amount" "relayer.minProfitWei requires an explicit nonnegative integer" \
  scheduler <<< 'node: { node: { relayer: { minProfitWei: "0.1" } } }'
expect_failure "empty minimum profit" "relayer.minProfitWei requires an explicit nonnegative integer" \
  scheduler <<< 'node: { node: { relayer: { minProfitWei: "" } } }'
expect_failure "empty vault" "relayer.vaultAddress is empty" scheduler <<< 'node: { node: { relayer: { vaultAddress: "" } } }'
expect_failure "no payee for executions" "relayer.payeeAddress is required with relayer.mode both" scheduler <<< 'node: { node: { relayer: { payeeAddress: null } } }'
expect_failure "vault that is the payee" "relayer.payeeAddress is the vault" \
  scheduler <<< 'node: { node: { relayer: { payeeAddress: "0x1111111111111111111111111111111111111111" } } }'
expect_node "no vault, which leaves it to the node" \
  '(.env.RELAYER_MODE == "both") and (.env | has("RELAYER_VAULT_ADDRESS") | not) and (.explicitEnv | has("RELAYER_VAULT_ADDRESS") | not)' \
  scheduler <<< 'node: { node: { relayer: { vaultAddress: null } } }'
expect_failure "address that is not one" "relayer.payeeAddress must be a nonzero Ethereum address" \
  scheduler <<< 'node: { node: { relayer: { payeeAddress: "0x1234" } } }'
expect_failure "vault that is not an address, with the relayer off" "relayer.vaultAddress must be a nonzero Ethereum address" \
  vault <<< 'node: { node: { relayer: { vaultAddress: "0x1234" } } }'
expect_failure "forwarder that is not an address, with the relayer off" "relayer.proofForwarderAddress must be a nonzero Ethereum address" \
  vault <<< 'node: { node: { relayer: { proofForwarderAddress: "0x0000000000000000000000000000000000000000" } } }'
expect_failure "forwarder in two places, with the relayer off" "Set relayer.proofForwarderAddress instead of PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS" \
  vault <<< 'node: { node: { env: { PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS: "0x3333333333333333333333333333333333333333" }, relayer: { proofForwarderAddress: "0x4444444444444444444444444444444444444444" } } }'
expect_failure "vault that the node would not get, with the relayer off" "need node.configMap.envEnabled" \
  vault <<< 'node: { node: { configMap: { envEnabled: false } } }'
expect_failure "accounts of the prover" "include some of the publishers of the prover, 8000 to 8001" \
  scheduler <<< 'node: { node: { relayer: { publisherKeyIndexStart: 8001 } } }'
expect_failure "account of the prover ID" "include that of the prover ID, 7999" \
  scheduler <<< 'node: { node: { relayer: { publisherKeyIndexStart: 7998 } } }'
expect_failure "protect route without a secret, on a chain without a default endpoint" "Add the name of that Secret to node.envFrom.secrets" \
  scheduler <<< '{ global: { customAztecNetwork: { l1ChainId: 31337 } }, node: { node: { relayer: { executionRoute: protect } } } }'
expect_node "protect route without a secret on Sepolia" '.env.RELAYER_EXECUTION_ROUTE == "protect"' \
  scheduler <<< '{ global: { customAztecNetwork: { l1ChainId: 11155111 } }, node: { node: { relayer: { executionRoute: protect } } } }'
for route in null '""'; do
  expect_node "no route ($route) leaves it to the node" '.env | has("RELAYER_EXECUTION_ROUTE") | not' \
    scheduler <<< "{ global: { customAztecNetwork: { l1ChainId: 1 } }, node: { node: { relayer: { executionRoute: $route } } } }"
done
expect_node "route to L1 builders on mainnet" '.env.RELAYER_EXECUTION_ROUTE == "builders"' \
  scheduler <<< '{ global: { customAztecNetwork: { l1ChainId: 1 } }, node: { node: { relayer: { executionRoute: builders } } } }'
expect_node "a Secret cannot change the route in the values" '.explicitEnv.RELAYER_EXECUTION_ROUTE == "builders"' \
  scheduler <<< 'node: { node: { envFrom: { secrets: [{ name: relayer }] }, relayer: { executionRoute: builders } } }'
for route in private ordinary none; do
  expect_failure "route of an earlier version ($route)" "relayer.executionRoute has to be one of protect, builders, public. It is protect if it is not set. To not execute requests, set relayer.mode" \
    scheduler <<< "node: { node: { relayer: { executionRoute: $route } } }"
done
expect_failure "no mnemonic" "relayer requires a mnemonic, to derive its L1 accounts" \
  scheduler <<< 'node: { node: { secret: { mnemonic: null } } }'
expect_failure "mnemonic in the values and in a Secret" "Remove one of them" \
  scheduler existing-secret <<< 'node: { node: { secret: { mnemonic: "test test test test test test test test test test test junk" } } }'
expect_failure "Secret with the mnemonic that the prover node does not get" "Add prover-keys to node.envFrom.secrets" \
  scheduler existing-secret <<< 'node: { node: { envFrom: { secrets: [] } } }'
expect_node "early executions, whose limit has a default in the node" '.env.RELAYER_EXECUTION_TIMING == "l2-block" and (.env | has("RELAYER_MAX_IN_FLIGHT_WEI") | not)' \
  scheduler <<< 'node: { node: { relayer: { env: { RELAYER_EXECUTION_TIMING: "l2-block" } } } }'
expect_node "early executions with another limit" '.env.RELAYER_EXECUTION_TIMING == "l2-block" and .env.RELAYER_MAX_IN_FLIGHT_WEI == "1000"' \
  scheduler <<< 'node: { node: { relayer: { env: { RELAYER_EXECUTION_TIMING: "l2-block", RELAYER_MAX_IN_FLIGHT_WEI: "1000" } } } }'
expect_failure "limit of an earlier version" "RELAYER_MAX_EXPOSURE_WEI does not exist any more. Set RELAYER_MAX_IN_FLIGHT_WEI" \
  scheduler <<< 'node: { node: { relayer: { env: { RELAYER_MAX_EXPOSURE_WEI: "1000" } } } }'
expect_failure "delay of an earlier version" "RELAYER_RETRY_MAX_DELAY_MS does not exist any more. Remove it" \
  scheduler <<< 'node: { node: { relayer: { mode: collect, env: { RELAYER_RETRY_MAX_DELAY_MS: "1000" } } } }'
expect_failure "switch of an earlier version in env" "RELAYER_ENABLED does not exist any more. Set relayer.mode" \
  scheduler <<< 'node: { node: { relayer: { env: { RELAYER_ENABLED: "true" } } } }'
expect_failure "secret in the values" "relayer.env.RELAYER_SCREENING_API_KEY can hold a secret" \
  scheduler <<< 'node: { node: { relayer: { env: { RELAYER_SCREENING_API_KEY: "abc" } } } }'
expect_failure "identity of the relayer in the values" "relayer.env.RELAYER_PRIVATE_RPC_AUTH_KEY can hold a secret" \
  scheduler <<< 'node: { node: { relayer: { env: { RELAYER_PRIVATE_RPC_AUTH_KEY: "abc" } } } }'
expect_failure "key for an L1 builder in the values" "L1_BUILDER_SOME_1_AUTH_KEY can hold a secret" \
  <<< 'node: { node: { env: { L1_BUILDER_SOME_1_AUTH_KEY: "abc" } } }'
expect_failure "URL of an L1 builder in the values of the network" "L1_BUILDER_SOME_1_URL can hold a secret" \
  scheduler <<< 'global: { aztecEnv: { L1_BUILDER_SOME_1_URL: "http://builder.invalid" } }'
expect_failure "URL of an L1 builder in the settings of the relayer" "L1_BUILDER_SOME_1_URL can hold a secret" \
  scheduler <<< 'node: { node: { relayer: { env: { L1_BUILDER_SOME_1_URL: "http://builder.invalid" } } } }'
expect_failure "private RPC of the prover in the values, without a relayer" "PROVER_NODE_PRIVATE_RPC_URL can hold a secret" \
  <<< 'node: { node: { env: { PROVER_NODE_PRIVATE_RPC_URL: "http://private.invalid" } } }'
expect_node "the routes of the proofs in the values" '.env.PROVER_NODE_PROOF_ROUTE == "protect" and .env.PROVER_NODE_FAST_PROOF_ROUTE == "public"' \
  scheduler <<< 'node: { node: { env: { PROVER_NODE_PROOF_ROUTE: "protect", PROVER_NODE_FAST_PROOF_ROUTE: "public" } } }'
expect_node "the other settings of an L1 builder in the values" '.env.L1_BUILDER_SOME_1_USES == "joint"' \
  scheduler <<< 'node: { node: { env: { L1_BUILDER_SOME_1_USES: "joint" } } }'
expect_failure "secret in the values, with the relayer off" "relayer.env.RELAYER_PRIVATE_RPC_URL can hold a secret" \
  scheduler <<< 'node: { node: { relayer: { mode: "off", env: { RELAYER_PRIVATE_RPC_URL: "http://private.invalid" } } } }'
expect_failure "secret without a name" "Add the name of that Secret to node.envFrom.secrets" \
  scheduler <<< '{ global: { customAztecNetwork: { l1ChainId: 31337 } }, node: { node: { envFrom: { secrets: [{ name: "" }] }, relayer: { executionRoute: protect } } } }'
expect_failure "public route on mainnet, by its chain" "relayer.executionRoute public is not available on mainnet" \
  scheduler <<< 'global: { customAztecNetwork: { l1ChainId: 1 } }'
expect_failure "public route on mainnet, by its name" "relayer.executionRoute public is not available on mainnet" \
  scheduler <<< 'global: { aztecNetwork: mainnet }'
expect_failure "key index with zeros before it" "relayer.publisherKeyIndexStart requires an explicit nonnegative integer" \
  scheduler <<< 'node: { node: { relayer: { publisherKeyIndexStart: "010" } } }'
expect_failure "forwarder outside the settings of the relayer" "Set relayer.proofForwarderAddress instead of PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS" \
  scheduler <<< 'node: { node: { env: { PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS: "0x3333333333333333333333333333333333333333" } } }'
expect_failure "setting of the relayer in node.env" "set RELAYER_MODE through node.relayer" \
  sidecar <<< 'node: { node: { env: { RELAYER_MODE: prove } } }'
expect_failure "misspelled setting" "relayer.partialProof is not a setting" \
  scheduler <<< 'node: { node: { relayer: { partialProof: { minProfitWei: "1" } } } }'

inputs() {
  local name="$1"
  shift
  render "$@" > "$work/manifest.yaml"
  describe_node < "$work/manifest.yaml" | get_node_inputs | jq --arg name "$name" '{ ($name): . }'
}
{
  inputs minimalBoth minimal <<< '{}'
  inputs minimalProve minimal <<< 'node: { node: { relayer: { mode: prove, payeeAddress: null, publisherCount: 1 } } }'
  inputs off <<< '{}'
  inputs sidecar sidecar <<< '{}'
  inputs vaultWithoutRelayer vault <<< '{}'
  inputs relayerWithDefaultVault scheduler <<< 'node: { node: { relayer: { vaultAddress: null } } }'
  inputs relayerWithSidecar scheduler sidecar <<< 'node: { node: { relayer: { mode: collect } } }'
  inputs scheduler scheduler <<< '{}'
  inputs schedulerWithForwarder scheduler <<< 'node: { node: { relayer: { proofForwarderAddress: "0x3333333333333333333333333333333333333333", partialProofs: { provingTimeSeconds: 900 }, env: { RELAYER_OXIDE_ENABLED: true } } } }'
  inputs schedulerWithoutPayee scheduler <<< 'node: { node: { relayer: { mode: prove, payeeAddress: null, executionRoute: null, minProfitWei: null } } }'
  inputs schedulerWithProtectRoute scheduler <<< 'node: { node: { envFrom: { secrets: [{ name: relayer }] }, relayer: { executionRoute: protect } } }'
  inputs schedulerWithWeb3Signer scheduler <<< 'node: { node: { env: { WEB3_SIGNER_URL: "http://signer.invalid:9000" } } }'
} | jq -S -s 'add' > "$work/fixture.json"

if [[ "${1:-}" == "--update" ]]; then
  mkdir -p "$(dirname "$fixture")"
  cp "$work/fixture.json" "$fixture"
  echo "Wrote $fixture"
elif diff -u <(jq -S . "$fixture") "$work/fixture.json" >&2; then
  ok "the fixture that the node is tested with has what the chart renders"
else
  not_ok "the chart renders something else than the fixture that the node is tested with. Run this script with --update, and then the test of aztec-node that reads it"
fi

if (( failures > 0 )); then
  echo "$failures check(s) failed" >&2
  exit 1
fi
echo "All checks of the relayer in the prover chart passed"
