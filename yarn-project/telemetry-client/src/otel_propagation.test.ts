import { type JsonRpcTestContext, createJsonRpcTestSetup } from '@aztec-labs/foundation/json-rpc/test';
import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';

import { getOtelJsonRpcPropagationMiddleware } from './otel_propagation.js';
import { ATTR_JSONRPC_ERROR_CODE } from './vendor/attributes.js';

describe('getOtelJsonRpcPropagationMiddleware', () => {
  let exporter: InMemorySpanExporter;
  let tracerProvider: NodeTracerProvider;
  let context: JsonRpcTestContext<object>;

  beforeEach(async () => {
    exporter = new InMemorySpanExporter();
    tracerProvider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    context = await createJsonRpcTestSetup<object>(
      {},
      {},
      { middlewares: [getOtelJsonRpcPropagationMiddleware('JsonRpcServer', () => tracerProvider)] },
    );
  });

  afterEach(async () => {
    await new Promise(resolve => context.httpServer.close(resolve));
    await tracerProvider.shutdown();
  });

  const getOnlySpan = () => {
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    return spans[0];
  };

  it('does not mark a response without a body as an error', async () => {
    const response = await fetch(context.url, { method: 'GET' });
    expect(response.status).toBe(405);

    expect(getOnlySpan().status.code).not.toBe(SpanStatusCode.ERROR);
  });

  it('does not mark a response without a JSON-RPC error as an error', async () => {
    const response = await fetch(`${context.url}/status`);
    expect(response.status).toBe(200);

    expect(getOnlySpan().status.code).toBe(SpanStatusCode.OK);
  });

  it('marks a JSON-RPC error response as an error', async () => {
    const response = await fetch(context.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'missing', params: [] }),
    });
    expect(response.status).toBe(400);

    const span = getOnlySpan();
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR, message: 'Method not found: missing' });
    expect(span.attributes[ATTR_JSONRPC_ERROR_CODE]).toBe(-32601);
  });
});
