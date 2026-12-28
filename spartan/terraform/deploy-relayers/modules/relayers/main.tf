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
    external = {
      source = "hashicorp/external"
    }
  }
}

locals {
  spartan_dir = abspath("${path.module}/../../../..")
  profile     = jsondecode(file("${path.module}/profiles.json"))[var.PROFILE]

  image_parts = split(":", var.AZTEC_DOCKER_IMAGE)
  image = {
    repository = join(":", slice(local.image_parts, 0, length(local.image_parts) - 1))
    tag        = local.image_parts[length(local.image_parts) - 1]
  }

  # The rest of the values is in files, which are the same ones that check_relayers.sh reads.
  values_files = {
    for operator in ["operator-a", "operator-b"] : operator => [
      for name in local.profile[operator] : startswith(name, "environment/")
      ? "${var.ENVIRONMENT_DIR}/values/${trimprefix(name, "environment/")}"
      : "${local.spartan_dir}/${name}"
    ]
  }

  inline_values = {
    relay-testing = yamlencode({
      image = local.image
      stop  = { time = var.STOP_TIME }
    })
    operator-a = yamlencode({
      global = { aztecImage = local.image }
    })
    operator-b = yamlencode({
      global = { aztecImage = local.image }
      agent  = { replicaCount = var.AGENTS }
    })
  }

  relay_testing_values = file("${var.ENVIRONMENT_DIR}/values/relay-testing.yaml")
  server               = yamldecode(local.relay_testing_values).server
}

# Fails the plan if the charts, with exactly these values, do not pass the checks of the script.
data "external" "check" {
  program = ["bash", "${local.spartan_dir}/scripts/check_relayers.sh", "--terraform"]

  query = {
    environment_dir      = abspath(var.ENVIRONMENT_DIR)
    profile              = var.PROFILE
    namespace            = var.NAMESPACE
    relay_testing_values = local.inline_values["relay-testing"]
    operator_a_values    = local.inline_values["operator-a"]
    operator_b_values    = local.inline_values["operator-b"]
  }
}

resource "kubernetes_namespace_v1" "relayers" {
  metadata {
    name = var.NAMESPACE
  }

  # The volumes in it have the only record of what the relayers have sent and are owed.
  lifecycle {
    prevent_destroy = true
  }

  depends_on = [data.external.check]
}

resource "google_compute_global_address" "server" {
  name        = local.server.staticIpName
  description = "HTTPS service that relayers are tested with, in ${var.NAMESPACE}"

  depends_on = [data.external.check]
}

resource "google_dns_record_set" "server" {
  managed_zone = var.DNS_ZONE_NAME
  name         = "${local.server.host}."
  type         = "A"
  ttl          = 300
  rrdatas      = [google_compute_global_address.server.address]
}

# Goes first, since it has the Secrets and the accounts that the nodes need to start, and what stops the agents.
resource "helm_release" "relay_testing" {
  name             = "relay-testing"
  chart            = "${local.spartan_dir}/aztec-relay-testing"
  namespace        = kubernetes_namespace_v1.relayers.metadata[0].name
  create_namespace = false
  upgrade_install  = true
  wait             = true
  timeout          = 600

  values = [
    local.relay_testing_values,
    local.inline_values["relay-testing"],
  ]

  depends_on = [google_compute_global_address.server]
}

# The nodes take up to an hour to sync, so nothing waits for them here. A change of the agents does not restart them.
resource "helm_release" "operator_a" {
  name             = "operator-a"
  chart            = "${local.spartan_dir}/aztec-node"
  namespace        = kubernetes_namespace_v1.relayers.metadata[0].name
  create_namespace = false
  upgrade_install  = true
  wait             = false

  values = concat(
    [for path in local.values_files["operator-a"] : file(path)],
    [local.inline_values["operator-a"]],
  )

  depends_on = [helm_release.relay_testing]
}

resource "helm_release" "operator_b" {
  name             = "operator-b"
  chart            = "${local.spartan_dir}/aztec-prover-stack"
  namespace        = kubernetes_namespace_v1.relayers.metadata[0].name
  create_namespace = false
  upgrade_install  = true
  wait             = false

  values = concat(
    [for path in local.values_files["operator-b"] : file(path)],
    [local.inline_values["operator-b"]],
  )

  lifecycle {
    precondition {
      condition     = var.AGENTS <= var.MAX_AGENTS
      error_message = "AGENTS is more than the most that this environment allows, ${var.MAX_AGENTS}."
    }

    precondition {
      condition = var.AGENTS == 0 || (
        timecmp(var.STOP_TIME, plantimestamp()) > 0 &&
        timecmp(var.STOP_TIME, timeadd(plantimestamp(), "${var.MAX_HOURS}h")) <= 0
      )
      error_message = "With agents, STOP_TIME must be in the future, and at most ${var.MAX_HOURS} hours from now."
    }

    # The time of the plan stays in a saved plan. This one is only known when it is applied, which can be much later.
    precondition {
      condition     = var.AGENTS == 0 || timecmp(var.STOP_TIME, timestamp()) > 0
      error_message = "STOP_TIME has passed since the plan was made, so the agents cannot start. Make another plan."
    }
  }

  depends_on = [helm_release.relay_testing]
}
