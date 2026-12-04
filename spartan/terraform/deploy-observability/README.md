# deploy-observability

Cluster-level telemetry for one GKE cluster, in the `observability` namespace.
Apply it once per cluster, before any network or root that sends telemetry.

| Component | Clusters | Address |
| --- | --- | --- |
| OTLP relay | both | `http://otel-relay.observability.svc.cluster.local:4318` |
| KEDA Prometheus | both | `http://otel-relay-prometheus.observability.svc.cluster.local:9090` |
| kubelet volume metrics | public (`KUBELET_METRICS_ENABLED`) | DaemonSet, exports to the relay |

```bash
cd spartan/terraform/deploy-observability
for cluster in public private; do
  terraform init -reconfigure -backend-config=$cluster.tfbackend
  terraform apply -var-file=$cluster.tfvars
done
```

## Relay

Producers send OTLP/HTTP to the relay without credentials. The relay attaches
the `otel-collector-api-key` bearer token from GCP Secret Manager and forwards
metrics and traces to `UPSTREAM_ENDPOINT` (default
`https://otel.aztec-labs.com`, which routes to the GCP collector until cutover
switches its DNS to Argus).

Logs are not relayed: forwarding them would ship node logs into Loki.

## KEDA Prometheus

Prover-agent autoscaling queries Prometheus for the broker's queue depth. The
relay tees `aztec.proving_queue.size` and `aztec.proving_queue.active_jobs_count`
to a single small Prometheus with a 6h in-memory retention. A network uses it by
setting `PROVER_AGENT_KEDA_ENABLED=true`; `deploy_network.sh` supplies the
address.

Series keep the producer's identity (`job`, `instance`) and `k8s_namespace_name`,
so relay replicas do not double count. It runs on `network` nodes with
`safe-to-evict: "true"` and starts empty after a reschedule: queues read 0 until
brokers next export (`OTEL_COLLECT_INTERVAL_MS`, 60s by default).

## Kubelet metrics

Reads each infra node's kubelet stats every minute and exports the `storage`
volume usage of the `ethereum` namespace (`k8s_volume_available_bytes`,
`k8s_volume_capacity_bytes`). The Ethereum storage alerts depend on these
series, and missing samples do not fire them.

`kubelet-metrics.yaml` holds its Helm values; it is rendered with
`templatefile`, so collector environment references are written `$${env:...}`.
The service account has `get` on `nodes/proxy`; extend the RBAC if another
receiver needs other Kubernetes APIs.

The namespace and release in `aztec-gke-public` were first created by
aztec-observability's `deploy-kubelet-metrics` root, whose state remains at
`kubelet-metrics-deploy/us-west1-a/aztec-gke-public/observability`.
`ADOPT_EXISTING_KUBELET_METRICS` imports them on the first apply. Never apply or
destroy from that old state.

## Producers

| Producer | Configured by |
| --- | --- |
| Aztec nodes, provers, bots, bootnodes | `OTEL_COLLECTOR_ENDPOINT` in `spartan/environments/*.env` |
| Network Kong collectors | `RPC_GATEWAY_KONG_OTEL_METRICS_ENDPOINT` in the same env files |
| Ethereum (reth, Lighthouse, Kong) collector | `deploy-ethereum` `OTEL_COLLECTOR_ENDPOINT` |
| kubelet volume metrics | this root |

## Verify

```bash
kubectl -n observability port-forward svc/otel-relay 8888 &
curl -s localhost:8888/metrics | grep -E 'otelcol_(receiver_accepted|exporter_sent|exporter_send_failed|exporter_queue_size)'
```

`otelcol_exporter_send_failed_*` must stay at zero and
`otelcol_exporter_queue_size` must not grow. Confirm in the central collector
that series from both clusters are fresh, for example
`aztec_archiver_block_height` for each network.

For KEDA, `kubectl -n observability port-forward svc/otel-relay-prometheus 9090`
and query `aztec_proving_queue_size`: there should be one series per broker.
