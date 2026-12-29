# Checks what check_relayers.sh rendered, and prints a line for each problem.
#
# The environment of each container is computed as Kubernetes does it: each source in `envFrom` in order, and then `env`,
# where the last one wins. What comes from a Secret has no value here, only the name of the Secret, so a setting that is
# compared with something fails if it comes from there.

def need(condition; message): if condition then empty else message end;

def is_address: type == "string" and test("^0x[0-9a-fA-F]{40}$") and (test("^0x0{40}$") | not);
def is_app: test("^0x[0-9a-fA-F]{64}$") and (test("^0x0{64}$") | not);
def is_integer: type == "string" and test("^(0|[1-9][0-9]*)$");
def is_positive: is_integer and . != "0";
def is_dns_name: test("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$");
def has_duplicates: (map(ascii_downcase) | unique | length) != length;
def split_list: split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(. != ""));

($testing[0] + $a[0] + $b[0]) as $objects |
$manifest[0] as $manifest |
$declared[0] as $declared |
$declared.accounts as $accounts |

def find($kind; $name): first($objects[] | select(.kind == $kind and .metadata.name == $name)) // null;
def pod: .spec.template.spec;
def main: pod.containers[0];

def source_env:
  if .configMapRef then find("ConfigMap"; .configMapRef.name).data // {} | map_values({ value: . })
  else .secretRef.name as $name | find("ExternalSecret"; $name).spec.target.template.data // {} | map_values({ secret: $name })
  end;

def full_env:
  (reduce (.envFrom[]? | source_env) as $source ({}; . + $source)) +
  (reduce .env[]? as $var ({}; .[$var.name] =
    if $var.valueFrom.secretKeyRef then { secret: $var.valueFrom.secretKeyRef.name }
    elif $var.valueFrom then { field: true }
    else { value: ($var.value // "") } end));

# Whether the data directory is in the volume of the StatefulSet. Another mount inside of that one would win over it.
def keeps_data:
  . as $workload | main as $container | ($container | full_env.DATA_DIRECTORY.value // "") as $directory |
  ($container.volumeMounts // [] | map(select((.mountPath | rtrimstr("/")) as $path | $directory == $path or ($directory | startswith($path + "/")))) |
    max_by(.mountPath | rtrimstr("/") | length)) as $mount |
  ($directory | test("^/") and (split("/") | index("..") == null)) and $mount.name == "data" and $mount.readOnly != true and
  ($workload.spec.volumeClaimTemplates // [] | any(.metadata.name == "data"));

find("StatefulSet"; "operator-a") as $nodeA |
find("StatefulSet"; "operator-b-node") as $nodeB |
find("StatefulSet"; "operator-b-broker") as $broker |
find("Deployment"; "operator-b-agent") as $agent |
find("Deployment"; "relay-testing-server") as $server |
find("CronJob"; "relay-testing-stop-agents") as $stop |

($nodeA | main | full_env | .NETWORK.value) as $network |
({ testnet: { name: "sepolia", chainId: "11155111" }, mainnet: { name: "mainnet", chainId: "1" } }[$network // ""] // {}) as $target |

# What both operators need.
def check_relayer($name; $workload; $declaredAccounts; $keysSecret):
  ($workload | main | full_env) as $env |
  $profile.routes[$name] as $route |
  ($workload | pod.initContainers // [] | map(select(.name == "setup-relayer-keystore"))[0] // {} | full_env) as $setup |

  need($env.RELAYER_ENABLED.value == "true"; "the relayer is not enabled"),
  need($manifest == null or (($env.RELAYER_VAULT_ADDRESS.value // "" | ascii_downcase) == ($manifest.vault // "none" | ascii_downcase));
    "RELAYER_VAULT_ADDRESS is not the vault in the relay manifest"),
  need(($setup.RELAYER_PAYEE_ADDRESS.value // "" | ascii_downcase) == ($declaredAccounts.payee // "none" | ascii_downcase);
    "the payee of the relayer is not the declared one"),
  need($setup.MNEMONIC.secret == $keysSecret; "the keys of the relayer do not come from \($keysSecret)"),
  need($workload | pod.initContainers // [] | any(.name == "check-payee" and .command[2] == "bash /extra-scripts/check-payee.sh" and
      (full_env | .MNEMONIC.secret == $keysSecret and .PAYEE_KEY_INDEX.value == "20"));
    "nothing checks that the payee is of its mnemonic"),
  need($setup.RELAYER_PUBLISHER_COUNT.value == ($declaredAccounts.relayerPublishers | length | tostring);
    "the number of publishers of the relayer is not that of the declared ones"),
  need(($declaredAccounts.relayerPublishers | length) >= 2; "the relayer needs two publishers, so that settlements do not wait for executions"),
  need($workload | main.command | join("\n") | contains("bash /extra-scripts/check-accounts.sh || exit 1\n"); "the node does not check its accounts before it starts"),
  (["RELAYER_PUBLISHER_PRIVATE_KEYS", "RELAYER_PUBLISHER_ADDRESSES", "PROVER_PUBLISHER_PRIVATE_KEY", "PROVER_PUBLISHER_PRIVATE_KEYS"][] |
    select($env[.]) | "\(.) is set, and the accounts can only come from the keystore, which is checked"),

  need($env.RELAYER_EXECUTION_ROUTE.value == $route; "RELAYER_EXECUTION_ROUTE is not \($route), as the profile says"),
  need(($env.RELAYER_ALLOWED_APPS.value // "" | split_list) | length > 0 and all(is_app) and (has_duplicates | not);
    "RELAYER_ALLOWED_APPS must be a list of L2 addresses, and not empty"),
  need(($env.RELAYER_ALLOWED_HTTP_HOSTS.value // "" | split_list) | length > 0 and all(is_dns_name);
    "RELAYER_ALLOWED_HTTP_HOSTS must be a list of exact DNS names, and not empty"),
  need(($env.RELAYER_ALLOWED_HTTP_HOSTS.value // "" | split_list) | index($declared.server.host) != null;
    "RELAYER_ALLOWED_HTTP_HOSTS does not have the host of the HTTPS service"),
  need($env.RELAYER_VANILLA_ENABLED | . == null or .value == "true"; "RELAYER_VANILLA_ENABLED is not true, so most requests of the test never run"),
  need($env.RELAYER_APP_SERVERS_ENABLED.value == "true"; "RELAYER_APP_SERVERS_ENABLED is not true, so requests that need a server never run"),
  (["RELAYER_MAX_EXPOSURE_WEI", "RELAYER_EXPOSURE_REFILL_ID"][] | select($env[.]) | "\(.) does not exist any more. Use RELAYER_MAX_IN_FLIGHT_WEI"),

  (if $route == "none" then
    ["RELAYER_MAX_IN_FLIGHT_WEI", "RELAYER_EXECUTION_TIMING", "RELAYER_PRIVATE_RPC_URL", "RELAYER_PRIVATE_RPC_FAST",
      "RELAYER_PRIVATE_RPC_MAX_BLOCKS", "RELAYER_PRIVATE_RPC_AUTH_KEY", "RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS"][] |
      select($env[.]) | "\(.) is set, but this operator does not execute"
  else
    need($env.RELAYER_EXECUTION_TIMING.value == "l1-checkpoint"; "RELAYER_EXECUTION_TIMING must be l1-checkpoint"),
    need($env.RELAYER_MAX_IN_FLIGHT_WEI.value | is_positive; "RELAYER_MAX_IN_FLIGHT_WEI must be more than 0 for whoever executes"),
    need($env.RELAYER_MIN_PROFIT_WEI.value | is_integer; "RELAYER_MIN_PROFIT_WEI must be set"),
    if $route == "private" then
      need($env.RELAYER_PRIVATE_RPC_URL.secret == "private-rpc"; "RELAYER_PRIVATE_RPC_URL does not come from its Secret"),
      need($env.RELAYER_PRIVATE_RPC_FAST.value | . == "true" or . == "false"; "RELAYER_PRIVATE_RPC_FAST must be set to true or false"),
      need($env.RELAYER_PRIVATE_RPC_MAX_BLOCKS.value | is_positive and tonumber <= 25; "RELAYER_PRIVATE_RPC_MAX_BLOCKS must be set, from 1 to 25"),
      need($env.RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS.value == "true"; "RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS must be true, so that the refunds of Flashbots go to the payee")
    else
      ["RELAYER_PRIVATE_RPC_URL", "RELAYER_PRIVATE_RPC_FAST", "RELAYER_PRIVATE_RPC_MAX_BLOCKS", "RELAYER_PRIVATE_RPC_AUTH_KEY",
        "RELAYER_PRIVATE_RPC_DELEGATE_REFUNDS"][] | select($env[.]) | "\(.) is set, but the route is not private"
    end
  end),

  need($env.RELAYER_SETTLEMENT_MAX_AGE_S.value | is_positive and tonumber <= 86400;
    "RELAYER_SETTLEMENT_MAX_AGE_S must be a day or less, so that the run can finish"),
  need($env.RELAYER_SETTLEMENT_AMOUNT_WEI.value | is_positive and tonumber <= 10000000000000000;
    "RELAYER_SETTLEMENT_AMOUNT_WEI must be 0.01 ETH or less, so that the run can finish"),
  need($env.RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI.value // "" | test("^[0-9.]+$") and tonumber > 0 and tonumber <= 100;
    "RELAYER_SETTLEMENT_MAX_GAS_PRICE_GWEI must be set, up to 100"),
  need($env.AZTEC_ADMIN_API_KEY_HASH.secret == "admin-api" and ($env.AZTEC_DISABLE_ADMIN_API_KEY | not); "the admin API needs its key"),
  need($workload.spec.replicas == 1; "there must be one node, since two would use the same accounts");

def check_nodes:
  ({ "operator-a": $nodeA, "operator-b-node": $nodeB, "operator-b-broker": $broker, "operator-b-agent": $agent } | to_entries[]) |
  .key as $name | .value as $workload | ($workload | main) as $container | ($container | full_env) as $env |
  need($env.L1_CHAIN_ID.value == $target.chainId; "\($name): L1_CHAIN_ID is not \($target.chainId)"),
  need($env.NETWORK.value == $network; "\($name): the network is not \($network)"),
  need($env.ROLLUP_VERSION.value | is_positive; "\($name): ROLLUP_VERSION must be the number of the rollup, and not canonical"),
  need($manifest == null or $env.ROLLUP_VERSION.value == ($manifest.rollupVersion | tostring); "\($name): ROLLUP_VERSION is not that of the relay manifest"),
  need($env.PROVER_REAL_PROOFS.value == "true"; "\($name): PROVER_REAL_PROOFS is not true"),
  need($env.PROVER_NODE_SAME_BLOCK_PUBLISH | . == null or .value == "off"; "\($name): PROVER_NODE_SAME_BLOCK_PUBLISH must be off, since it is experimental"),
  need($container.command | join("\n") | contains("\"start\" \({ "operator-a": "--node", "operator-b-node": "--prover-node", "operator-b-broker": "--prover-broker", "operator-b-agent": "--prover-agent" }[$name]))\n");
    "\($name): runs something other than its role, or has options that win over its settings"),
  ($env | keys[] | select(startswith("L1_BUILDER_") and ($name != "operator-b-node" or $profile.bundles != true)) |
    "\($name): \(.) is set, and only the prover node of a profile with bundles can have builders"),
  need(($container.envFrom // [] | map(.secretRef.name // empty)) | all(find("ExternalSecret"; .) != null);
    "\($name): takes its environment from a Secret that this deployment does not make"),
  need(($container.envFrom // [] | map(.configMapRef.name // empty)) | all(find("ConfigMap"; .) != null);
    "\($name): takes its environment from a ConfigMap that this deployment does not make"),
  (if $name == "operator-b-agent" then empty else
    need($env.ETHEREUM_HOSTS.secret == "l1" and $env.L1_CONSENSUS_HOST_URLS.secret == "l1"; "\($name): the L1 endpoints do not come from their Secret"),
    need($workload | keeps_data; "\($name): its data is not in its volume, so it would lose it when it restarts")
  end);

def check_prover:
  ($nodeB | main | full_env) as $env |
  need($env.PROVER_NODE_DISABLE_FULL_EPOCH_PROVING.value == "true"; "PROVER_NODE_DISABLE_FULL_EPOCH_PROVING is not true, so it would prove whole epochs"),
  need($env.RELAYER_PARTIAL_PROOFS_ENABLED.value == ($profile.retiring != true | tostring);
    "RELAYER_PARTIAL_PROOFS_ENABLED is not \($profile.retiring != true), as the profile says"),
  need($profile.retiring != true or $agent.spec.replicas == 0; "there must be no agents while the relayers retire"),
  need($env.RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI.value | is_integer; "RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI must be set"),
  need(($env.PROVER_LATENCY_TIPS_ALLOWED_APPS.value // "" | split_list) | length > 0 and all(is_app) and (has_duplicates | not);
    "PROVER_LATENCY_TIPS_ALLOWED_APPS must be a list of L2 addresses, and not empty"),
  need($accounts.b.proverPublishers | length >= 3; "the prover needs three publishers: one for a proof, one that stays free, and one in case that a bundle that missed keeps another"),
  need($env.PUBLISHERS_PER_PROVER.value == ($accounts.b.proverPublishers | length | tostring); "PUBLISHERS_PER_PROVER is not the number of declared publishers of the prover"),
  need($env.PROVER_NODE_DISABLE_PROOF_PUBLISH.value == "false"; "PROVER_NODE_DISABLE_PROOF_PUBLISH must be false"),
  (["PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS", "PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS"][] | select($env[.]) |
    "\(.) is set, and the proofs must go through the forwarder of the vault"),
  need($env.PROVER_NODE_PROOF_ROUTE.value == "ordinary"; "PROVER_NODE_PROOF_ROUTE must be ordinary, since no profile offers proofs alone to private endpoints"),
  (["PROVER_NODE_DISCRETIONARY_FALLBACK", "RELAYER_PROOF_BUNDLES_MIN_WINDOW_SHARE"][] | select($env[.]) |
    "\(.) is set, and the node does not start with it, since it does not exist any more"),
  need($env.MNEMONIC.secret == "operator-b-keys"; "the keys of the prover do not come from operator-b-keys"),
  need(($env.RELAYER_PROOF_BUNDLES_ENABLED.value // "false") == ($profile.bundles | tostring); "RELAYER_PROOF_BUNDLES_ENABLED is not \($profile.bundles), as the profile says"),
  (if $profile.bundles then
    (["L1_BUILDER_BUILDERNET_URL", "L1_BUILDER_BUILDERNET_AUTH_KEY"][] | need($env[.].secret == "proof-bundles"; "\(.) does not come from its Secret")),
    need($env.L1_BUILDER_IDS.value == "BUILDERNET"; "L1_BUILDER_IDS must be BUILDERNET, the only builder of the profile"),
    need($env.L1_BUILDER_BUILDERNET_USES.value == "joint"; "L1_BUILDER_BUILDERNET_USES must be joint, for proofs with exits and nothing else"),
    need($env.L1_BUILDER_BUILDERNET_DROPPING_TX_HASHES.value == "true"; "L1_BUILDER_BUILDERNET_DROPPING_TX_HASHES must be true, so that an exit that fails does not take the proof with it")
  else empty end),
  need($env.PROVER_AGENT_COUNT.value == "0"; "PROVER_AGENT_COUNT must be 0, since nothing stops an agent inside of the prover node"),
  need($agent.spec.replicas == $proverInline[0].agent.replicaCount; "the number of agents is not the one that was asked for"),
  need($objects | all(.kind != "ScaledObject" and .kind != "HorizontalPodAutoscaler"); "the agents have an autoscaler, which would undo the stop");

def check_not_a_prover:
  ($nodeA | main) as $container | ($container | full_env) as $env |
  need($container.command | join("\n") | contains("--prover") | not; "operator-a: must not have a prover"),
  need(($env.RELAYER_PARTIAL_PROOFS_ENABLED.value // "false") == "false" and ($env.RELAYER_PROOF_BUNDLES_ENABLED.value // "false") == "false";
    "operator-a: partial proofs and bundles need a prover"),
  need($env.MNEMONIC | not; "operator-a: the node must not have the mnemonic, only the accounts of its relayer");

def check_accounts:
  ([
    { role: "payee of A", address: $accounts.a.payee },
    { role: "payee of B", address: $accounts.b.payee },
    { role: "prover ID", address: $accounts.b.proverId },
    ($accounts.a.relayerPublishers[]? | { role: "relayer publisher of A", address: . }),
    ($accounts.b.relayerPublishers[]? | { role: "relayer publisher of B", address: . }),
    ($accounts.b.proverPublishers[]? | { role: "prover publisher of B", address: . }),
    ($accounts.others // {} | to_entries[] | { role: .key, address: .value })
  ]) as $roles |
  ($roles[] | select(.address | is_address | not) | "the account of the \(.role) must be an L1 address"),
  ($roles + [$manifest // {} | { role: "vault", address: .vault }, { role: "proof forwarder", address: .proofForwarder } | select(.address)]
    | map(select(.address | is_address)) | group_by(.address | ascii_downcase)[] | select(length > 1) |
    "\(map(.role) | join(" and ")) are the same account"),
  (["deployer", "requester", if $target.name == "mainnet" then "bundleSigner" else empty end][] |
    select($accounts.others[.] == null) | "the account of the \(.) must be declared"),
  ($declared.secrets | [.operatorAMnemonic, .operatorBMnemonic, .adminApiKey, .privateRpcUrl, .proofBundles.url, .proofBundles.authKey] | map(select(. != null and . != "")) |
    need(has_duplicates | not; "two roles have the same secret in GCP"));

def check_manifest:
  if $manifest == null then "relay-manifest.json is missing in the environment. Deploy the contracts first"
  else
    need($manifest.l1ChainId | tostring == $target.chainId; "the relay manifest is of another L1 chain"),
    need($manifest.factoryKind == "development"; "the relay manifest is not of a development deployment"),
    need($manifest.proofForwarder | is_address; "the relay manifest has no proof forwarder, so the proofs would not go through it")
  end;

def check_route:
  ($profile.routes | to_entries | map(select(.value != "none"))) as $executors |
  need($target.name; "the network is not testnet or mainnet"),
  need($target.name as $name | $profile.environments | index($name) != null; "this profile is not for \($network)"),
  need($executors | length > 0 or $profile.retiring == true; "nobody executes in this profile"),
  if $target.name == "mainnet" then
    need($executors | all(.value == "private"); "on mainnet, executions can only be private"),
    need($executors | length <= 1; "on mainnet, only one operator can execute at a time")
  else empty end;

def check_server:
  ($objects | map(select(.kind == "Ingress"))) as $ingresses |
  need($server.spec.replicas == 1; "the HTTPS service must have one replica, since it counts failures in memory"),
  need($ingresses | length == 1; "only the HTTPS service can have an ingress"),
  need($declared.server.host | is_dns_name; "the host of the HTTPS service must be a DNS name"),
  need($ingresses[0].metadata.annotations["kubernetes.io/ingress.allow-http"] == "false"; "the HTTPS service must not take HTTP"),
  need([$objects[] | select(.kind == "ManagedCertificate") | .spec.domains[]] == [$declared.server.host]; "the certificate is not of the host of the HTTPS service"),
  need(($objects | map(select(.kind == "Service"))) | all((.spec.type // "ClusterIP") == "ClusterIP"); "a service is reachable from outside of the cluster");

def check_stop:
  $testingInline[0].stop.time as $time |
  need($time | test("^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ$") and (try fromdateiso8601 catch null) != null; "the stop time must be in UTC, such as 2030-01-31T18:00:00Z"),
  need($stop.spec.suspend != true and $stop.metadata.annotations["aztec.network/stop-time"] == $time; "nothing stops the agents at the stop time"),
  need(($declared.stop.deployment // "operator-b-agent") == $agent.metadata.name; "what stops at the stop time are not the agents"),
  need([$objects[] | select(.kind == "Role" and .metadata.name == "relay-testing-stop-agents") | .rules[].resourceNames] == [["operator-b-agent"]];
    "what stops the agents must be able to change them, and nothing else");

def check_secrets:
  ["ClusterRole", "ClusterRoleBinding", "ConfigMap", "CronJob", "Deployment", "Ingress", "Role", "RoleBinding", "Service", "ServiceAccount",
    "StatefulSet", "BackendConfig", "ManagedCertificate", "ExternalSecret"] as $kinds |
  ($objects[] | select(.kind as $kind | $kinds | index($kind) | not) |
    if .kind == "Secret" then "the Secret \(.metadata.name) has its values in the release"
    elif .kind | . == "ScaledObject" or . == "HorizontalPodAutoscaler" then empty
    else "\(.kind) \(.metadata.name) is not something that this deployment has" end),
  ($declared.secrets | del(.store) | .. | strings | select(. != "" and (test("^[a-z][a-z0-9-]{0,99}$") | not)) |
    "secrets has something that is not the name of a GCP secret"),
  ($nodeA, $nodeB, $broker, $agent | .metadata.name as $name | pod | (.containers + (.initContainers // []))[] | full_env | to_entries[] |
    select((.key != "AZTEC_DISABLE_ADMIN_API_KEY") and (.key | test("PRIVATE_KEYS?$|MNEMONIC$|SECRET$|PASSWORD$|TOKEN$|AUTH_KEY$|API_KEYS?$|API_KEY_HEADERS$|^ETHEREUM_.*HOSTS$|_HOST_URLS$|PRIVATE_RPC_URL$|^L1_BUILDER_.*_URL$|SCREENING_URL$")) and (.value.value // "") != "") |
    "\($name): \(.key) has its value in the release, and it can be a secret");

def check_images:
  ($proverInline[0].global.aztecImage | "\(.repository):\(.tag)") as $image |
  need($image | test(":latest$") | not; "the image needs an exact tag, and not latest"),
  need([$nodeA, $nodeB, $broker, $agent, $server | pod | .containers[0].image, (.initContainers // [])[].image] | unique == [$image];
    "all the nodes, the agents and the HTTPS service must have the image that was asked for");

[
  check_manifest,
  check_route,
  check_nodes,
  (check_relayer("operator-a"; $nodeA; $accounts.a; "operator-a-keys") | "operator-a: \(.)"),
  check_not_a_prover,
  (check_relayer("operator-b"; $nodeB; $accounts.b; "operator-b-keys") | "operator-b: \(.)"),
  (check_prover | "operator-b: \(.)"),
  check_accounts,
  check_server,
  check_stop,
  check_secrets,
  check_images
] | unique[]
