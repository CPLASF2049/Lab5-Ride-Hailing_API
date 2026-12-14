import os from 'node:os';
import { context, createContextKey, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { NodeTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { UndiciInstrumentation } from '@opentelemetry/instrumentation-undici';

const service = process.env.OTEL_SERVICE_NAME || process.env.SERVICE_NAME || 'local';
export const instanceId = process.env.INSTANCE_ID || [service, os.hostname(), process.env.PORT || process.pid].join('-');
const enabled = Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT) && process.env.OTEL_TRACES_EXPORTER !== 'none';
const provider = new NodeTracerProvider({
  resource: resourceFromAttributes({ 'service.name': service, 'service.instance.id': instanceId }),
  spanProcessors: enabled ? [new BatchSpanProcessor(new OTLPTraceExporter({ timeoutMillis: 3000 }), {
    scheduledDelayMillis: 400, maxExportBatchSize: 200,
  })] : [],
});
provider.register();
const tracer = trace.getTracer('huxing-http');
const peerKey = createContextKey('huxing.peer');

// Undici owns the CLIENT span and traceparent injection. Only instrument the
// service clients, keeping probes, registry heartbeats and exporters separate.
registerInstrumentations({ instrumentations: [new UndiciInstrumentation({
  ignoreRequestHook: () => !context.active().getValue(peerKey),
  requestHook(span, request) {
    const { target, instance, route, signal } = context.active().getValue(peerKey);
    span.updateName([request.method, target, route].join(' '));
    span.setAttributes({ 'peer.service': target, 'peer.instance': instance });
    signal?.addEventListener('abort', () => {
      if (span.isRecording()) span.setAttribute('error.type', signal.reason?.name || 'AbortError');
    }, { once: true });
  },
})] });

export function serviceFetch(target, instance, route, url, options) {
  const peer = { target, instance, route, signal: options.signal };
  return context.with(context.active().setValue(peerKey, peer), () => fetch(url, options));
}

export const currentSpan = () => trace.getActiveSpan()?.spanContext();
export const parseTraceparent = value => {
  const parent = propagation.extract(ROOT_CONTEXT, { traceparent: value });
  const remote = trace.getSpanContext(parent);
  return remote ? { traceId: remote.traceId, parentSpanId: remote.spanId, context: parent } : null;
};

export function startSpan(name, { kind = 'INTERNAL', attributes = {}, parent } = {}) {
  // Never inherit an unrelated in-process request at an HTTP server boundary.
  const ctx = parent?.context ?? (kind === 'SERVER' ? ROOT_CONTEXT : context.active());
  const sdk = tracer.startSpan(name, { kind: SpanKind[kind], attributes }, ctx);
  return { sdk, ...sdk.spanContext(), parentSpanId: trace.getSpanContext(ctx)?.spanId ?? null };
}

export const withSpan = (span, fn) => context.with(trace.setSpan(context.active(), span.sdk), fn);
export const addAttributes = (span, attributes) => span?.sdk.setAttributes(attributes);
export function endSpan(span, { status = 'OK', attributes = {}, name } = {}) {
  if (name) span.sdk.updateName(name);
  span.sdk.setAttributes(attributes);
  span.sdk.setStatus({ code: status === 'ERROR' ? SpanStatusCode.ERROR : SpanStatusCode.OK });
  span.sdk.end();
}

if (enabled) process.once('beforeExit', () => provider.shutdown().catch(error => console.error(error.message)));
