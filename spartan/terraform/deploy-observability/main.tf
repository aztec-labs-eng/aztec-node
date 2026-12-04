terraform {
  required_version = ">= 1.11.0"

  backend "gcs" {
  }

  required_providers {
    helm = {
      source  = "hashicorp/helm"
      version = "~> 3.3"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 3.4"
    }
  }
}

provider "kubernetes" {
  config_path    = "~/.kube/config"
  config_context = var.GKE_CLUSTER_CONTEXT
}

provider "helm" {
  kubernetes = {
    config_path    = "~/.kube/config"
    config_context = var.GKE_CLUSTER_CONTEXT
  }
}

# The namespace and kubelet-metrics release in aztec-gke-public were created by
# aztec-observability's deploy-kubelet-metrics root. Adopt them rather than
# recreating them; after the first apply these blocks are no-ops.
import {
  for_each = var.ADOPT_EXISTING_KUBELET_METRICS ? toset(["observability"]) : toset([])
  to       = kubernetes_namespace_v1.observability
  id       = each.key
}

import {
  for_each = var.ADOPT_EXISTING_KUBELET_METRICS ? toset(["0"]) : toset([])
  to       = helm_release.kubelet_metrics[0]
  id       = "${var.NAMESPACE}/kubelet-metrics"
}

resource "kubernetes_namespace_v1" "observability" {
  metadata {
    name = var.NAMESPACE
  }
}

resource "helm_release" "otel_relay" {
  name            = "otel-relay"
  chart           = "${path.module}/../../charts/otel-relay"
  namespace       = kubernetes_namespace_v1.observability.metadata[0].name
  upgrade_install = true

  values = [
    yamlencode({
      fullnameOverride = "otel-relay"
      replicas         = var.RELAY_REPLICAS
      nodeSelector     = var.NODE_SELECTOR
      upstreams = {
        legacy = {
          enabled  = var.LEGACY_ENABLED
          endpoint = var.LEGACY_ENDPOINT
        }
        argus = {
          enabled  = var.ARGUS_ENABLED
          endpoint = var.ARGUS_ENDPOINT
        }
      }
      apiKey = {
        gcpSecretName = var.API_KEY_GCP_SECRET_NAME
      }
      kedaPrometheus = {
        enabled      = true
        nodeSelector = var.NODE_SELECTOR
      }
    })
  ]

  timeout = 300
  wait    = true
}

resource "helm_release" "kubelet_metrics" {
  count = var.KUBELET_METRICS_ENABLED ? 1 : 0

  name       = "kubelet-metrics"
  namespace  = kubernetes_namespace_v1.observability.metadata[0].name
  repository = "https://open-telemetry.github.io/opentelemetry-helm-charts"
  chart      = "opentelemetry-collector"
  version    = "0.178.1"

  values = [
    templatefile("${path.module}/kubelet-metrics.yaml", {
      otel_collector_endpoint = "http://otel-relay.${var.NAMESPACE}.svc.cluster.local:4318"
      cluster_name            = var.CLUSTER_NAME
    }),
    yamlencode({
      image = merge(var.KUBELET_METRICS_IMAGE, { tag = "" })
    }),
  ]

  timeout = 600
  wait    = true

  depends_on = [helm_release.otel_relay]
}

output "otlp_endpoint" {
  description = "Value for producers' OTEL_COLLECTOR_ENDPOINT in this cluster."
  value       = "http://otel-relay.${var.NAMESPACE}.svc.cluster.local:4318"
}

output "keda_prometheus_url" {
  description = "Value for PROVER_AGENT_KEDA_PROMETHEUS_SERVER_ADDRESS in this cluster."
  value       = "http://otel-relay-prometheus.${var.NAMESPACE}.svc.cluster.local:9090"
}
