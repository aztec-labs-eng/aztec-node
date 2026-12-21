import type { DiagnosticsMiddleware } from '@aztec-labs/foundation/json-rpc/server';
import { createLogger } from '@aztec-labs/foundation/log';
import { Timer } from '@aztec-labs/foundation/timer';
import { ROOT_CONTEXT, type Span, SpanKind, SpanStatusCode, propagation } from '@opentelemetry/api';
import type Koa from 'koa';

import { RPC_CLIENT_ID } from './attributes.js';
import { getJsonRpcServerMetrics, splitJsonRpcMethod } from './json_rpc_server_metrics.js';
import { withLogContext } from './log_context.js';
import { getTelemetryClient } from './start.js';
import type { TelemetryClient } from './telemetry.js';
import {
  ATTR_JSONRPC_ERROR_CODE,
  ATTR_JSONRPC_ERROR_MSG,
  ATTR_JSONRPC_METHOD,
  ATTR_JSONRPC_REQUEST_ID,
  ATTR_JSONRPC_SERVICE,
} from './vendor/attributes.js';

export function getOtelJsonRpcPropagationMiddleware(
  scope = 'JsonRpcServer',
  telemetryProvider: () => Pick<TelemetryClient, 'getTracer'> = getTelemetryClient,
): (ctx: Koa.Context, next: () => Promise<void>) => Promise<void> {
  return function otelJsonRpcPropagation(ctx: Koa.Context, next: () => Promise<void>) {
    const tracer = telemetryProvider().getTracer(scope);
    const context = propagation.extract(ROOT_CONTEXT, ctx.request.headers);
    return tracer.startActiveSpan(
      `JsonRpcServer`,
      { kind: SpanKind.SERVER },
      context,
      async (span: Span): Promise<void> => {
        if (ctx.id) {
          span.setAttribute(ATTR_JSONRPC_REQUEST_ID, ctx.id);
        }

        try {
          await next();
          const requestBody = (ctx.request as { body?: unknown }).body;
          if (
            requestBody &&
            typeof requestBody === 'object' &&
            !Array.isArray(requestBody) &&
            'method' in requestBody
          ) {
            const fullMethod = requestBody.method;
            if (typeof fullMethod === 'string') {
              const [service, method] = splitJsonRpcMethod(fullMethod);
              span.updateName(`JsonRpcServer.${service ? `${service}.` : ''}${method}`);
              span.setAttribute(ATTR_JSONRPC_METHOD, method);
              if (service) {
                span.setAttribute(ATTR_JSONRPC_SERVICE, service);
              }
            }
          } else if (Array.isArray(requestBody)) {
            span.updateName(`JsonRpcServer.batch`);
          }
          const error = getJsonRpcError(ctx.body);
          if (error) {
            span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
            if (error.code !== undefined) {
              span.setAttribute(ATTR_JSONRPC_ERROR_CODE, error.code);
            }
            span.setAttribute(ATTR_JSONRPC_ERROR_MSG, error.message);
          } else {
            span.setStatus({ code: SpanStatusCode.OK });
          }
        } catch (err) {
          span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
        } finally {
          span.end();
        }
      },
    );
  };
}

function getJsonRpcError(body: unknown): { message: string; code: number | undefined } | undefined {
  if (!body || typeof body !== 'object' || !('error' in body)) {
    return undefined;
  }
  const error = body.error;
  if (!error || typeof error !== 'object' || !('message' in error) || typeof error.message !== 'string') {
    return undefined;
  }
  const code = 'code' in error && typeof error.code === 'number' ? error.code : undefined;
  return { message: error.message, code };
}

export function getOtelJsonRpcDiagnosticsMiddleware(
  metricsProvider = getJsonRpcServerMetrics,
  trustClientIdHeader = false,
): DiagnosticsMiddleware {
  const log = createLogger('json-rpc');
  return function otelJsonRpcDiagnostics(ctx, next) {
    const [service, method] = splitJsonRpcMethod(ctx.method);
    const scope = service ?? 'UnknownHandler';
    const clientId = trustClientIdHeader ? ctx.headers['x-aztec-client-id'] : undefined;
    const tracer = getTelemetryClient().getTracer(scope);
    const attributes = {
      ...(service === undefined ? {} : { [ATTR_JSONRPC_SERVICE]: service }),
      [ATTR_JSONRPC_METHOD]: method,
      ...(clientId === undefined ? {} : { [RPC_CLIENT_ID]: clientId }),
    };
    return withLogContext({ rpcClientId: clientId, rpcMethod: ctx.method }, () =>
      tracer.startActiveSpan(`${scope}.${method}`, { kind: SpanKind.INTERNAL, attributes }, async span => {
        const timer = new Timer();
        let ok = false;
        if (ctx.id !== null) {
          span.setAttribute(ATTR_JSONRPC_REQUEST_ID, ctx.id);
        }

        try {
          await next();
          ok = true;
          span.setStatus({ code: SpanStatusCode.OK });
        } catch (err) {
          log.warn('RPC request failed', {
            rpcMethod: ctx.method,
            error: err instanceof Error ? err.message : String(err),
          });
          span.setStatus({ code: SpanStatusCode.ERROR, message: err instanceof Error ? err.message : String(err) });
          if (typeof err === 'string' || err instanceof Error) {
            span.recordException(err);
          }
          throw err;
        } finally {
          const metrics = metricsProvider();
          metrics.recordRequest(ctx.method, timer.ms(), ok);
          if (ctx.requestValidationDurationMs !== undefined && ctx.requestValidationSucceeded !== undefined) {
            metrics.recordRequestValidation(
              ctx.method,
              ctx.requestValidationDurationMs,
              ctx.requestValidationSucceeded,
            );
          }
          span.end();
        }
      }),
    );
  };
}
