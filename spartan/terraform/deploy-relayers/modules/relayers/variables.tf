variable "NAMESPACE" {
  description = "Kubernetes namespace. Holds nothing else, and stays when the releases are gone, with the data of the nodes."
  type        = string
}

variable "ENVIRONMENT_DIR" {
  description = "Directory of the environment, with its values and its relay manifest."
  type        = string
}

variable "PROFILE" {
  description = "Which operator executes, and how. One of those in profiles.json for this environment."
  type        = string
}

variable "AZTEC_DOCKER_IMAGE" {
  description = "Image of the nodes, the agents and the HTTPS service, with an exact tag."
  type        = string

  validation {
    condition     = can(regex("^[^:@[:space:]]+(:[0-9]+/[^:@[:space:]]+)?:[A-Za-z0-9_][A-Za-z0-9_.-]*$", var.AZTEC_DOCKER_IMAGE)) && !endswith(var.AZTEC_DOCKER_IMAGE, ":latest")
    error_message = "AZTEC_DOCKER_IMAGE must be repository:tag, and the tag cannot be latest."
  }
}

variable "STOP_TIME" {
  description = "When the agents stop, in UTC, such as 2030-01-31T18:00:00Z. The cluster does it, also if nobody is there."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$", var.STOP_TIME)) && can(timeadd(var.STOP_TIME, "0s"))
    error_message = "STOP_TIME must be a time in UTC, such as 2030-01-31T18:00:00Z."
  }
}

variable "AGENTS" {
  description = "Number of prover agents. 0 is a prover that is stopped or drained."
  type        = number

  validation {
    condition     = var.AGENTS >= 0 && floor(var.AGENTS) == var.AGENTS
    error_message = "AGENTS must be a whole number, or 0."
  }
}

variable "MAX_AGENTS" {
  description = "Most agents that can be asked for."
  type        = number
}

variable "MAX_HOURS" {
  description = "Longest time from now until STOP_TIME, in hours, if there are agents."
  type        = number
}

variable "DNS_ZONE_NAME" {
  description = "Cloud DNS managed zone with the host name of the HTTPS service."
  type        = string
  default     = "rpc-aztec-labs-com"
}
