terraform {
  backend "gcs" {
    bucket = "aztec-terraform"
    prefix = "aztec-gke-public/relayers-sepolia/deploy-relayers/terraform.tfstate"
  }

  required_providers {
    helm = {
      source  = "hashicorp/helm"
      version = "~> 3.1.2"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 3.1.0"
    }
    google = {
      source  = "hashicorp/google"
      version = "~> 5.0"
    }
    external = {
      source  = "hashicorp/external"
      version = "~> 2.3"
    }
  }
}

provider "kubernetes" {
  alias          = "gke-cluster"
  config_path    = "~/.kube/config"
  config_context = var.K8S_CLUSTER_CONTEXT
}

provider "helm" {
  alias = "gke-cluster"
  kubernetes = {
    config_path    = "~/.kube/config"
    config_context = var.K8S_CLUSTER_CONTEXT
  }
}

provider "google" {
  project = var.GCP_PROJECT_ID
  region  = var.GCP_REGION
}

provider "external" {}

module "relayers" {
  source = "../../modules/relayers"

  providers = {
    helm       = helm.gke-cluster
    kubernetes = kubernetes.gke-cluster
    google     = google
    external   = external
  }

  NAMESPACE          = "relayers-sepolia"
  ENVIRONMENT_DIR    = path.module
  PROFILE            = var.PROFILE
  AZTEC_DOCKER_IMAGE = var.AZTEC_DOCKER_IMAGE
  STOP_TIME          = var.STOP_TIME
  AGENTS             = var.AGENTS
  MAX_AGENTS         = 8
  MAX_HOURS          = 72
}
