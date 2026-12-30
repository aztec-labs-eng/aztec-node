#!/usr/bin/env bash

# Sizes the key ranges of the prover node. Sourced by deploy_network.sh and calculate_publisher_indices.sh so the
# deployment and the funding calculation cannot disagree about which keys exist.
#
# Publisher keys belong to prover *nodes*, not prover agents: an agent proves and hands its result back, while the
# node is what signs and submits to L1. Only the `node` sub-chart of aztec-prover-stack reads PUBLISHERS_PER_PROVER
# and PUBLISHER_KEY_INDEX_START; `agent.replicaCount` (which KEDA autoscales) owns no keys at all. Sizing the range
# off the agent count funds keys nothing ever uses.
#
# The prover stack deploys one prover node per release (aztec-prover-stack's `node.replicaCount`, which the
# Terraform module does not override), so an enabled prover contributes exactly one publisher-bearing replica
# regardless of how far its agents scale. The keystore job generates keys for that one prover too: aztec-keystore's
# batchjob.yaml fixes PROVER_COUNT at 1.
PROVER_NODE_REPLICAS_WHEN_ENABLED=1

# Sets TOTAL_PROVER_PUBLISHERS from PROVER_ENABLED and PUBLISHERS_PER_PROVER.
calculate_total_prover_publishers() {
  local prover_node_replicas=0
  if [[ "${PROVER_ENABLED:-true}" == "true" ]]; then
    prover_node_replicas=$PROVER_NODE_REPLICAS_WHEN_ENABLED
  fi
  TOTAL_PROVER_PUBLISHERS=$((prover_node_replicas * ${PUBLISHERS_PER_PROVER:-1}))
}

# Sets PROVER_RELAYER_INDICES to the comma-separated key indices of the relayer in the prover node, from PROVER_RELAYER.
# Empty if there is no such relayer. Its accounts are not those of the prover, and need ETH too.
calculate_prover_relayer_indices() {
  PROVER_RELAYER_INDICES=""
  if [[ "${PROVER_ENABLED:-true}" != "true" || -z "${PROVER_RELAYER:-}" ]]; then
    return
  fi
  PROVER_RELAYER_INDICES=$(jq -er '
    if has("enabled") or (.partial_proofs | type == "object" and has("enabled"))
    then error("set mode in PROVER_RELAYER in place of enabled and partial_proofs.enabled")
    elif (.mode // "off") == "off" then ""
    elif ([.publisher_mnemonic_start_index, .publishers] | any(type != "number" or . < 0 or . != floor)) or .publishers < 1
    then error("set publisher_mnemonic_start_index and publishers in PROVER_RELAYER, as whole numbers")
    else [range(.publisher_mnemonic_start_index; .publisher_mnemonic_start_index + .publishers)] | join(",")
    end' <<< "$PROVER_RELAYER") || {
    echo "PROVER_RELAYER has to be JSON with the mode and the key indices of the relayer" >&2
    return 1
  }
}
