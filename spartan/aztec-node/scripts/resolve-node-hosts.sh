#!/usr/bin/env bash
set -eu

# Turns a list of hosts into node RPC URLs for prover tx collection.
# Hostnames are kept as-is, not resolved to pod IPs: pods get a new IP on every restart, so IPs resolved once at
# startup go stale after a mid-day redeploy. A headless service name re-resolves to the current ready pods instead.
urls=()
for host in "$@"; do
  urls+=("http://${host}:8080")
done
(IFS=,; echo "${urls[*]:-}")
