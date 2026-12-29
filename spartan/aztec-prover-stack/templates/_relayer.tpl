{{/*
What the relayer does: `execute`, `prove`, `both`, `collect`, or nothing if it is off. YAML takes `off` without quotes for
false. Its context is `relayer`.
*/}}
{{- define "prover.relayer.mode" -}}
{{- $mode := (. | default dict).mode -}}
{{- if not (or (kindIs "invalid" $mode) (has (toString $mode) (list "" "off" "false"))) -}}{{- $mode -}}{{- end -}}
{{- end -}}

{{/*
Checks the settings of the relayer and of the scheduler of partial proofs, and that they do not contradict those of the
Oxide sidecar. Runs whether they are on or off. Its context is the `node` subchart.
*/}}
{{- define "prover.relayer.validate" -}}
{{- $r := .Values.node.relayer | default dict -}}
{{- $partialProofs := $r.partialProofs | default dict -}}
{{- $mode := include "prover.relayer.mode" $r -}}
{{- $executes := has $mode (list "execute" "both") -}}
{{- $scheduler := has $mode (list "prove" "both") -}}
{{- $sidecar := .Values.node.oxideSidecar.enabled -}}
{{- $env := mergeOverwrite (dict) .Values.global.aztecEnv .Values.node.env -}}

{{- $advice := "Set relayer.mode to off, execute, prove (for proofs that latency tips pay for), both, or collect (to only settle and collect)" -}}
{{- if or (hasKey $r "enabled") (hasKey $partialProofs "enabled") -}}
{{- fail (printf "relayer.enabled and relayer.partialProofs.enabled do not exist any more. %s" $advice) -}}
{{- end -}}
{{- if and $mode (not (has $mode (list "execute" "prove" "both" "collect"))) -}}{{- fail (printf "relayer.mode cannot be %s. %s" $mode $advice) -}}{{- end -}}
{{- $known := list "mode" "vaultAddress" "payeeAddress" "executionRoute" "minProfitWei" "publisherKeyIndexStart" "publisherCount" "proofForwarderAddress" "partialProofs" "env" -}}
{{- range $key := keys $r | sortAlpha -}}
{{- if not (has $key $known) -}}{{- fail (printf "relayer.%s is not a setting. Use one of %s, or relayer.env for other RELAYER_* variables" $key (join ", " $known)) -}}{{- end -}}
{{- end -}}
{{- $knownPartial := list "minProfitWei" "provingTimeSeconds" -}}
{{- range $key := keys $partialProofs | sortAlpha -}}
{{- if not (has $key $knownPartial) -}}{{- fail (printf "relayer.partialProofs.%s is not a setting. Use one of %s" $key (join ", " $knownPartial)) -}}{{- end -}}
{{- end -}}
{{- range $key := keys $env | sortAlpha -}}
{{- if hasPrefix "RELAYER_" $key -}}{{- fail (printf "set %s through node.relayer, not through node.env or global.aztecEnv, which the chart does not check" $key) -}}{{- end -}}
{{- end -}}

{{- range $key := keys (mergeOverwrite (dict) $env ($r.env | default dict)) | sortAlpha -}}
{{- if regexMatch "^(L1_BUILDER_.*_(URL|AUTH_KEY)|PROVER_NODE_PRIVATE_RPC_URL)$" $key -}}{{- fail (printf "%s can hold a secret. Put it in a Kubernetes Secret, and add the name of that Secret to node.envFrom.secrets" $key) -}}{{- end -}}
{{- end -}}

{{- $secrets := list "RELAYER_PUBLISHER_PRIVATE_KEYS" "RELAYER_PRIVATE_RPC_URL" "RELAYER_PRIVATE_RPC_AUTH_KEY" "RELAYER_SCREENING_URL" "RELAYER_SCREENING_API_KEY" -}}
{{- $managed := include "prover.relayer.managedEnv" $r | fromJson -}}
{{- range $key := keys ($r.env | default dict) | sortAlpha -}}
{{- if not (hasPrefix "RELAYER_" $key) -}}{{- fail (printf "relayer.env.%s is not a setting of the relayer. Set it in node.env" $key) -}}{{- end -}}
{{- if has $key $secrets -}}{{- fail (printf "relayer.env.%s can hold a secret. Put it in a Kubernetes Secret, and add the name of that Secret to node.envFrom.secrets" $key) -}}{{- end -}}
{{- if has $key (list "RELAYER_ENABLED" "RELAYER_PARTIAL_PROOFS_ENABLED") -}}{{- fail (printf "%s does not exist any more. %s" $key $advice) -}}{{- end -}}
{{- if has $key (list "RELAYER_MAX_EXPOSURE_WEI" "RELAYER_EXPOSURE_REFILL_ID") -}}{{- fail (printf "%s does not exist any more. Set RELAYER_MAX_IN_FLIGHT_WEI in relayer.env instead, which limits what is committed to executions at once" $key) -}}{{- end -}}
{{- if has $key (list "RELAYER_RETRY_INITIAL_DELAY_MS" "RELAYER_RETRY_MAX_DELAY_MS") -}}{{- fail (printf "%s does not exist any more. Remove it from relayer.env" $key) -}}{{- end -}}
{{- if hasKey $managed $key -}}{{- fail (printf "relayer.env.%s has its own setting in relayer. Use that one, which the chart checks" $key) -}}{{- end -}}
{{- end -}}

{{- if and $scheduler $sidecar -}}
{{- fail (printf "oxideSidecar.enabled is true and relayer.mode is %s, and only one of them can ask for proofs of part of an epoch. Set oxideSidecar.enabled to false to use the scheduler of the node, or relayer.mode to execute or collect to keep the sidecar" $mode) -}}
{{- end -}}
{{- if and $sidecar (or $r.proofForwarderAddress $env.PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS) -}}
{{- fail "oxideSidecar sends the proofs to its own contract, so a proof forwarder would have no effect. Set oxideSidecar.enabled to false, or remove the forwarder" -}}
{{- end -}}
{{- if and (or $scheduler $r.proofForwarderAddress) $env.PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS -}}
{{- fail "PROVER_NODE_PROOF_SUBMISSION_TARGET_ADDRESS cannot be set with relayer.mode prove or both, nor with relayer.proofForwarderAddress. Remove it from node.env and global.aztecEnv. Proofs then go through relayer.proofForwarderAddress, or the proof forwarder of the vault if that is not set" -}}
{{- end -}}

{{- if and (or $mode $r.proofForwarderAddress) $env.PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS -}}
{{- fail "Set relayer.proofForwarderAddress instead of PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS in node.env or global.aztecEnv, which would win over it" -}}
{{- end -}}
{{- $addresses := dict "vaultAddress" $managed.RELAYER_VAULT_ADDRESS "proofForwarderAddress" $managed.PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS "payeeAddress" $managed.RELAYER_PAYEE_ADDRESS -}}
{{- range $name, $address := $addresses -}}
{{- if and $address (or (not (regexMatch "^0x[0-9a-fA-F]{40}$" $address)) (eq $address "0x0000000000000000000000000000000000000000")) -}}
{{- fail (printf "relayer.%s must be a nonzero Ethereum address, in quotes" $name) -}}
{{- end -}}
{{- end -}}
{{- if and (or $r.vaultAddress $r.proofForwarderAddress) (not $mode) (not .Values.node.configMap.envEnabled) -}}
{{- fail "relayer.vaultAddress and relayer.proofForwarderAddress need node.configMap.envEnabled, since they are in that ConfigMap" -}}
{{- end -}}

{{- if $mode -}}
{{- if or (ne .Values.nodeType "prover-node") (ne (int .Values.replicaCount) 1) (not .Values.statefulSet.enabled) -}}
{{- fail "relayer requires a singleton prover-node StatefulSet, since only one node can use its accounts. Set replicaCount to 1 and statefulSet.enabled to true" -}}
{{- end -}}
{{- $hasClaim := false -}}
{{- range .Values.statefulSet.volumeClaimTemplates -}}
{{- if eq .metadata.name "data" -}}{{- $hasClaim = true -}}{{- end -}}
{{- end -}}
{{- if not (and .Values.persistence.enabled (or .Values.persistence.existingClaim $hasClaim)) -}}
{{- fail "relayer requires persistent data storage, since it records its L1 transactions there. Set persistence.enabled and either persistence.existingClaim or a data volumeClaimTemplate" -}}
{{- end -}}
{{- if not .Values.node.configMap.envEnabled -}}
{{- fail "relayer requires node.configMap.envEnabled, since its settings are in that ConfigMap" -}}
{{- end -}}
{{- $mnemonicSecret := .Values.node.secret.mnemonicSecretName -}}
{{- if and $mnemonicSecret .Values.node.secret.mnemonic -}}
{{- fail "node.secret.mnemonic and node.secret.mnemonicSecretName are both set, so it is not clear where the L1 accounts come from. Remove one of them" -}}
{{- else if $mnemonicSecret -}}
{{- $isInEnv := false -}}
{{- range .Values.node.envFrom.secrets -}}
{{- if eq (toString .name) $mnemonicSecret -}}{{- $isInEnv = true -}}{{- end -}}
{{- end -}}
{{- if not $isInEnv -}}
{{- fail (printf "the prover node also needs the mnemonic in node.secret.mnemonicSecretName, for its own accounts. Add %s to node.envFrom.secrets" $mnemonicSecret) -}}
{{- end -}}
{{- else if not (and .Values.node.secret.envEnabled .Values.node.secret.mnemonic) -}}
{{- fail "relayer requires a mnemonic, to derive its L1 accounts. Set node.secret.mnemonic with node.secret.envEnabled, or node.secret.mnemonicSecretName" -}}
{{- end -}}
{{- if and $executes (not $addresses.payeeAddress) -}}{{- fail (printf "relayer.payeeAddress is required with relayer.mode %s" $mode) -}}{{- end -}}
{{- /* The node has a default for some rollups, and checks the payee against it. A blank value is likely a mistake. */ -}}
{{- if and (not $addresses.vaultAddress) (not (kindIs "invalid" $r.vaultAddress)) -}}
{{- fail "relayer.vaultAddress is empty. Set it to the relay vault, or remove it to use the default of the node version" -}}
{{- end -}}
{{- if and $addresses.vaultAddress $addresses.payeeAddress (eq (lower $addresses.payeeAddress) (lower $addresses.vaultAddress)) -}}{{- fail "relayer.payeeAddress is the vault, which cannot be paid. Set another address" -}}{{- end -}}
{{- $relayerEnv := $r.env | default dict -}}
{{- if $executes -}}
{{- $routes := list "protect" "builders" "public" -}}
{{- $route := $managed.RELAYER_EXECUTION_ROUTE | default "protect" -}}
{{- if not (has $route $routes) -}}{{- fail (printf "relayer.executionRoute has to be one of %s. It is protect if it is not set. To not execute requests, set relayer.mode to prove or collect" (join ", " $routes)) -}}{{- end -}}
{{- $chainId := .Values.global.customAztecNetwork.l1ChainId | default $env.L1_CHAIN_ID | default 0 -}}
{{- if and (eq $route "public") (or (eq (int $chainId) 1) (eq .Values.global.aztecNetwork "mainnet")) -}}
{{- fail "relayer.executionRoute public is not available on mainnet, where others would copy the transactions. Set it to protect or builders" -}}
{{- end -}}
{{- $hasSecret := false -}}
{{- range .Values.node.envFrom.secrets -}}
{{- if .name -}}{{- $hasSecret = true -}}{{- end -}}
{{- end -}}
{{- /* The node has an endpoint for mainnet and Sepolia. If the chart does not know the chain, the node checks this. */ -}}
{{- if and (eq $route "protect") (not $hasSecret) (not (has (int $chainId) (list 0 1 11155111))) -}}
{{- fail "relayer.executionRoute protect requires RELAYER_PRIVATE_RPC_URL from a Kubernetes Secret on this L1 chain. Add the name of that Secret to node.envFrom.secrets, or set another route" -}}
{{- end -}}
{{- $timing := $relayerEnv.RELAYER_EXECUTION_TIMING | default "l1-checkpoint" -}}
{{- if and (ne $timing "l1-checkpoint") (not $relayerEnv.RELAYER_MAX_IN_FLIGHT_WEI) -}}
{{- fail (printf "RELAYER_EXECUTION_TIMING %s can lose what the executions cost. Set RELAYER_MAX_IN_FLIGHT_WEI in relayer.env to the most that you accept to have committed at once, or remove RELAYER_EXECUTION_TIMING" $timing) -}}
{{- end -}}
{{- end -}}

{{- $amounts := dict -}}
{{- if or $executes $managed.RELAYER_MIN_PROFIT_WEI -}}{{- $_ := set $amounts "minProfitWei" $managed.RELAYER_MIN_PROFIT_WEI -}}{{- end -}}
{{- if or $scheduler $managed.RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI -}}{{- $_ := set $amounts "partialProofs.minProfitWei" $managed.RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI -}}{{- end -}}
{{- if $managed.RELAYER_PARTIAL_PROOFS_PROVING_TIME_S -}}{{- $_ := set $amounts "partialProofs.provingTimeSeconds" $managed.RELAYER_PARTIAL_PROOFS_PROVING_TIME_S -}}{{- end -}}
{{- $_ := set $amounts "publisherKeyIndexStart" $r.publisherKeyIndexStart -}}
{{- $_ := set $amounts "publisherCount" $r.publisherCount -}}
{{- range $name, $amount := $amounts -}}
{{- if not (regexMatch "^(0|[1-9][0-9]*)$" (toString $amount)) -}}{{- fail (printf "relayer.%s requires an explicit nonnegative integer (use quoted strings)" $name) -}}{{- end -}}
{{- end -}}

{{- $first := int $r.publisherKeyIndexStart -}}
{{- $last := sub (add $first (int $r.publisherCount)) 1 -}}
{{- if lt (int $r.publisherCount) 1 -}}{{- fail "relayer.publisherCount must be at least 1. Use 2 or more, so that settlements do not wait for executions" -}}{{- end -}}
{{- $proverPublishers := int ($env.PUBLISHERS_PER_PROVER | default 1) -}}
{{- if hasKey $env "PUBLISHER_KEY_INDEX_START" -}}
{{- $firstProver := int $env.PUBLISHER_KEY_INDEX_START -}}
{{- $lastProver := sub (add $firstProver $proverPublishers) 1 -}}
{{- if and (le $first $lastProver) (ge $last $firstProver) -}}
{{- fail (printf "the relayer needs its own L1 accounts, but its key indices %d to %d include some of the publishers of the prover, %d to %d. Change relayer.publisherKeyIndexStart" $first $last $firstProver $lastProver) -}}
{{- end -}}
{{- end -}}
{{- $proverId := ternary $env.KEY_INDEX_START .Values.node.secret.mnemonicIndex (hasKey $env "KEY_INDEX_START") -}}
{{- if not (kindIs "invalid" $proverId) -}}
{{- if and (le $first (int $proverId)) (ge $last (int $proverId)) -}}
{{- fail (printf "the relayer needs its own L1 accounts, but its key indices %d to %d include that of the prover ID, %d. Change relayer.publisherKeyIndexStart" $first $last (int $proverId)) -}}
{{- end -}}
{{- end -}}

{{- if $scheduler -}}
{{- if lt $proverPublishers 2 -}}
{{- fail "relayer.mode prove and both need two publisher accounts or more for the prover, since one stays free for the proofs of whole epochs. Set PUBLISHERS_PER_PROVER to 2 or more in node.env, and fund them" -}}
{{- end -}}
{{- if has (lower (toString $env.PROVER_NODE_DISABLE_PROOF_PUBLISH)) (list "1" "true") -}}
{{- fail "relayer.mode prove and both need a prover node that publishes its proofs. Set PROVER_NODE_DISABLE_PROOF_PUBLISH to false" -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
Variables of the prover node that have their own setting in `relayer`, as a JSON object of strings, with null for those
without a value, for which the node has a default. Its context is `relayer`. If it is off, only the vault and its proof forwarder can have a value, since the
prover also records its proofs there without a relayer.
*/}}
{{- define "prover.relayer.managedEnv" -}}
{{- $r := . | default dict -}}
{{- $partialProofs := $r.partialProofs | default dict -}}
{{- $env := dict -}}
{{- $mode := include "prover.relayer.mode" $r -}}
{{- $_ := set $env "RELAYER_MODE" $mode -}}
{{- $_ := set $env "RELAYER_PAYEE_ADDRESS" $r.payeeAddress -}}
{{- /* The accounts are in the keystore. */ -}}
{{- $_ := set $env "RELAYER_PUBLISHER_ADDRESSES" nil -}}
{{- $_ := set $env "RELAYER_EXECUTION_ROUTE" $r.executionRoute -}}
{{- $_ := set $env "RELAYER_MIN_PROFIT_WEI" $r.minProfitWei -}}
{{- $_ := set $env "RELAYER_PARTIAL_PROOFS_MIN_PROFIT_WEI" $partialProofs.minProfitWei -}}
{{- $_ := set $env "RELAYER_PARTIAL_PROOFS_PROVING_TIME_S" $partialProofs.provingTimeSeconds -}}
{{- if not $mode -}}
{{- range $key := keys $env -}}{{- $_ := set $env $key nil -}}{{- end -}}
{{- end -}}
{{- $_ := set $env "RELAYER_VAULT_ADDRESS" $r.vaultAddress -}}
{{- $_ := set $env "PROVER_NODE_RELAY_PROOF_FORWARDER_ADDRESS" $r.proofForwarderAddress -}}
{{- range $key, $value := $env -}}
{{- $hasValue := not (or (kindIs "invalid" $value) (eq (toString $value) "")) -}}
{{- $_ := set $env $key (ternary (toString $value) nil $hasValue) -}}
{{- end -}}
{{- toJson $env -}}
{{- end -}}

{{/*
Environment of the relayer, for the ConfigMap of the prover node. Its context is `relayer`.
*/}}
{{- define "prover.relayer.env" -}}
{{- $r := . | default dict -}}
{{- $env := include "prover.relayer.managedEnv" $r | fromJson -}}
{{- if include "prover.relayer.mode" $r -}}{{- $_ := mergeOverwrite $env ($r.env | default dict) -}}{{- end -}}
{{- range $key, $value := $env }}
{{- if not (kindIs "invalid" $value) }}
{{ $key }}: {{ $value | quote }}
{{- end }}
{{- end -}}
{{- end -}}

{{/*
The variables with their own setting again, for the container of the prover node. A Secret in envFrom wins over the
ConfigMap, but not over these, so it cannot change what the chart checked. Its context is `relayer`.
*/}}
{{- define "prover.relayer.containerEnv" -}}
{{- range $key, $value := include "prover.relayer.managedEnv" . | fromJson }}
{{- if not (kindIs "invalid" $value) }}
- name: {{ $key }}
  value: {{ $value | quote }}
{{- end }}
{{- end }}
{{- end -}}

{{/*
Writes the L1 accounts of the relayer to the keystore directory that the prover node reads.
*/}}
{{- define "prover.relayer.initContainer" -}}
{{- $r := .Values.node.relayer | default dict -}}
{{- if include "prover.relayer.mode" $r }}
{{- $env := mergeOverwrite (dict) .Values.global.aztecEnv .Values.node.env }}
- name: setup-relayer-keystore
  image: {{ printf "%s:%s" (.Values.node.image.repository | default .Values.global.aztecImage.repository) (.Values.node.image.tag | default .Values.global.aztecImage.tag) | quote }}
  imagePullPolicy: {{ .Values.global.aztecImage.pullPolicy }}
  command:
    - /bin/bash
    - -c
    - |
      {{- .Files.Get "files/setup-relayer-keystore.sh" | nindent 6 }}
  env:
    - name: MNEMONIC
      valueFrom:
        secretKeyRef:
          name: {{ .Values.node.secret.mnemonicSecretName | default (printf "%s-env" (include "chart.fullname" .)) }}
          key: MNEMONIC
    - name: RELAYER_KEY_INDEX_START
      value: {{ $r.publisherKeyIndexStart | quote }}
    - name: RELAYER_PUBLISHER_COUNT
      value: {{ $r.publisherCount | quote }}
    - name: RELAYER_PAYEE_ADDRESS
      value: {{ $r.payeeAddress | default "" | quote }}
    - name: WEB3_SIGNER_URL
      value: {{ ternary $env.WEB3_SIGNER_URL .Values.web3signerUrl (hasKey $env "WEB3_SIGNER_URL") | default "" | quote }}
    - name: KEY_STORE_DIRECTORY
      value: /shared/config/keys
  volumeMounts:
    - name: shared
      mountPath: /shared
{{- end }}
{{- end -}}
