variable "project" {
  default = "testnet-440309"
}

variable "region" {
  default = "us-west1"
}

variable "zone" {
  default = "us-west1-a"
}

variable "cluster_name" {
}

variable "service_account" {

}

variable "node_version" {
  default = "1.33.13-gke.2207000"
}

variable "gpu_node_version" {
  description = "GKE node version for GPU node pools (G4 / RTX PRO 6000 requires >= 1.34.0-gke.1662000)"
  type        = string
  default     = "1.35.9-gke.1673001"
}

variable "gpu_l4_pool_size" {
  description = "Min/max node counts for the g2-standard-8 (1x NVIDIA L4) spot prover pool"
  type = object({
    min = number
    max = number
  })
  default = {
    min = 0
    max = 16
  }
}

variable "gpu_rtx6000_pool_size" {
  description = "Min/max node counts for the g4-standard-48 (1x NVIDIA RTX PRO 6000) spot prover pool"
  type = object({
    min = number
    max = number
  })
  default = {
    min = 0
    max = 4
  }
}

variable "enable_workload_identity" {
  description = "Enable Workload Identity on the cluster"
  type        = bool
  default     = false
}


variable "infra_2core_pool_size" {
  description = "how many 2 core infra nodes to schedule for this cluster"
  type = object({
    min = number
    max = number
  })
  default = {
    min = 0
    max = 0
  }
}

variable "infra_8core_pool_size" {
  description = "how many 8 core nodes to schedule for this cluster"
  type = object({
    min = number
    max = number
  })
  default = {
    min = 0
    max = 4
  }
}

variable "infra_16core_pool_size" {
  description = "how many 16 core nodes to schedule for this cluster"
  type = object({
    min = number
    max = number
  })
  default = {
    min = 0
    max = 4
  }
}
