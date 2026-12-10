/** Minimal Prometheus client: counters, gauges and histograms, no dependencies. */
const definitions = new Map();
const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10];
let eventLoopLag = 0;
let lastLoop = Date.now();
const loopTimer = setInterval(() => {
  const now = Date.now();
  eventLoopLag = Math.max(0, (now - lastLoop - 250) / 1000);
  lastLoop = now;
}, 250);
loopTimer.unref();

export function defineCounter(name, help, labelNames = []) {
  if (!definitions.has(name)) definitions.set(name, { type: 'counter', help, labelNames, values: new Map() });
}
export function defineGauge(name, help, labelNames = []) {
  if (!definitions.has(name)) definitions.set(name, { type: 'gauge', help, labelNames, values: new Map() });
}
export function defineHistogram(name, help, labelNames = [], buckets = DEFAULT_BUCKETS) {
  if (!definitions.has(name)) definitions.set(name, { type: 'histogram', help, labelNames, buckets, values: new Map() });
}

const keyOf = (labels, names) => names.map(name => `${name}=${JSON.stringify(labels[name] ?? '')}`).join(',');

function entry(name, labels, initial) {
  const definition = definitions.get(name);
  if (!definition) throw new Error(`metric not defined: ${name}`);
  const key = keyOf(labels, definition.labelNames);
  if (!definition.values.has(key)) definition.values.set(key, { labels: { ...labels }, ...initial() });
  return definition.values.get(key);
}

export function inc(name, labels = {}, value = 1) {
  entry(name, labels, () => ({ value: 0 })).value += value;
}
export function setGauge(name, labels = {}, value = 0) {
  entry(name, labels, () => ({ value: 0 })).value = value;
}
export function observe(name, labels = {}, value = 0) {
  const definition = definitions.get(name);
  const item = entry(name, labels, () => ({ count: 0, sum: 0, buckets: definition.buckets.map(() => 0) }));
  item.count += 1;
  item.sum += value;
  const index = definition.buckets.findIndex(boundary => value <= boundary);
  if (index >= 0) item.buckets[index] += 1;
}

export function recordHttpRequest(service, method, route, status, seconds) {
  defineCounter('http_requests_total', 'HTTP requests by service, route and status', ['service', 'method', 'route', 'status']);
  defineHistogram('http_request_duration_seconds', 'HTTP request duration in seconds', ['service', 'method', 'route']);
  inc('http_requests_total', { service, method, route, status: String(status) });
  observe('http_request_duration_seconds', { service, method, route }, seconds);
}

export function recordDependencyRequest(service, target, outcome, seconds) {
  defineCounter('dependency_requests_total', 'Outbound service calls by target and outcome', ['service', 'target', 'outcome']);
  defineHistogram('dependency_request_duration_seconds', 'Outbound service call duration', ['service', 'target']);
  inc('dependency_requests_total', { service, target, outcome });
  observe('dependency_request_duration_seconds', { service, target }, seconds);
}

const escapeLabel = value => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const formatLabels = labels => {
  const entries = Object.entries(labels).filter(([, value]) => value !== undefined && value !== '');
  return entries.length ? `{${entries.map(([key, value]) => `${key}="${escapeLabel(value)}"`).join(',')}}` : '';
};

export function renderMetrics() {
  const lines = [];
  const service = process.env.SERVICE_NAME || process.env.OTEL_SERVICE_NAME || 'unknown';
  const processLabels = formatLabels({ service });
  lines.push('# HELP process_resident_memory_bytes Resident memory size in bytes');
  lines.push('# TYPE process_resident_memory_bytes gauge');
  lines.push(`process_resident_memory_bytes${processLabels} ${process.memoryUsage().rss}`);
  const cpu = process.cpuUsage();
  lines.push('# HELP process_cpu_seconds_total Total user and system CPU time spent in seconds');
  lines.push('# TYPE process_cpu_seconds_total counter');
  lines.push(`process_cpu_seconds_total${processLabels} ${((cpu.user + cpu.system) / 1e6).toFixed(3)}`);
  lines.push('# HELP nodejs_heap_size_used_bytes V8 heap used in bytes');
  lines.push('# TYPE nodejs_heap_size_used_bytes gauge');
  lines.push(`nodejs_heap_size_used_bytes${processLabels} ${process.memoryUsage().heapUsed}`);
  lines.push('# HELP nodejs_eventloop_lag_seconds Event loop lag in seconds');
  lines.push('# TYPE nodejs_eventloop_lag_seconds gauge');
  lines.push(`nodejs_eventloop_lag_seconds${processLabels} ${eventLoopLag.toFixed(4)}`);

  for (const [name, definition] of definitions) {
    lines.push(`# HELP ${name} ${definition.help}`);
    lines.push(`# TYPE ${name} ${definition.type}`);
    for (const item of definition.values.values()) {
      if (definition.type === 'histogram') {
        let cumulative = 0;
        definition.buckets.forEach((boundary, index) => {
          cumulative += item.buckets[index];
          lines.push(`${name}_bucket${formatLabels({ ...item.labels, le: String(boundary) })} ${cumulative}`);
        });
        lines.push(`${name}_bucket${formatLabels({ ...item.labels, le: '+Inf' })} ${item.count}`);
        lines.push(`${name}_sum${formatLabels(item.labels)} ${item.sum}`);
        lines.push(`${name}_count${formatLabels(item.labels)} ${item.count}`);
      } else {
        lines.push(`${name}${formatLabels(item.labels)} ${item.value}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

export function metricsSnapshot() {
  return Object.fromEntries([...definitions].map(([name, definition]) => [name, definition.values.size]));
}
