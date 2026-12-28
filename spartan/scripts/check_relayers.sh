#!/usr/bin/env bash
set -euo pipefail

# Renders the charts of terraform/deploy-relayers and checks the result, without a cluster. Terraform runs it in each plan
# with --terraform, which reads the arguments as JSON from stdin. To run it by hand, before that:
#
#   spartan/scripts/check_relayers.sh --environment sepolia --profile rehearsal \
#     --image aztecprotocol/aztec:<tag> --agents 4 --stop-time 2030-01-31T18:00:00Z [--output DIR]
#
# Prints each problem in its own line and fails, or writes what it rendered to the directory in --output.

spartan="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
module="$spartan/terraform/deploy-relayers"

die() { echo "$1" >&2; exit 1; }
for tool in helm jq yq; do command -v "$tool" > /dev/null || die "$tool is not installed"; done

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

terraform=false environment="" profile="" image="" agents=0 stop_time="" output="" namespace=""
while (( $# > 0 )); do
  case "$1" in
    --terraform) terraform=true; shift; continue ;;
    --environment | --profile | --image | --agents | --stop-time | --output) (( $# > 1 )) || die "$1 needs a value" ;;
    *) die "Unknown argument $1" ;;
  esac
  case "$1" in
    --environment) environment=$2 ;;
    --profile) profile=$2 ;;
    --image) image=$2 ;;
    --agents) agents=$2 ;;
    --stop-time) stop_time=$2 ;;
    --output) output=$2 ;;
  esac
  shift 2
done

# What Terraform adds to the files, as JSON, which is also YAML.
if "$terraform"; then
  query=$(cat)
  get() { jq -er --arg key "$1" '.[$key]' <<< "$query"; }
  environment=$(get environment_dir)
  profile=$(get profile)
  namespace=$(get namespace)
  get relay_testing_values > "$work/relay-testing.inline.yaml"
  get operator_a_values > "$work/operator-a.inline.yaml"
  get operator_b_values > "$work/operator-b.inline.yaml"
else
  [[ "$image" =~ ^[^@[:space:]]+:[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] || die "--image must be repository:tag"
  [[ "$agents" =~ ^[0-9]+$ ]] || die "--agents must be a whole number"
  [ -n "$stop_time" ] || die "--stop-time is required, such as 2030-01-31T18:00:00Z"
  image_values=$(jq -n --arg image "$image" '{ repository: ($image | sub(":[^:]*$"; "")), tag: ($image | sub("^.*:"; "")) }')
  jq -n --argjson image "$image_values" --arg time "$stop_time" '{ $image, stop: { $time } }' > "$work/relay-testing.inline.yaml"
  jq -n --argjson image "$image_values" '{ global: { aztecImage: $image } }' > "$work/operator-a.inline.yaml"
  jq -n --argjson image "$image_values" --argjson agents "$agents" \
    '{ global: { aztecImage: $image }, agent: { replicaCount: $agents } }' > "$work/operator-b.inline.yaml"
fi

[[ "$environment" == */* ]] || environment="$module/environments/$environment"
[ -d "$environment/values" ] || die "There is no environment in $environment"
namespace="${namespace:-relayers-$(basename "$environment")}"

settings=$(jq -e --arg profile "$profile" '.[$profile]' "$module/modules/relayers/profiles.json") || die "There is no profile '$profile'"

# Args: operator
values_files() {
  jq -r --arg operator "$1" --arg environment "$environment/values" --arg spartan "$spartan" '
    .[$operator][] | if startswith("environment/") then $environment + ltrimstr("environment") else "\($spartan)/\(.)" end
  ' <<< "$settings"
}

mapfile -t files_a < <(values_files operator-a)
mapfile -t files_b < <(values_files operator-b)

# Terraform keeps these files in its state as they are, with their comments, also if no chart uses a value. So look for
# secrets before anything reads them, and never print what was found.
leaks=""
while read -r file; do
  yq -o=json '.' < "$file" > "$work/input.json"
  leaks+=$(jq -r --rawfile text "$file" --arg file "$(basename "$file")" -f "$spartan/scripts/find_secrets.jq" "$work/input.json")$'\n'
done < <(printf '%s\n' "$environment"/values/*.yaml "${files_a[@]}" "${files_b[@]}" | sort -u)
fail_with() {
  echo "The relayers cannot be deployed with these values:" >&2
  while read -r problem; do [ -z "$problem" ] || echo "- $problem" >&2; done <<< "$1"
  exit 1
}
[ -z "${leaks//$'\n'/}" ] || fail_with "$leaks"

# Args: release, chart, then files with values
render() {
  local release=$1 chart=$2 file args=()
  shift 2
  for file in "$@" "$work/$release.inline.yaml"; do args+=(-f "$file"); done
  helm template "$release" "$spartan/$chart" --namespace "$namespace" "${args[@]}" \
    > "$work/$release.yaml" 2> "$work/errors" || die "$release: $(grep -v '^walk.go\|^$\|^Use --debug' "$work/errors")"
  yq -o=json -I0 '.' < "$work/$release.yaml" | jq -s 'map(select(. != null))' > "$work/$release.json"
}

render relay-testing aztec-relay-testing "$environment/values/relay-testing.yaml"
render operator-a aztec-node "${files_a[@]}"
render operator-b aztec-prover-stack "${files_b[@]}"

manifest="$work/no-manifest.json"
echo null > "$manifest"
[ ! -f "$environment/relay-manifest.json" ] || manifest="$environment/relay-manifest.json"

# The values of the first release have the declared accounts and the names of the secrets in GCP.
yq -o=json '.' < "$environment/values/relay-testing.yaml" > "$work/declared.json"
for release in relay-testing operator-a operator-b; do yq -o=json '.' < "$work/$release.inline.yaml" > "$work/$release.inline.json"; done

problems=$(jq -rn -f "$spartan/scripts/check_relayers.jq" \
  --argjson profile "$settings" \
  --slurpfile manifest "$manifest" \
  --slurpfile declared "$work/declared.json" \
  --slurpfile testingInline "$work/relay-testing.inline.json" \
  --slurpfile proverInline "$work/operator-b.inline.json" \
  --slurpfile testing "$work/relay-testing.json" \
  --slurpfile a "$work/operator-a.json" \
  --slurpfile b "$work/operator-b.json")

[ -z "$problems" ] || fail_with "$problems"

if [ -n "$output" ]; then
  mkdir -p "$output"
  cp "$work"/{relay-testing,operator-a,operator-b}.yaml "$output/"
fi
if "$terraform"; then echo '{"problems":""}'; else echo "The profile $profile passes all the checks"; fi
