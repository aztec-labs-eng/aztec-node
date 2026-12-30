#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fixture_root=$(mktemp -d)
trap 'rm -rf "$fixture_root"' EXIT

test_locales=(C)
if locale_charmap=$(LC_ALL=en_GB.UTF-8 locale charmap 2>/dev/null) && [[ "$locale_charmap" == UTF-8 ]]; then
  test_locales+=(en_GB.UTF-8)
else
  echo 'Skipping en_GB.UTF-8 tests because the locale is unavailable'
fi

for layout in aztec-node checkout; do
  spartan="$fixture_root/$layout/spartan"
  chart="$spartan/aztec-prover-stack"
  terraform="$spartan/terraform/deploy-aztec-infra"
  config="$spartan/../yarn-project/foundation/src/config"
  mkdir -p "$spartan/scripts" "$chart/templates" "$spartan/metrics/templates" "$terraform/values" "$config"
  cp "$script_dir/check_env_vars.sh" "$spartan/scripts/"

  # These names sort in a different order under C and en_GB.UTF-8.
  printf "  | 'P2P_BOOTSTRAP_NODE_ENR_VERSION_CHECK'\n  | 'P2P_BOOTSTRAP_NODES_AS_FULL_PEERS'\n" > "$config/env_var.ts"
  printf '  - name: P2P_BOOTSTRAP_NODE_ENR_VERSION_CHECK\n' > "$chart/templates/node.yaml"
  printf '  P2P_BOOTSTRAP_NODES_AS_FULL_PEERS: true\n' > "$chart/values.yaml"
  printf '  - name: OXIDE_PORTAL\n' > "$chart/templates/_oxide-sidecar.tpl"
  printf '  - name: UNRELATED_TEMPLATE_VAR\n' > "$spartan/metrics/templates/config.yaml"
  printf '  UNRELATED_VALUES_VAR: ""\n' > "$spartan/metrics/values.yaml"
  printf '  "node.node.env.NODE_HOSTS" = ""\n' > "$terraform/main.tf"

  for test_locale in "${test_locales[@]}"; do
    if ! output=$(LC_ALL="$test_locale" "$spartan/scripts/check_env_vars.sh" 2>&1); then
      printf 'Expected valid inputs to pass in %s under %s\n%s\n' "$layout" "$test_locale" "$output" >&2
      exit 1
    fi
  done

  printf '  - name: OXIDE_MISSPELLED_NODE_VAR\n' >> "$chart/templates/node.yaml"
  printf '  MISSPELLED_CHART_VALUES_VAR: ""\n' >> "$chart/values.yaml"
  printf '  MISSPELLED_TERRAFORM_VALUES_VAR: ""\n' > "$terraform/values/prover.yaml"
  printf '  "node.node.env.MISSPELLED_TERRAFORM_VAR" = ""\n' >> "$terraform/main.tf"

  for test_locale in "${test_locales[@]}"; do
    if output=$(LC_ALL="$test_locale" "$spartan/scripts/check_env_vars.sh" 2>&1); then
      printf 'Expected unknown variables to fail in %s under %s\n' "$layout" "$test_locale" >&2
      exit 1
    fi
    for name in OXIDE_MISSPELLED_NODE_VAR MISSPELLED_CHART_VALUES_VAR MISSPELLED_TERRAFORM_VALUES_VAR MISSPELLED_TERRAFORM_VAR; do
      if ! grep -Fq -- "- $name" <<< "$output"; then
        printf 'Expected %s to be reported in %s under %s\n%s\n' "$name" "$layout" "$test_locale" "$output" >&2
        exit 1
      fi
    done
  done
done

echo 'All Spartan environment variable checks passed'
