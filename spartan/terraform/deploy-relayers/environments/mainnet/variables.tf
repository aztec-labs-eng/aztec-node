variable "K8S_CLUSTER_CONTEXT" {
  description = "Context of the cluster in the kubeconfig."
  type        = string
  default     = "gke_testnet-440309_us-west1-a_aztec-gke-public"
}

variable "GCP_PROJECT_ID" {
  type    = string
  default = "testnet-440309"
}

variable "GCP_REGION" {
  type    = string
  default = "us-west1"
}

variable "PROFILE" {
  description = "Which operator executes, and how: independent, combined, bundled, or retiring to only collect what they are owed."
  type        = string

  validation {
    condition     = contains(["independent", "combined", "bundled", "retiring"], var.PROFILE)
    error_message = "PROFILE must be one of independent, combined, bundled, retiring."
  }
}

variable "AZTEC_DOCKER_IMAGE" {
  description = "Image of the nodes, the agents and the HTTPS service, with an exact tag."
  type        = string
}

variable "STOP_TIME" {
  description = "When the agents stop, in UTC, such as 2030-01-31T18:00:00Z. Required, also with no agents."
  type        = string
}

variable "AGENTS" {
  description = "Number of prover agents. None by default, so that they only run if somebody asks for them."
  type        = number
  default     = 0
}
