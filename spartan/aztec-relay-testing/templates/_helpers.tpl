{{- define "relayTesting.labels" -}}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/*
A Kubernetes Secret made from secrets of GCP. The template of each one fixes the variables that it can have, so a secret
of GCP cannot add another setting to a node. Takes the root context, a name, a map from variables to templates, and a map
from the names in those templates to the names in GCP.
*/}}
{{- define "relayTesting.externalSecret" -}}
{{- $root := .root }}
---
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: {{ .name }}
  labels:
    {{- include "relayTesting.labels" $root | nindent 4 }}
spec:
  refreshInterval: 1m
  secretStoreRef:
    name: {{ $root.Values.secrets.store.name }}
    kind: {{ $root.Values.secrets.store.kind }}
  target:
    name: {{ .name }}
    creationPolicy: Owner
    template:
      engineVersion: v2
      type: Opaque
      data:
        {{- toYaml .env | nindent 8 }}
  data:
    {{- range $key, $name := .from }}
    - secretKey: {{ $key }}
      remoteRef:
        key: {{ required (printf "the name of the GCP secret for %s is required" $key) $name | quote }}
    {{- end }}
{{- end -}}
