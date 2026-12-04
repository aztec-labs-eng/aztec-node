terraform {
  required_providers {
    helm = {
      source = "hashicorp/helm"
    }
    kubernetes = {
      source = "hashicorp/kubernetes"
    }
    google = {
      source = "hashicorp/google"
    }
  }
}

locals {
  routed_rpcs = {
    for name, rpc in var.RPCS : name => rpc
    if length(rpc.hosts) > 0
  }

  rpc_routes = {
    for name, rpc in local.routed_rpcs : name => {
      hosts                       = rpc.hosts
      route_namespace             = var.NAMESPACE
      upstream_service_name       = module.rpc[name].service_name
      upstream_service_port       = module.rpc[name].service_port
      auth_mode                   = var.ALLOW_ANONYMOUS ? "keyed_with_anonymous" : "keyed_only"
      anonymous_rate_limit_minute = var.ANONYMOUS_RATE_LIMIT_MINUTE
    }
  }

}

resource "kubernetes_namespace_v1" "rpc" {
  metadata {
    name = var.NAMESPACE
  }
}

module "rpc" {
  for_each = var.RPCS

  source = "../rpc"

  providers = {
    helm       = helm
    kubernetes = kubernetes
  }

  NAMESPACE      = var.NAMESPACE
  RELEASE_NAME   = "${var.RELEASE_PREFIX}-rpc-${each.key}"
  RELEASE_PREFIX = var.RELEASE_PREFIX

  AZTEC_DOCKER_IMAGE = each.value.aztec_docker_image
  ENV = merge(each.value.env, {
    OTEL_RESOURCE_ATTRIBUTES = join(",", compact([
      lookup(each.value.env, "OTEL_RESOURCE_ATTRIBUTES", ""),
      join(",", [for key, value in var.OTEL_RESOURCE_ATTRIBUTES : "${key}=${value}"]),
    ]))
  })
  L1_RPC_SECRET_NAME                            = each.value.l1_rpc_secret_name
  L1_CONSENSUS_HOST_URLS_SECRET_NAME            = each.value.l1_consensus_host_urls_secret_name
  L1_CONSENSUS_HOST_API_KEYS_SECRET_NAME        = each.value.l1_consensus_host_api_keys_secret_name
  L1_CONSENSUS_HOST_API_KEY_HEADERS_SECRET_NAME = each.value.l1_consensus_host_api_key_headers_secret_name
  STORAGE_SIZE                                  = each.value.storage_size
  OTEL_COLLECTOR_ENDPOINT                       = var.OTEL_COLLECTOR_ENDPOINT

  depends_on = [kubernetes_namespace_v1.rpc]
}

module "rpc_gateway" {
  source = "../../../modules/rpc-gateway"

  providers = {
    helm       = helm
    kubernetes = kubernetes
    google     = google
  }

  RELEASE_PREFIX     = var.RELEASE_PREFIX
  CONSUMER_NAMESPACE = var.NAMESPACE

  KONG_TRUSTED_IP_RANGES = ["35.191.0.0/16", "130.211.0.0/22"] # Google LB IP ranges https://docs.cloud.google.com/load-balancing/docs/firewall-rules

  FRONTEND_ENABLED             = length(local.rpc_routes) > 0
  ROUTES                       = local.rpc_routes
  CONSUMERS                    = var.CONSUMERS
  KONG_METRICS_SERVICE_ENABLED = var.OTEL_COLLECTOR_ENDPOINT != ""

  depends_on = [module.rpc]
}

module "rpc_gateway_metrics_collector" {
  count = var.OTEL_COLLECTOR_ENDPOINT != "" ? 1 : 0

  source = "../../../modules/otel-metrics-collector"

  providers = {
    helm = helm
  }

  NAMESPACE               = var.NAMESPACE
  RELEASE_NAME            = "${var.RELEASE_PREFIX}-rpc-kong-otel-collector"
  OTEL_COLLECTOR_ENDPOINT = var.OTEL_COLLECTOR_ENDPOINT
  SCRAPE_CONFIGS = [
    {
      job_name        = "kong"
      scrape_interval = "15s"
      metrics_path    = "/metrics"
      targets         = ["${module.rpc_gateway.metrics_service_name}.${module.rpc_gateway.metrics_service_namespace}.svc.cluster.local:${module.rpc_gateway.metrics_service_port}"]
      labels = {
        component = "kong"
        network   = var.RELEASE_PREFIX
      }
    }
  ]
  RESOURCE_ATTRIBUTES = merge(var.OTEL_RESOURCE_ATTRIBUTES, {
    "service.name"    = "${var.RELEASE_PREFIX}-rpc-kong"
    "network"         = var.RELEASE_PREFIX
    "aztec.component" = "kong"
  })

  depends_on = [module.rpc_gateway]
}
