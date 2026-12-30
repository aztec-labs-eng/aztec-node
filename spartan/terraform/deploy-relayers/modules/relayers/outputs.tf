output "namespace" {
  description = "Kubernetes namespace of the relayers."
  value       = kubernetes_namespace_v1.relayers.metadata[0].name
}

output "server_url" {
  description = "URL of the HTTPS service."
  value       = "https://${local.server.host}"
}

output "agents" {
  description = "How many agents there are until the stop time, and that time."
  value       = { count = var.AGENTS, stop_time = var.STOP_TIME }
}
