import { Registry, Counter, Histogram, collectDefaultMetrics } from 'prom-client';

const registry = new Registry();
const service = process.env.SERVICE_NAME || process.env.OTEL_SERVICE_NAME || 'local';
collectDefaultMetrics({ register: registry, labels: { service } });
const buckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.6, 0.75, 1, 1.25, 1.4, 1.5, 2, 3, 5, 10];

export function defineCounter(name, help, labelNames) {
  return new Counter({ name, help, labelNames, registers: [registry] });
}
export function defineHistogram(name, help, labelNames) {
  return new Histogram({ name, help, labelNames, buckets, registers: [registry] });
}
export const inc = (name, labels, value = 1) => registry.getSingleMetric(name).inc(labels, value);
export const observe = (name, labels, value) => registry.getSingleMetric(name).observe(labels, value);
export const renderMetrics = () => registry.metrics();

const requests = defineCounter('http_requests_total', 'HTTP responses by status', ['service', 'method', 'route', 'status']);
const durations = defineHistogram('http_request_duration_seconds', 'Time to handle HTTP requests', ['service', 'method', 'route']);
const calls = defineCounter('dependency_requests_total', 'Outbound requests by target', ['service', 'target', 'outcome']);
const waits = defineHistogram('dependency_request_duration_seconds', 'Outbound service call duration', ['service', 'target']);

export function recordHttpRequest(service, method, route, status, seconds) {
  requests.inc({ service, method, route, status: String(status) });
  durations.observe({ service, method, route }, seconds);
}

export function recordDependencyRequest(service, target, outcome, seconds) {
  calls.inc({ service, target, outcome });
  waits.observe({ service, target }, seconds);
}
