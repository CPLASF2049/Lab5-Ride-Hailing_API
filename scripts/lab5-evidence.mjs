import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const endpoint = (key, port) => process.env[key + '_URL'] || 'http://127.0.0.1:' + (process.env[key + '_PORT'] || port);
export const gateway = endpoint('GATEWAY', 8083);
const prometheus = endpoint('PROMETHEUS', 9090);
const grafana = endpoint('GRAFANA', 3000);
const tempo = endpoint('TEMPO', 3200);
const loki = endpoint('LOKI', 3100);

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.json();
}

export async function until(check, label, timeout = 30000) {
  const end = Date.now() + timeout;
  let reason;
  do {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) { reason = error.message; }
    await sleep(1000);
  } while (Date.now() < end);
  throw new Error('Timed out: ' + label + (reason ? ' (' + reason + ')' : ''));
}

const selector = '{service="order-query",route="/orders/:id"}';
const rate = metric => `sum(rate(${metric}${selector}[1m]))`;
export const expressions = {
  slo_full_ratio_1m: 'sum(rate(order_query_slo_total{outcome="good"}[1m])) / (sum(rate(order_query_slo_total[1m])) > 0)',
  request_rate_1m: rate('http_requests_total'),
  avg_latency_seconds: rate('http_request_duration_seconds_sum') + ' / ' + rate('http_request_duration_seconds_count'),
  p95_latency_seconds: `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket${selector}[1m])))`,
  http_5xx_ratio_1m: '(sum(rate(http_requests_total{service="order-query",route="/orders/:id",status=~"5.."}[1m])) or vector(0)) / ' + rate('http_requests_total'),
  partial_rate_1m: 'sum(rate(order_query_requests_total{route="/orders/:id",result="partial"}[1m])) or vector(0)',
  circuit_open_rate_1m: 'sum(rate(order_query_requests_total{route="/orders/:id",result="circuit_open"}[1m])) or vector(0)',
  driver_timeout_rate_1m: 'sum(rate(dependency_requests_total{service="order-query",target="driver",outcome="timeout"}[1m])) or vector(0)',
  rss_bytes: 'process_resident_memory_bytes{service="order-query"}',
  cpu_cores: 'rate(process_cpu_seconds_total{service="order-query"}[1m])',
};

async function prom(expr, time) {
  const result = await get(prometheus + '/api/v1/query?' + new URLSearchParams({ query: expr, time }));
  const value = Number(result.data.result[0]?.value[1]);
  return Number.isFinite(value) ? value : null;
}

export async function rules() {
  const response = await get(grafana + '/api/prometheus/grafana/api/v1/rules');
  const group = response.data.groups.find(g => g.name === 'lab5-order-query');
  assert.ok(group, 'Grafana did not load Lab 5 rules');
  const states = group.rules.map(({ name, state, health, lastEvaluation, lastError }) => {
    assert.equal(health, 'ok', lastError || name);
    return { name, state, lastEvaluation, health };
  });
  assert.ok(states.some(r => r.name === 'OrderQuerySLOBreach'), 'Missing SLO rule');
  return states;
}

export async function snapshot() {
  const now = Date.now();
  const entries = await Promise.all(Object.entries(expressions).map(async ([key, expr]) => [key, await prom(expr, now / 1000)]));
  return { captured_at: new Date(now).toISOString(), ...Object.fromEntries(entries), alerts: await rules() };
}

export async function checkStack() {
  const targets = await get(prometheus + '/api/v1/targets');
  if (targets.data.activeTargets.filter(t => t.health === 'up').length < 6) return false;
  const board = await get(grafana + '/api/dashboards/uid/lab5-observability');
  assert.ok(board.dashboard.panels.length >= 8);
  await rules();
  for (const base of [loki, tempo]) {
    const r = await fetch(base + '/ready', { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return false;
  }
  return true;
}

// Tempo's JSON representation encodes OTLP bytes as base64. Use the same
// hexadecimal representation as W3C headers and the structured business logs.
const hex = value => value ? Buffer.from(value, 'base64').toString('hex') : null;
const fields = items => Object.fromEntries((items || []).map(a => [a.key, Object.values(a.value)[0]]));

export function decodeTrace(body) {
  const spans = [];
  for (const batch of body.batches || []) {
    const service = fields(batch.resource.attributes)['service.name'];
    for (const scope of batch.scopeSpans || []) for (const span of scope.spans || []) {
      const attrs = fields(span.attributes);
      const exception = fields(span.events?.find(event => event.name === 'exception')?.attributes);
      spans.push({
        trace_id: hex(span.traceId), span_id: hex(span.spanId), parent: hex(span.parentSpanId),
        service, name: span.name, kind: span.kind.replace('SPAN_KIND_', ''),
        start_ns: span.startTimeUnixNano,
        duration_ms: Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e6,
        status: span.status?.code?.replace('STATUS_CODE_', '') || 'UNSET',
        http_status: attrs['http.response.status_code'] ?? attrs['http.status_code'],
        error: attrs['error.type'] ?? span.status?.message ?? exception['exception.type'],
        order_id: attrs['order.id'], result: attrs['query.result'], slo: attrs['query.slo'],
        attempts: attrs['query.attempts'], delay_ms: attrs['fault.delay_ms'],
      });
    }
  }
  return spans.sort((a, b) => a.start_ns.localeCompare(b.start_ns));
}

export function validateTrace(traceId, spans, logs, fault, orderId) {
  assert.equal(spans.length, fault ? 7 : 5, 'Unexpected number of spans');
  assert.equal(new Set(spans.map(s => s.span_id)).size, spans.length, 'Duplicate span ID');
  assert.ok(spans.every(s => s.trace_id === traceId), 'Trace IDs differ');
  assert.ok(logs.every(l => l.trace_id === traceId && spans.some(s => s.span_id === l.span_id && s.service === l.service)),
    'Loki returned a log without a matching span');
  const find = (service, kind) => spans.filter(s => s.service === service && s.kind === kind);
  const root = find('gateway', 'SERVER')[0];
  const hop = find('gateway', 'CLIENT')[0];
  const query = find('order-query', 'SERVER')[0];
  assert.ok(root && hop && query && !root.parent, 'Incomplete gateway trace');
  assert.equal(hop.parent, root.span_id);
  assert.equal(query.parent, hop.span_id, 'Gateway must inject its CLIENT context');
  assert.ok(logs.some(l => l.span_id === root.span_id && l.action === 'order_detail'), 'Missing gateway log');
  assert.equal(query.order_id, orderId);
  assert.equal(query.slo, fault ? 'bad' : 'good');
  assert.equal(query.result, fault ? 'partial' : 'full');
  const calls = find('order-query', 'CLIENT');
  const drivers = find('driver', 'SERVER');
  assert.equal(calls.length, fault ? 2 : 1);
  assert.equal(drivers.length, calls.length);
  for (const call of calls) {
    assert.equal(call.parent, query.span_id);
    const driver = drivers.find(s => s.parent === call.span_id);
    assert.ok(driver, 'Missing driver child');
    assert.equal(Number(driver.delay_ms), fault ? 2000 : 0);
    assert.ok(logs.some(l => l.span_id === driver.span_id && l.action === (fault ? 'profile_fault' : 'profile_lookup')),
      'Missing driver log');
    if (fault) assert.equal(call.status, 'ERROR');
    else assert.equal(Number(call.http_status), 200);
  }
  const events = logs.filter(l => l.trace_id === traceId && l.span_id === query.span_id && l.service === 'order-query');
  assert.ok(events.some(l => l.action === 'query_result' && l.order_id === orderId && l.result === query.result), 'No matching Loki result');
  if (fault) for (const action of ['driver_retry', 'driver_fallback']) {
    assert.ok(events.some(l => l.action === action), 'Missing log ' + action);
  }
}

export async function correlate(sample, fault, orderId) {
  const traceId = sample.trace_id;
  assert.match(traceId, /^[0-9a-f]{32}$/);
  const query = `{cluster="lab5",service=~"gateway|order-query|driver"} | json | trace_id="${traceId}"`;
  return until(async () => {
    const params = new URLSearchParams({ query, start: (sample.started - 10000) + '000000',
      end: (Date.now() + 1000) + '000000', limit: '50', direction: 'forward' });
    const [trace, result] = await Promise.all([
      get(tempo + '/api/traces/' + traceId), get(loki + '/loki/api/v1/query_range?' + params),
    ]);
    const spans = decodeTrace(trace);
    const logs = result.data.result.flatMap(stream => stream.values.map(([, line]) => JSON.parse(line)))
      .sort((a, b) => a.time.localeCompare(b.time));
    validateTrace(traceId, spans, logs, fault, orderId);
    return { trace: { trace_id: traceId, client_elapsed_ms: sample.elapsed_ms, spans }, logql: query, logs };
  }, 'Tempo/Loki for ' + traceId, 35000);
}
