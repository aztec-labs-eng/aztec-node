#!/usr/bin/env bash
set -euo pipefail

spartan="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

expect_signer() {
  local expected="$1" actual
  shift
  # Kubernetes gives explicit env entries precedence over the ConfigMaps imported via envFrom.
  actual=$(helm template test "$spartan/aztec-prover-stack" --set global.aztecImage.tag=test "$@" |
    yq -o json '.' |
    jq -ers '
      (map(select(.kind == "ConfigMap") | {key: .metadata.name, value: .data}) | from_entries) as $maps |
      .[] | select(.kind == "StatefulSet" and .metadata.name == "test-node") |
      .spec.template.spec.containers[] | select(.name == "aztec") |
      ([.env[] | select(.name == "WEB3_SIGNER_URL") | .value] | last) //
      ([.envFrom[] | .configMapRef.name // empty | $maps[.].WEB3_SIGNER_URL // empty] | last) //
      ""
    ')
  if [[ "$actual" != "$expected" ]]; then
    echo "Expected WEB3_SIGNER_URL='$expected', got '$actual' for $*" >&2
    exit 1
  fi
}

signer=http://signer.invalid:9000/
expect_signer "$signer" --set-string node.node.web3signerUrl="$signer"
expect_signer "" --set node.node.env.PROVER_NODE_DISABLE_PROOF_PUBLISH=true
expect_signer "$signer" --set-string node.web3signerUrl="$signer" --set node.node.env.WEB3_SIGNER_URL=null
expect_signer http://override.invalid:9000/ --set-string node.node.web3signerUrl="$signer" \
  --set-string node.node.env.WEB3_SIGNER_URL=http://override.invalid:9000/
expect_signer "" --set-string node.node.web3signerUrl="$signer" --set-string node.node.env.WEB3_SIGNER_URL=
