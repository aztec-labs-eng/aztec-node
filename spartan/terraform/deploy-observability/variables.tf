variable "GKE_CLUSTER_CONTEXT" {
  description = "GKE cluster context"
  type        = string
}

variable "CLUSTER_NAME" {
  description = "GKE cluster name, attached to kubelet metrics as k8s.cluster.name"
  type        = string
}

variable "NAMESPACE" {
  description = "Namespace for the cluster's telemetry components. Producers address the relay by it."
  type        = string
  default     = "observability"
}

variable "NODE_SELECTOR" {
  description = "Node selector for the relay and KEDA Prometheus"
  type        = map(string)
  default     = { node-type = "network" }
}

variable "RELAY_REPLICAS" {
  description = "Relay replica count"
  type        = number
  default     = 2
}

variable "UPSTREAM_ENDPOINT" {
  description = "OTLP/HTTP base URL of the central collector"
  type        = string
  default     = "https://otel.aztec-labs.com"
}

variable "API_KEY_GCP_SECRET_NAME" {
  description = "GCP Secret Manager secret holding the bearer token for the central collector"
  type        = string
  default     = "otel-collector-api-key"
}

variable "KUBELET_METRICS_ENABLED" {
  description = "Deploy the kubelet volume metrics DaemonSet (Ethereum storage volumes)"
  type        = bool
  default     = false
}

variable "ADOPT_EXISTING_KUBELET_METRICS" {
  description = "Import the namespace and kubelet-metrics release created by aztec-observability's former deploy-kubelet-metrics root"
  type        = bool
  default     = false
}

variable "KUBELET_METRICS_IMAGE" {
  description = "OpenTelemetry Collector image for kubelet metrics, pinned by digest (0.164.0)"
  type = object({
    repository = string
    digest     = string
  })
  default = {
    repository = "otel/opentelemetry-collector-contrib"
    digest     = "sha256:340c9ca6a36617084c6661bdc4f0fe92b7cda5a805d61673ec8db375fddc522b"
  }
}
