import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

/**
 * Lightweight OpenTelemetry-compatible tracing for the Node services.
 *
 * The HTTP server and the service-discovery client create spans automatically;
 * business code only adds attributes and result information. Spans are exported
 * as OTLP/HTTP JSON to the OpenTelemetry Collector, which forwards them to Tempo.
 */
const storage = new AsyncLocalStorage();
const config = {
  service: process.env.OTEL_SERVICE_NAME || process.env.SERVICE_NAME || 'unknown-service',
  instance: process.env.INSTANCE_ID || `${process.env.OTEL_SERVICE_NAME || 'service'}-${process.pid}`,
  endpoint: (process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '').replace(/\/$/, ''),
  enabled: Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT) && process.env.OTEL_TRACES_EXPORTER !== 'none',
};
const pending = [];
let flushTimer = null;
let exportFailures = 0;
let exportedSpans = 0;
const hex = bytes => randomBytes(bytes).toString('hex');
const KIND = { INTERNAL: 1, SERVER: 2, CLIENT: 3 };

export const currentSpan = () => storage.getStore() || null;
export const currentTraceId = () => storage.getStore()?.traceId || null;

export function parseTraceparent(value) {
  const match = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(String(value || '').trim());
  if (!match || match[1] === 'ff' || /^0{32}$/.test(match[2]) || /^0{16}$/.test(match[3])) return null;
  return { traceId: match[2], parentSpanId: match[3], sampled: (parseInt(match[4], 16) & 1) === 1 };
}

export function traceparentHeader() {
  const span = currentSpan();
  return span ? `00-${span.traceId}-${span.spanId}-01` : null;
}

export function startSpan(name, { kind = 'INTERNAL', attributes = {}, parent = null } = {}) {
  const active = parent || storage.getStore();
  const span = {
    traceId: active?.traceId || hex(16),
    spanId: hex(8),
    parentSpanId: active?.spanId || active?.parentSpanId || null,
    name,
    kind: KIND[kind] || KIND.INTERNAL,
    start: BigInt(Date.now()) * 1_000_000n,
    attributes: { ...attributes },
    status: 'UNSET',
    service: config.service,
    instance: config.instance,
  };
  return span;
}

export function withSpan(span, fn) {
  return storage.run(span, fn);
}

export function enterSpan(span) {
  storage.enterWith(span);
}

export function addAttributes(span, attributes) {
  if (span) Object.assign(span.attributes, attributes);
}

export function endSpan(span, { status = 'OK', attributes = {}, name } = {}) {
  if (!span || span.ended) return;
  span.end = BigInt(Date.now()) * 1_000_000n;
  span.status = status;
  if (name) span.name = name;
  Object.assign(span.attributes, attributes);
  span.ended = true;
  if (!config.enabled) return;
  pending.push(span);
  if (!flushTimer) flushTimer = setInterval(() => void flush(), 400);
  if (pending.length >= 200) void flush();
}

function attributeValue(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return { intValue: String(value) };
  if (typeof value === 'boolean') return { boolValue: value };
  return { stringValue: String(value) };
}

function toOtlp(span) {
  const attributes = Object.entries(span.attributes)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => ({ key, value: attributeValue(value) }));
  return {
    traceId: span.traceId,
    spanId: span.spanId,
    ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
    name: span.name,
    kind: span.kind,
    startTimeUnixNano: String(span.start),
    endTimeUnixNano: String(span.end),
    attributes,
    status: { code: span.status === 'ERROR' ? 2 : 1 },
  };
}

export async function flush() {
  if (!config.enabled || !pending.length) return;
  const batch = pending.splice(0, pending.length);
  const payload = {
    resourceSpans: [{
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: config.service } },
          { key: 'service.instance.id', value: { stringValue: config.instance } },
          { key: 'telemetry.sdk.name', value: { stringValue: 'huxing-node' } },
          { key: 'telemetry.sdk.language', value: { stringValue: 'nodejs' } },
        ],
      },
      scopeSpans: [{ scope: { name: 'huxing-http', version: '1.0.0' }, spans: batch.map(toOtlp) }],
    }],
  };
  try {
    const response = await fetch(`${config.endpoint}/v1/traces`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw new Error(`collector HTTP ${response.status}`);
    exportedSpans += batch.length;
    exportFailures = 0;
  } catch (error) {
    exportFailures++;
    if (exportFailures === 1) console.error(JSON.stringify({ time: new Date().toISOString(), level: 'error', service: config.service, action: 'trace_export_failed', message: error.message }));
  }
}

export function telemetrySnapshot() {
  return { enabled: config.enabled, service: config.service, instance: config.instance, endpoint: config.endpoint, pending: pending.length, exported_spans: exportedSpans, export_failures: exportFailures };
}
