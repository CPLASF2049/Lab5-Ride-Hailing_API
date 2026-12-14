import { currentSpan, instanceId } from './telemetry.mjs';

/** Structured JSON log: time, level, service, instance and active trace identifiers. */
export function log(service, action, details = {}) {
  const span = currentSpan();
  const { level = 'info', message, ...rest } = details;
  const record = {
    ...rest,
    time: new Date().toISOString(),
    level,
    service,
    instance: process.env.INSTANCE_ID || instanceId,
    action,
    message: message || action,
    ...(span ? { trace_id: span.traceId, span_id: span.spanId } : {}),
  };
  const line = JSON.stringify(record);
  if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
}
