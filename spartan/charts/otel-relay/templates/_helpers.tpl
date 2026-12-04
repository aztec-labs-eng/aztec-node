{{- define "otel-relay.fullname" -}}
{{- .Values.fullnameOverride | default .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "otel-relay.configName" -}}
{{- printf "%s-config" (include "otel-relay.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "otel-relay.apiKeySecretName" -}}
{{- printf "%s-api-key" (include "otel-relay.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "otel-relay.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "otel-relay.labels" -}}
{{ include "otel-relay.selectorLabels" . }}
app.kubernetes.io/component: telemetry
{{- end -}}

{{- define "otel-relay.exporters" -}}
{{- $exporters := list -}}
{{- if .Values.upstreams.legacy.enabled -}}
{{- $exporters = append $exporters "otlphttp/legacy" -}}
{{- end -}}
{{- if .Values.upstreams.argus.enabled -}}
{{- $exporters = append $exporters "otlphttp/argus" -}}
{{- end -}}
{{- if eq (len $exporters) 0 -}}
{{- fail "enable at least one of upstreams.legacy or upstreams.argus" -}}
{{- end -}}
{{- toJson $exporters -}}
{{- end -}}

{{- define "otel-relay.exporterSettings" -}}
compression: gzip
timeout: {{ .Values.exporter.timeout }}
retry_on_failure:
  enabled: true
  initial_interval: {{ .Values.exporter.retry.initialInterval }}
  max_interval: {{ .Values.exporter.retry.maxInterval }}
  max_elapsed_time: {{ .Values.exporter.retry.maxElapsedTime }}
sending_queue:
  enabled: true
  num_consumers: {{ .Values.exporter.queue.numConsumers }}
  sizer: requests
  queue_size: {{ .Values.exporter.queue.size }}
{{- end -}}

{{- define "otel-relay.kedaPrometheusName" -}}
{{- printf "%s-prometheus" (include "otel-relay.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "otel-relay.kedaPrometheusSelectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}-prometheus
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}
