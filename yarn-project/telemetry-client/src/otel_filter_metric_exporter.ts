import { type Logger, createLogger } from '@aztec-labs/foundation/log';
import { type ExportResult, ExportResultCode } from '@opentelemetry/core';
import {
  DataPointType,
  type MetricData,
  type PushMetricExporter,
  type ResourceMetrics,
} from '@opentelemetry/sdk-metrics';

import { AZTEC_NODE_ROLE } from './attributes.js';

function isFiniteDataPoint(metric: MetricData, dataPoint: MetricData['dataPoints'][number]): boolean {
  switch (metric.dataPointType) {
    case DataPointType.SUM:
    case DataPointType.GAUGE:
      return typeof dataPoint.value === 'number' && Number.isFinite(dataPoint.value);
    case DataPointType.HISTOGRAM:
    case DataPointType.EXPONENTIAL_HISTOGRAM: {
      const value = dataPoint.value as { sum?: number; min?: number; max?: number };
      return (
        (value.sum === undefined || Number.isFinite(value.sum)) &&
        (value.min === undefined || Number.isFinite(value.min)) &&
        (value.max === undefined || Number.isFinite(value.max))
      );
    }
    default:
      return true;
  }
}

export class OtelFilterMetricExporter implements PushMetricExporter {
  constructor(
    private readonly exporter: PushMetricExporter,
    private metricPrefix: string[],
    private readonly filter: 'allow' | 'deny' = 'deny',
    private readonly log: Logger = createLogger('telemetry:otel-filter-metric-exporter'),
  ) {
    if (exporter.selectAggregation) {
      (this as PushMetricExporter).selectAggregation = exporter.selectAggregation.bind(exporter);
    }
    if (exporter.selectAggregationTemporality) {
      (this as PushMetricExporter).selectAggregationTemporality = exporter.selectAggregationTemporality.bind(exporter);
    }
  }

  public export(metrics: ResourceMetrics, resultCallback: (result: ExportResult) => void): void {
    const filteredMetrics: ResourceMetrics = {
      resource: metrics.resource,
      scopeMetrics: metrics.scopeMetrics
        .map(({ scope, metrics }) => ({ scope, metrics: this.filterMetrics(metrics) }))
        .filter(({ metrics }) => metrics.length > 0),
    };

    this.exporter.export(filteredMetrics, resultCallback);
  }

  private filterMetrics(metrics: MetricData[]): MetricData[] {
    const result: MetricData[] = [];
    for (const metric of metrics) {
      const matched = this.metricPrefix.some(prefix => metric.descriptor.name.startsWith(prefix));
      const allowed = this.filter === 'deny' ? !matched : matched;
      if (!allowed) {
        continue;
      }

      const finiteDataPoints = metric.dataPoints.filter(dp => isFiniteDataPoint(metric, dp));
      const droppedCount = metric.dataPoints.length - finiteDataPoints.length;
      if (droppedCount > 0) {
        this.log.warn(`Dropping non-finite metric data points before OTLP export`, {
          metric: metric.descriptor.name,
          droppedCount,
        });
      }
      if (finiteDataPoints.length > 0) {
        result.push({ ...metric, dataPoints: finiteDataPoints } as MetricData);
      }
    }
    return result;
  }

  public forceFlush(): Promise<void> {
    return this.exporter.forceFlush();
  }

  public shutdown(): Promise<void> {
    return this.exporter.shutdown();
  }

  public setMetricPrefixes(metrics: string[]) {
    this.metricPrefix = metrics;
  }
}

export class PublicOtelFilterMetricExporter extends OtelFilterMetricExporter {
  constructor(
    private allowedRoles: string[],
    exporter: PushMetricExporter,
    metricPrefix: string[],
  ) {
    super(exporter, metricPrefix, 'allow');
  }

  public override export(metrics: ResourceMetrics, resultCallback: (result: ExportResult) => void): void {
    const role = String(metrics.resource.attributes[AZTEC_NODE_ROLE] ?? '');
    if (!role || !this.allowedRoles.includes(role)) {
      // noop
      return resultCallback({ code: ExportResultCode.SUCCESS });
    }

    super.export(metrics, resultCallback);
  }

  public setAllowedRoles(roles: string[]) {
    this.allowedRoles = roles;
  }
}
