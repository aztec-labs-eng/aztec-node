#!/usr/bin/env bash
set -euo pipefail

# Checks that check_relayers.sh accepts every profile once its addresses are filled in, and rejects each mistake.

scripts="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
environments="$scripts/../terraform/deploy-relayers/environments"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir "$work/pending"
touch "$work/failures"
ok() { echo "ok   - $1"; }
not_ok() {
  echo "FAIL - $1" >&2
  head -n 1 <<< "$1" >> "$work/failures"
}

# Runs a check in the background, a few at a time, since each one renders all the charts.
in_background() {
  while (( $(jobs -rp | wc -l) >= 6 )); do wait -n || true; done
  # What is left there at the end is a check that broke before it said anything.
  local pending
  pending=$(mktemp "$work/pending/XXXXXX")
  echo "$2: did not finish" > "$pending"
  { "$@"; rm "$pending"; } &
}

# The public mnemonic of the development tools, and another one from the examples of BIP-39.
mnemonic_a="test test test test test test test test test test test junk"
mnemonic_b="abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"

address() { printf '0x%040x' "$1"; }
app() { printf '0x%064x' "$1"; }

# Args: file, yq expression
edit() {
  local edited
  edited=$(yq "$2" < "$1")
  echo "$edited" > "$1"
}

# Writes an environment with the addresses that the real one gets after the deployment of the contracts. Args: environment
fill_in() {
  local values="$work/$1/values" chain
  mkdir -p "$work/$1"
  cp -r "$environments/$1/values" "$work/$1/"
  chain=$(yq '.global.aztecEnv.L1_CHAIN_ID' < "$values/network.yaml")

  jq -n --argjson chain "$chain" --arg vault "$(address 1)" --arg forwarder "$(address 2)" \
    '{ version: 2, l1ChainId: $chain, rollupVersion: 12345, factoryKind: "development", $vault, proofForwarder: $forwarder }' \
    > "$work/$1/relay-manifest.json"

  edit "$values/network.yaml" '.global.aztecEnv.ROLLUP_VERSION = "12345"'
  edit "$values/operator-a.yaml" ".node.env.RELAYER_VAULT_ADDRESS = \"$(address 1)\" | .node.env.RELAYER_PAYEE_ADDRESS = \"$(address 10)\" |
    .node.env.RELAYER_ALLOWED_APPS = \"$(app 1),$(app 2)\""
  edit "$values/operator-b.yaml" ".node.node.relayer.vaultAddress = \"$(address 1)\" | .node.node.relayer.payeeAddress = \"$(address 20)\" |
    .node.node.relayer.env.RELAYER_ALLOWED_APPS = \"$(app 3)\" | .node.node.env.PROVER_LATENCY_TIPS_ALLOWED_APPS = \"$(app 2),$(app 3)\""
  edit "$values/operator-a-execution.yaml" '.node.env.RELAYER_MAX_IN_FLIGHT_WEI = "1000"'
  edit "$values/operator-b-execution.yaml" '.node.node.relayer.env.RELAYER_MAX_IN_FLIGHT_WEI = "1000"'
  edit "$values/relay-testing.yaml" ".accounts.a = { \"payee\": \"$(address 10)\", \"relayerPublishers\": [\"$(address 11)\", \"$(address 12)\"] } |
    .accounts.b = { \"payee\": \"$(address 20)\", \"relayerPublishers\": [\"$(address 21)\", \"$(address 22)\"],
      \"proverId\": \"$(address 23)\", \"proverPublishers\": [\"$(address 24)\", \"$(address 25)\", \"$(address 26)\"] } |
    .accounts.others.deployer = \"$(address 30)\" | .accounts.others.requester = \"$(address 31)\""
  [ "$1" = sepolia ] || edit "$values/relay-testing.yaml" ".accounts.others.bundleSigner = \"$(address 32)\""
}

image=aztecprotocol/aztec:6.0.0-test
stop_time=2030-01-31T18:00:00Z

# Args: directory of the environment, profile, then more arguments
check() {
  local environment=$1 profile=$2
  shift 2
  "$scripts/check_relayers.sh" --environment "$environment" --profile "$profile" --image "$image" --agents 4 --stop-time "$stop_time" "$@" 2>&1
}

# Args: label, environment, profile, then more arguments for the script
expect_success() {
  local output
  if output=$(check "$work/$2" "${@:3}"); then ok "$1"; else not_ok "$1: $output"; fi
}

# Checks that a mistake is rejected, and for its own reason. Args: label, environment, profile, message, then pairs of file
# and yq expression, or more arguments for the script after --
expect_failure() { in_background check_failure "$@"; }
check_failure() {
  local label=$1 profile=$3 message=$4 copy output
  copy=$(mktemp -d "$work/case.XXXXXX")
  cp -r "$work/$2/." "$copy"
  shift 4
  while (( $# > 0 )) && [ "$1" != -- ]; do
    edit "$copy/$1" "$2"
    shift 2
  done
  [ "${1:-}" != -- ] || shift
  if output=$(check "$copy" "$profile" "$@"); then
    not_ok "$label: was accepted"
  elif grep -qF -- "$message" <<< "$output"; then
    ok "$label"
  else
    not_ok "$label: expected '$message', got: $output"
  fi
}

fill_in sepolia
fill_in mainnet

expect_success "rehearsal on Sepolia" sepolia rehearsal
for profile in independent combined bundled; do expect_success "$profile on mainnet" mainnet "$profile"; done
for environment in sepolia mainnet; do expect_success "retiring on $environment" "$environment" retiring --agents 0; done

# Nothing may pass before somebody fills in the environment.
for pair in sepolia:rehearsal mainnet:independent mainnet:combined mainnet:bundled; do
  if check "$environments/${pair%:*}" "${pair#*:}" > /dev/null && [ ! -f "$environments/${pair%:*}/relay-manifest.json" ]; then
    not_ok "${pair%:*} without a deployment, ${pair#*:}: was accepted"
  else
    ok "${pair%:*} without a deployment, ${pair#*:}"
  fi
done

testing=values/relay-testing.yaml
network=values/network.yaml
a=values/operator-a.yaml
b=values/operator-b.yaml
a_env=.node.env
b_env=.node.node.env
b_relayer=.node.node.relayer
executing_a=values/operator-a-execution.yaml
executing_b=values/operator-b-execution.yaml

# Each one in every environment.
for pair in sepolia:rehearsal mainnet:independent; do
  environment=${pair%:*} profile=${pair#*:}
  reject() { expect_failure "$environment: $1" "$environment" "$profile" "${@:2}"; }

  # Lists
  for value in '""' '" , "' '"0x1234"' "\"$(app 1),$(app 1)\""; do
    reject "apps of A are $value" "operator-a: RELAYER_ALLOWED_APPS must be a list" "$a" "$a_env.RELAYER_ALLOWED_APPS = $value"
    reject "apps of B are $value" "operator-b: RELAYER_ALLOWED_APPS must be a list" "$b" "$b_relayer.env.RELAYER_ALLOWED_APPS = $value"
    reject "apps with tips are $value" "PROVER_LATENCY_TIPS_ALLOWED_APPS must be a list" "$b" "$b_env.PROVER_LATENCY_TIPS_ALLOWED_APPS = $value"
  done
  reject "no list of apps of A" "operator-a: RELAYER_ALLOWED_APPS must be a list" "$a" "del($a_env.RELAYER_ALLOWED_APPS)"
  reject "no list of apps with tips" "PROVER_LATENCY_TIPS_ALLOWED_APPS must be a list" "$b" "del($b_env.PROVER_LATENCY_TIPS_ALLOWED_APPS)"
  for value in '""' '"*.example.com"' '"https://example.com"'; do
    reject "hosts of A are $value" "operator-a: RELAYER_ALLOWED_HTTP_HOSTS must be a list" "$a" "$a_env.RELAYER_ALLOWED_HTTP_HOSTS = $value"
    reject "hosts of B are $value" "operator-b: RELAYER_ALLOWED_HTTP_HOSTS must be a list" "$b" "$b_relayer.env.RELAYER_ALLOWED_HTTP_HOSTS = $value"
  done
  reject "hosts without ours" "does not have the host of the HTTPS service" "$a" "$a_env.RELAYER_ALLOWED_HTTP_HOSTS = \"example.com\""
  reject "no vanilla requests" "RELAYER_VANILLA_ENABLED is not true" "$a" "$a_env.RELAYER_VANILLA_ENABLED = \"false\""
  reject "no requests to servers" "RELAYER_APP_SERVERS_ENABLED is not true" "$a" "$a_env.RELAYER_APP_SERVERS_ENABLED = \"false\""
  reject "no gateways of L1 resolvers" "RELAYER_CCIP_READ_ENABLED is not true" "$a" "$a_env.RELAYER_CCIP_READ_ENABLED = \"false\""
  reject "withdrawals from Oxide" "RELAYER_OXIDE_ENABLED is not false" "$b" "$b_relayer.env.RELAYER_OXIDE_ENABLED = \"true\""

  # Network and deployment
  reject "other L1 chain" "L1_CHAIN_ID is not" "$network" '.global.aztecEnv.L1_CHAIN_ID = "31337"'
  reject "other network" "the network is not testnet or mainnet" "$network" '.global.aztecNetwork = "devnet"'
  reject "canonical rollup" "ROLLUP_VERSION must be the number" "$network" '.global.aztecEnv.ROLLUP_VERSION = "canonical"'
  reject "other rollup" "ROLLUP_VERSION is not that of the relay manifest" "$network" '.global.aztecEnv.ROLLUP_VERSION = "5"'
  reject "production deployment" "is not of a development deployment" relay-manifest.json '.factoryKind = "production"'
  reject "manifest of another chain" "is of another L1 chain" relay-manifest.json '.l1ChainId = 31337'
  reject "no proof forwarder" "has no proof forwarder" relay-manifest.json 'del(.proofForwarder)'
  reject "other vault for A" "operator-a: RELAYER_VAULT_ADDRESS is not the vault" "$a" "$a_env.RELAYER_VAULT_ADDRESS = \"$(address 99)\""
  reject "other vault for B" "operator-b: RELAYER_VAULT_ADDRESS is not the vault" "$b" "$b_relayer.vaultAddress = \"$(address 99)\""

  # Execution
  reject "early execution" "RELAYER_EXECUTION_TIMING must be l1-checkpoint" "$executing_a" "$a_env.RELAYER_EXECUTION_TIMING = \"l2-block\""
  reject "early execution of one app" "RELAYER_EXECUTION_TIMING_BY_APP is set" "$executing_a" "$a_env.RELAYER_EXECUTION_TIMING_BY_APP = \"0x01:mempool\""
  for value in '""' '"0"' '"-1"' '"0.1"'; do
    reject "limit is $value" "operator-a: RELAYER_MAX_IN_FLIGHT_WEI must be more than 0" "$executing_a" "$a_env.RELAYER_MAX_IN_FLIGHT_WEI = $value"
  done
  reject "limit of an old version" "RELAYER_MAX_EXPOSURE_WEI does not exist any more" "$executing_a" "$a_env.RELAYER_MAX_EXPOSURE_WEI = \"1000\""
  reject "switch of an old version" "operator-a: RELAYER_ENABLED does not exist any more" "$a" "$a_env.RELAYER_ENABLED = \"true\""
  reject "other route" "RELAYER_EXECUTION_ROUTE is not" "$a" "$a_env.RELAYER_EXECUTION_ROUTE = \"builders\""
  reject "no minimum profit" "RELAYER_MIN_PROFIT_WEI must be set" "$a" "$a_env.RELAYER_MIN_PROFIT_WEI = \"\""
  reject "relayer off" "operator-a: RELAYER_MODE is not execute, as the profile says" "$a" "$a_env.RELAYER_MODE = \"off\""
  reject "no mode" "operator-a: RELAYER_MODE is not execute, as the profile says" "$a" "$a_env.RELAYER_MODE = \"\""
  reject "slow settlement" "RELAYER_SETTLEMENT_MAX_AGE_S must be a day or less" "$b" "$b_relayer.env.RELAYER_SETTLEMENT_MAX_AGE_S = \"604800\""
  reject "settlement of large amounts" "RELAYER_SETTLEMENT_AMOUNT_WEI must be 0.01 ETH" "$a" "$a_env.RELAYER_SETTLEMENT_AMOUNT_WEI = \"100000000000000000\""
  reject "settlement at any price" "RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI must be set" "$a" "del($a_env.RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI) | $a_env.RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI = \"\""

  # Prover
  reject "whole epochs" "it would prove whole epochs" "$b" "$b_env.PROVER_NODE_DISABLE_FULL_EPOCH_PROVING = \"false\""
  reject "no partial proofs" "operator-b: RELAYER_MODE is not" "$b" "$b_relayer.mode = \"collect\""
  for part in node broker agent; do
    reject "false proofs in the $part" "operator-b-$part: PROVER_REAL_PROOFS is not true" "$b" ".$part.node.proverRealProofs = false"
  done
  reject "one publisher of the prover" "PUBLISHERS_PER_PROVER" "$b" "$b_env.PUBLISHERS_PER_PROVER = \"1\""
  reject "two declared publishers of the prover" "the prover needs three publishers" "$testing" ".accounts.b.proverPublishers = [\"$(address 24)\", \"$(address 25)\"]"
  reject "proofs that are not sent" "PROVER_NODE_DISABLE_PROOF_PUBLISH" "$b" "$b_env.PROVER_NODE_DISABLE_PROOF_PUBLISH = \"true\""
  reject "other target of the proofs" "PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS" "$b" "$b_env.PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS = \"$(address 98)\""
  reject "other proof forwarder" "must go through the forwarder of the vault" "$b" "$b_relayer.proofForwarderAddress = \"$(address 98)\""
  for value in '"protect"' '""'; do
    reject "route of the proofs is $value" "PROVER_NODE_PROOF_ROUTE must be public" "$b" "$b_env.PROVER_NODE_PROOF_ROUTE = $value"
    reject "route of the proofs for tips is $value" "PROVER_NODE_FAST_PROOF_ROUTE must be public" "$b" "$b_env.PROVER_NODE_FAST_PROOF_ROUTE = $value"
  done
  for value in '"1"' '""'; do
    reject "agents inside of the prover node are $value" "PROVER_AGENT_COUNT must be 0" "$b" "$b_env.PROVER_AGENT_COUNT = $value"
  done
  reject "autoscaler" "which would undo the stop" "$b" '.agent.autoscaling.keda = { "enabled": true, "maxReplicaCount": 4, "scalingBands": [{ "queueSize": 1, "replicas": 4 }], "prometheus": { "serverAddress": "http://prometheus.invalid" } }'
  reject "prover in A" "operator-a: must not have a prover" "$a" '.node.startCmd = ["--node", "--prover-node"]'
  reject "option that wins over the settings" "operator-a: runs something other than" "$a" '.node.startCmd = ["--node", "--relayer.executionRoute", "public"]'
  reject "proofs for tips in A" "operator-a: RELAYER_MODE is not" "$a" "$a_env.RELAYER_MODE = \"both\""
  reject "bundles in A" "operator-a: RELAYER_PROOF_BUNDLES_ENABLED is not false" "$a" "$a_env.RELAYER_PROOF_BUNDLES_ENABLED = \"true\""
  reject "sequencer in A" "runs something other than" "$a" '.node.startCmd = ["--node", "--sequencer"]'

  # Accounts
  reject "payee of A is not declared" "operator-a: the payee of the relayer is not the declared one" "$a" "$a_env.RELAYER_PAYEE_ADDRESS = \"$(address 97)\""
  reject "payee of B is not declared" "operator-b: the payee of the relayer is not the declared one" "$b" "$b_relayer.payeeAddress = \"$(address 97)\""
  reject "same payee" "payee of A and payee of B are the same account" "$testing" ".accounts.b.payee = \"$(address 10)\""
  reject "payee that is a publisher" "payee of A and relayer publisher of A are the same account" "$testing" ".accounts.a.relayerPublishers[0] = \"$(address 10)\""
  reject "relayer with an account of the prover" "relayer publisher of B and prover publisher of B are the same account" "$testing" ".accounts.b.relayerPublishers[0] = \"$(address 24)\""
  reject "operators with the same account" "relayer publisher of A and relayer publisher of B are the same account" "$testing" ".accounts.b.relayerPublishers[0] = \"$(address 11)\""
  reject "prover ID that is a publisher" "prover ID and prover publisher of B are the same account" "$testing" ".accounts.b.proverId = \"$(address 24)\""
  reject "requester that is the payee" "payee of A and requester are the same account" "$testing" ".accounts.others.requester = \"$(address 10)\""
  reject "payee that is the vault" "payee of A and vault are the same account" "$testing" ".accounts.a.payee = \"$(address 1)\""
  reject "account that is missing" "the account of the deployer must be an L1 address" "$testing" '.accounts.others.deployer = ""'
  reject "role that is missing" "the account of the requester must be declared" "$testing" 'del(.accounts.others.requester)'
  reject "one publisher of a relayer" "the relayer needs two publishers" "$testing" ".accounts.a.relayerPublishers = [\"$(address 11)\"]"
  reject "other number of accounts" "the number of publishers of the relayer is not that" "$testing" ".accounts.a.relayerPublishers += [\"$(address 13)\"]"
  reject "same mnemonic" "two roles have the same secret in GCP" "$testing" '.secrets.operatorBMnemonic = .secrets.operatorAMnemonic'
  reject "node of A with the mnemonic" "operator-a: the node must not have the mnemonic" "$a" '.node.envFrom.secrets = [{ "name": "l1" }, { "name": "admin-api" }, { "name": "operator-a-keys" }]'
  reject "payee of A that is not checked" "operator-a: nothing checks that the payee is of its mnemonic" "$a" '.initContainers = ""'
  reject "payee of B that is not checked" "operator-b: nothing checks that the payee is of its mnemonic" "$b" '.node.initContainers = ""'
  reject "accounts that are not checked" "operator-a: the node does not check its accounts" "$a" '.node.preStartScript = ""'
  reject "accounts in a setting" "the accounts can only come from the keystore" "$a" "$a_env.RELAYER_PUBLISHER_ADDRESSES = \"$(address 11)\""

  # Secrets
  # Terraform keeps the files as they are, so it does not matter if a chart uses the value.
  reject "key in a setting" "operator-a.yaml has what could be a private key" "$a" "$a_env.RELAYER_PUBLISHER_PRIVATE_KEYS = \"$(app 77)\""
  reject "key without 0x in a setting that nothing uses" "operator-b.yaml has what could be a private key" "$b" ".unused = [\"$(app 77 | cut -c3-)\"]"
  reject "key in a comment" "network.yaml has what could be a private key" "$network" ". head_comment=\"$(app 77)\""
  reject "mnemonic that nothing uses" "operator-a.yaml has what could be a mnemonic" "$a" ".node.secret.mnemonic = \"$mnemonic_a\""
  reject "short mnemonic that nothing uses" "operator-a.yaml has a value in node.secret.mnemonic" "$a" '.node.secret.mnemonic = "junk"'
  reject "mnemonic in several lines" "operator-b.yaml has what could be a mnemonic" "$b" ".node.unused = \"${mnemonic_a// /\\n}\""
  reject "mnemonic in a comment" "relay-testing.yaml has what could be a mnemonic" "$testing" ". foot_comment=\"$mnemonic_b\""
  reject "L1 endpoint in the values" "ETHEREUM_HOSTS has its value in the release" "$network" '.global.l1ExecutionUrls = ["https://l1.invalid/key"]'
  reject "mnemonic instead of the name of its secret" "is not the name of a GCP secret" "$testing" '.secrets.operatorAMnemonic = "test test test junk"'
  reject "endpoint instead of the name of its secret" "is not the name of a GCP secret" "$testing" '.secrets.l1.executionUrls = "https://l1.invalid/key"'
  reject "Secret with values" "has its values in the release" "$a" '.extraObjects = [{ "apiVersion": "v1", "kind": "Secret", "metadata": { "name": "leak" }, "stringData": { "A": "b" } }]'
  reject "Secret that nothing makes" "takes its environment from a Secret that this deployment does not make" "$a" '.node.envFrom.secrets = [{ "name": "l1" }, { "name": "admin-api" }, { "name": "other" }]'
  reject "admin API without a key" "the admin API needs its key" "$a" '.node.disableAdminApiKey = true'

  # Services
  reject "node without a volume" "operator-a: its data is not in its volume" "$a" '.statefulSet.volumeClaimTemplates = []'
  reject "node of A without persistence" "operator-a: its data is not in its volume" "$a" '.persistence.enabled = false'
  reject "broker without persistence" "operator-b-broker: its data is not in its volume" "$b" '.broker.persistence.enabled = false'
  for directory in /tmp/relay /database /data/../tmp; do
    reject "data of A in $directory" "operator-a: its data is not in its volume" "$a" "$a_env.DATA_DIRECTORY = \"$directory\""
    reject "data of B in $directory" "operator-b-node: its data is not in its volume" "$b" "$b_env.DATA_DIRECTORY = \"$directory\""
    reject "data of the broker in $directory" "operator-b-broker: its data is not in its volume" "$b" ".broker.node.env.DATA_DIRECTORY = \"$directory\""
  done
  reject "ConfigMap that nothing makes, in A" "operator-a: takes its environment from a ConfigMap that this deployment does not make" "$a" '.node.envFrom.configMaps = [{ "name": "other" }]'
  reject "ConfigMap that nothing makes, in B" "operator-b-node: takes its environment from a ConfigMap that this deployment does not make" "$b" '.node.node.envFrom.configMaps = [{ "name": "other" }]'
  reject "two nodes" "operator-a: there must be one node" "$a" '.replicaCount = 2'
  reject "something else in the release" "Job other is not something that this deployment has" "$a" '.extraObjects = [{ "apiVersion": "batch/v1", "kind": "Job", "metadata": { "name": "other" } }]'
  reject "ingress of a node" "only the HTTPS service can have an ingress" "$a" '.ingress.rpc = { "enabled": true, "hosts": ["node.example.com"] }'
  reject "node reachable from outside" "a service is reachable from outside" "$a" '.service.rpc.type = "LoadBalancer"'
  reject "host that is not a name" "must be a DNS name" "$testing" '.server.host = "https://example.com"'
  reject "stop of something else" "what stops at the stop time are not the agents" "$testing" '.stop.deployment = "operator-b-node"'
  reject "other image in a node" "must have the image that was asked for" "$a" '.node.image = { "repository": "other/aztec", "tag": "1" }'

  # Arguments
  reject "image without an exact tag" "needs an exact tag" -- --image aztecprotocol/aztec:latest
  reject "stop time in another time zone" "the stop time must be in UTC" -- --stop-time 2030-01-31T18:00:00-03:00
  reject "no stop time" "--stop-time is required" -- --stop-time ""
done

# In every profile of every environment.
for pair in sepolia:rehearsal sepolia:retiring mainnet:independent mainnet:combined mainnet:bundled mainnet:retiring; do
  environment=${pair%:*} profile=${pair#*:}
  agents=4
  [ "$profile" != retiring ] || agents=0
  reject_same_block() {
    expect_failure "$pair: proofs in the block of a proposal, $1" "$environment" "$profile" "$2: PROVER_NODE_SAME_BLOCK_PUBLISH must be off" "${@:3}" -- --agents "$agents"
  }
  reject_same_block "in A" operator-a "$a" "$a_env.PROVER_NODE_SAME_BLOCK_PUBLISH = \"on\""
  reject_same_block "in B" operator-b-node "$b" "$b_env.PROVER_NODE_SAME_BLOCK_PUBLISH = \"on\""
  reject_same_block "in all" operator-b-broker "$network" '.global.aztecEnv.PROVER_NODE_SAME_BLOCK_PUBLISH = "on"'
done

# Only mainnet.
expect_failure "mainnet: public route" mainnet independent "is not protect, as the profile says" "$a" "$a_env.RELAYER_EXECUTION_ROUTE = \"public\""
expect_failure "mainnet: public route in the prover" mainnet combined "public is not available on mainnet" "$b" "$b_relayer.executionRoute = \"public\""
expect_failure "mainnet: both execute" mainnet independent "operator-b: RELAYER_MODE is not prove" "$b" "$b_relayer.mode = \"both\" | $b_relayer.minProfitWei = \"0\""
expect_failure "mainnet: no limit for B" mainnet combined "operator-b: RELAYER_MAX_IN_FLIGHT_WEI must be more than 0" "$executing_b" "$b_relayer.env = {}"
expect_failure "mainnet: Fast is not set" mainnet independent "RELAYER_PRIVATE_RPC_FAST must be set" "$a" "$a_env.RELAYER_PRIVATE_RPC_FAST = \"\""
for pair in independent:operator-a combined:operator-b; do
  case "$pair" in *a) file=$a settings=$a_env ;; *) file=$b settings=$b_relayer.env ;; esac
  expect_failure "mainnet: refunds of ${pair#*:} for somebody else" mainnet "${pair%:*}" "${pair#*:}: RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS must be true" \
    "$file" "$settings.RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS = \"false\""
done
for value in '""' '"0"' '"26"'; do
  expect_failure "mainnet: number of blocks is $value" mainnet independent "RELAYER_PRIVATE_RPC_MAX_BLOCKS must be set, from 1 to 25" "$a" "$a_env.RELAYER_PRIVATE_RPC_MAX_BLOCKS = $value"
done
expect_failure "mainnet: no route for A" mainnet independent "operator-a: RELAYER_EXECUTION_ROUTE is not protect" "$a" "$a_env.RELAYER_EXECUTION_ROUTE = \"\""
expect_failure "mainnet: no private endpoint" mainnet independent "RELAYER_PRIVATE_RPC_URL does not come from its Secret" "$testing" '.secrets.privateRpcUrl = ""'
expect_failure "mainnet: no endpoint for bundles" mainnet bundled "L1_BUILDER_BUILDERNET_URL does not come from its Secret" "$b" '.node.node.envFrom.secrets = [{ "name": "l1" }, { "name": "admin-api" }, { "name": "operator-b-keys" }, { "name": "private-rpc" }]'
expect_failure "mainnet: bundles in another profile" mainnet combined "RELAYER_PROOF_BUNDLES_ENABLED is not false" "$b" "$b_relayer.env.RELAYER_PROOF_BUNDLES_ENABLED = \"true\""
expect_failure "mainnet: another builder" mainnet bundled "L1_BUILDER_IDS must be BUILDERNET" "$b" "$b_env.L1_BUILDER_IDS = \"BUILDERNET,OTHER\""
expect_failure "mainnet: builder with another use" mainnet bundled "L1_BUILDER_BUILDERNET_USES must be joint" "$b" "$b_env.L1_BUILDER_BUILDERNET_USES = \"joint,proof\""
expect_failure "mainnet: builder that does not drop exits" mainnet bundled "L1_BUILDER_BUILDERNET_DROPPING_TX_HASHES must be true" "$b" "$b_env.L1_BUILDER_BUILDERNET_DROPPING_TX_HASHES = \"false\""
expect_failure "mainnet: setting that does not exist any more" mainnet bundled "PROVER_NODE_DISCRETIONARY_FALLBACK is set, and the node does not start" "$b" "$b_env.PROVER_NODE_DISCRETIONARY_FALLBACK = \"ordinary\""
expect_failure "mainnet: builder in another profile" mainnet combined "operator-b-node: L1_BUILDER_IDS is set, and only" "$b" "$b_env.L1_BUILDER_IDS = \"BUILDERNET\""
expect_failure "mainnet: builder in A" mainnet bundled "operator-a: L1_BUILDER_IDS is set, and only" "$a" "$a_env.L1_BUILDER_IDS = \"BUILDERNET\""
expect_failure "mainnet: endpoint of a builder in the values" mainnet bundled "operator-a: L1_BUILDER_OTHER_URL has its value in the release" "$a" "$a_env.L1_BUILDER_OTHER_URL = \"https://builder.invalid\""
expect_failure "mainnet: no declared signer of bundles" mainnet bundled "the account of the bundleSigner must be declared" "$testing" 'del(.accounts.others.bundleSigner)'
expect_failure "mainnet profile with the values of Sepolia" sepolia independent "this profile is not for testnet"
expect_failure "agents while retiring" mainnet retiring "there must be no agents while the relayers retire"
expect_failure "executions while retiring" mainnet retiring "operator-a: RELAYER_MODE is not collect" "$a" "$a_env.RELAYER_MODE = \"execute\"" -- --agents 0
expect_failure "proofs for tips while retiring" mainnet retiring "operator-b: RELAYER_MODE is not collect" "$b" "$b_relayer.mode = \"prove\"" -- --agents 0
expect_failure "mainnet: key in a file that the profile does not use" mainnet independent "operator-b-execution.yaml has what could be a private key" "$executing_b" ".unused = \"$(app 77)\""
expect_failure "Sepolia profile with the values of mainnet" mainnet rehearsal "public is not available on mainnet"
expect_failure "Sepolia: private endpoint without the route" sepolia rehearsal "RELAYER_PRIVATE_RPC_FAST is set, but the route is not protect" "$a" "$a_env.RELAYER_PRIVATE_RPC_FAST = \"true\""

# Terraform gives the same values in another way, so both have to lead to the same result.
query=$(jq -n --arg dir "$work/mainnet" '{
  environment_dir: $dir, profile: "bundled", namespace: "relayers-mainnet",
  relay_testing_values: "image:\n  repository: aztecprotocol/aztec\n  tag: 6.0.0-test\nstop:\n  time: \"2030-01-31T18:00:00Z\"\n",
  operator_a_values: "global:\n  aztecImage:\n    repository: aztecprotocol/aztec\n    tag: 6.0.0-test\n",
  operator_b_values: "agent:\n  replicaCount: 4\nglobal:\n  aztecImage:\n    repository: aztecprotocol/aztec\n    tag: 6.0.0-test\n"
}')
if [ "$("$scripts/check_relayers.sh" --terraform <<< "$query")" = '{"problems":""}' ]; then ok "values from Terraform"; else not_ok "values from Terraform"; fi
if "$scripts/check_relayers.sh" --terraform <<< "$(jq '.profile = "rehearsal"' <<< "$query")" > /dev/null 2>&1; then
  not_ok "wrong values from Terraform: were accepted"
else
  ok "wrong values from Terraform"
fi

# The whole command of each node after its init containers, with a `node` that only prints its arguments.
account_a() { cast wallet address --mnemonic "$mnemonic_a" --mnemonic-index "$1"; }
account_b() { cast wallet address --mnemonic "$mnemonic_b" --mnemonic-index "$1"; }
mkdir -p "$work/bin"
printf '#!/usr/bin/env bash\necho "started $*"\n' > "$work/bin/node"
printf '#!/usr/bin/env bash\necho "kubectl $*"\n' > "$work/bin/kubectl"
chmod +x "$work/bin/node" "$work/bin/kubectl"

# Args: release with the ConfigMap, name of the ConfigMap, directory
write_config_map() {
  mkdir -p "$3"
  yq -o=json -I0 '.' < "$work/rendered/$1.yaml" |
    jq -sr --arg name "$2" '.[] | select(.kind == "ConfigMap" and .metadata.name == $name) | .data | to_entries[] | [.key, (.value | @base64)] | @tsv' |
    while read -r name content; do base64 -d <<< "$content" > "$3/$name"; done
}

# Args: release, workload
start_node() {
  local root="$work/node-$2" pod mnemonic=$mnemonic_a
  [ "$1" = operator-a ] || mnemonic=$mnemonic_b
  rm -rf "$root" && mkdir -p "$root/shared"
  write_config_map "$1" "$2-scripts" "$root/scripts"
  write_config_map relay-testing "$2-extra-scripts" "$root/extra-scripts"
  pod=$(yq -o=json -I0 '.' < "$work/rendered/$1.yaml" |
    jq -s --arg name "$2" '.[] | select(.kind == "StatefulSet" and .metadata.name == $name) | .spec.template.spec')
  sed -i "s|/shared|$root/shared|g" "$root"/scripts/* "$root"/extra-scripts/*.sh
  local names='KEY_INDEX_START$|^PAYEE_KEY_INDEX$|^PUBLISHERS_PER_PROVER$|^RELAYER_PUBLISHER_COUNT$|^RELAYER_PAYEE_ADDRESS$|^KEY_STORE_DIRECTORY$|^WEB3_SIGNER_URL$'
  # Args: jq path of the container
  run_container() {
    (
      export MNEMONIC="$mnemonic" PATH="$work/bin:$PATH"
      eval "$(jq -r --arg names "$names" "$1"' | .env[] | select(has("value") and (.name | test($names))) | "export \(.name)=\(.value | @sh)"' <<< "$pod" |
        sed "s|/shared|$root/shared|g")"
      bash -c "$(jq -r "$1 | .command[2]" <<< "$pod" | sed "s|/shared|$root/shared|g; s|/extra-scripts|$root/extra-scripts|g; s| /scripts| $root/scripts|g")"
    ) 2>&1
  }
  run_container '.initContainers[] | select(.name == "check-payee")' &&
    run_container '.initContainers[] | select(.name == "setup-relayer-keystore")' > /dev/null && run_container '.containers[0]'
}

# Args: label, release, workload, and the message if it should not start
expect_start() {
  local output
  output=$(start_node "$2" "$3") || true
  if [ -z "${4:-}" ]; then
    if grep -q "^started .* start --" <<< "$output"; then ok "$1"; else not_ok "$1: $output"; fi
  elif grep -qF "$4" <<< "$output" && ! grep -q "^started" <<< "$output"; then
    ok "$1"
  else
    not_ok "$1: $output"
  fi
}

wait
for pending in "$work"/pending/*; do [ ! -f "$pending" ] || not_ok "$(cat "$pending")"; done
cp -r "$work/sepolia" "$work/nodes"
# Args: payees of A and B
set_payees() {
  edit "$work/nodes/$a" "$a_env.RELAYER_PAYEE_ADDRESS = \"$1\""
  edit "$work/nodes/$b" "$b_relayer.payeeAddress = \"$2\""
  edit "$work/nodes/$testing" ".accounts.a.payee = \"$1\" | .accounts.b.payee = \"$2\""
}
render_nodes() { check "$work/nodes" rehearsal --output "$work/rendered" > /dev/null || not_ok "environment for the nodes"; }

set_payees "$(account_a 20)" "$(account_b 20)"
edit "$work/nodes/$testing" ".accounts.a.relayerPublishers = [\"$(account_a 11)\", \"$(account_a 10)\"] | .accounts.b.relayerPublishers = [\"$(account_b 11)\", \"$(account_b 10)\"] |
  .accounts.b.proverId = \"$(account_b 0)\" | .accounts.b.proverPublishers = [\"$(account_b 1)\", \"$(account_b 2)\", \"$(account_b 3)\"]"
render_nodes
expect_start "A starts with the declared accounts" operator-a operator-a
expect_start "B starts with the declared accounts" operator-b operator-b-node

set_payees "$(address 10)" "$(address 20)"
render_nodes
expect_start "A does not start with the payee of somebody else" operator-a operator-a "is not of the mnemonic of this operator"
expect_start "B does not start with the payee of somebody else" operator-b operator-b-node "is not of the mnemonic of this operator"
set_payees "$(account_a 20)" "$(account_b 20)"

edit "$work/nodes/$testing" ".accounts.a.relayerPublishers[0] = \"$(address 11)\" | .accounts.b.proverPublishers[0] = \"$(address 24)\""
render_nodes
expect_start "A does not start with other accounts" operator-a operator-a "not those of the declared accounts"
expect_start "B does not start with other accounts" operator-b operator-b-node "not those of the declared accounts"

edit "$work/nodes/$testing" ".accounts.b.proverPublishers[0] = \"$(account_b 1)\" | .accounts.b.proverId = \"$(address 23)\""
render_nodes
expect_start "B does not start with the prover ID of somebody else" operator-b operator-b-node "not those of the declared accounts"

# The job that stops the agents, with a `kubectl` that only prints its arguments.
stop_agents() {
  check "$work/sepolia" rehearsal --stop-time "$1" --output "$work/stop" > /dev/null
  yq -o=json -I0 '.' < "$work/stop/relay-testing.yaml" |
    jq -sr '.[] | select(.kind == "CronJob") | .spec.jobTemplate.spec.template.spec.containers[0].command[2]' > "$work/stop.sh"
  PATH="$work/bin:$PATH" bash -eu "$work/stop.sh"
}
if stop_agents "$(date -u -d '-1 minute' +%FT%TZ)" | grep -qx "kubectl scale deployment operator-b-agent --namespace relayers-sepolia --replicas=0"; then
  ok "the agents stop after the stop time"
else
  not_ok "the agents stop after the stop time"
fi
if stop_agents "$(date -u -d '+1 hour' +%FT%TZ)" | grep -q kubectl; then
  not_ok "the agents go on until the stop time"
else
  ok "the agents go on until the stop time"
fi

if [ -s "$work/failures" ]; then
  echo "$(wc -l < "$work/failures") check(s) failed" >&2
  exit 1
fi
echo "All checks of the relayers passed"
