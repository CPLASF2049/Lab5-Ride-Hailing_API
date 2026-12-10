import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const root = fileURLToPath(new URL('../', import.meta.url));
const gateway = process.env.GATEWAY_URL || 'http://127.0.0.1:8083';
const prometheus = process.env.PROMETHEUS_URL || 'http://127.0.0.1:9090';
const loki = process.env.LOKI_URL || 'http://127.0.0.1:3100';
const tempo = process.env.TEMPO_URL || 'http://127.0.0.1:3200';
const grafana = process.env.GRAFANA_URL || 'http://127.0.0.1:3000';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const evidence = path.join(root, 'docs', 'evidence');
mkdirSync(evidence, { recursive: true });

async function call(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) });
  const text = await response.text();
  let body; try { body = text ? JSON.parse(text) : {}; } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
}
async function api(route, { method = 'GET', token, body, key } = {}) {
  return call(gateway + route, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(key ? { 'Idempotency-Key': key } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
async function until(check, timeout = 30000, interval = 500) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = await check(); if (value) return value; await sleep(interval); }
  return null;
}
async function prom(expr) {
  const result = await call(`${prometheus}/api/v1/query?query=${encodeURIComponent(expr)}`);
  const sample = result.body?.data?.result?.[0];
  return sample ? Number(sample.value[1]) : null;
}
function setFault(delayMs, fail = false) {
  const script = `fetch('http://127.0.0.1:3103/internal/fault',{method:'POST',headers:{'Content-Type':'application/json','X-Internal-Token':'lab3-local-internal'},body:JSON.stringify({delay_ms:${delayMs},fail:${fail}})}).then(r=>r.text()).then(t=>process.stdout.write(t))`;
  return execFileSync('docker', ['compose', 'exec', '-T', 'driver', 'node', '-e', script], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
async function activeAlerts() {
  const result = await call(`${grafana}/api/alertmanager/grafana/api/v2/alerts?active=true&silenced=false&inhibited=false`);
  const alerts = Array.isArray(result.body) ? result.body : [];
  return alerts.map(alert => ({ name: alert.labels?.alertname, state: alert.status?.state, service: alert.labels?.service, summary: alert.annotations?.summary }));
}
async function snapshot(label) {
  await sleep(2500);
  return {
    label,
    captured_at: new Date().toISOString(),
    slo_full_ratio_1m: await prom('sum(rate(order_query_slo_total{outcome="good"}[1m])) / clamp_min(sum(rate(order_query_slo_total[1m])), 0.001)'),
    request_rate_1m: await prom('sum(rate(http_requests_total{service="order-query",route="/orders/:id"}[1m]))'),
    p95_latency_seconds: await prom('histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket{service="order-query",route="/orders/:id"}[5m])))'),
    full_ratio_5m: await prom('sum(rate(order_query_slo_total{outcome="good"}[5m])) / clamp_min(sum(rate(order_query_slo_total[5m])), 0.001)'),
    partial_rate_1m: await prom('sum(rate(order_query_requests_total{route="/orders/:id",result="partial"}[1m]))'),
    circuit_open_rate_1m: await prom('sum(rate(order_query_requests_total{route="/orders/:id",result="circuit_open"}[1m]))'),
    driver_failure_rate_1m: await prom('sum(rate(order_query_driver_calls_total{outcome="failure"}[1m]))'),
    driver_timeout_rate_1m: await prom('sum(rate(dependency_requests_total{service="order-query",target="driver",outcome="timeout"}[1m]))'),
    rss_bytes: await prom('process_resident_memory_bytes{service="order-query"}'),
    alerts: await activeAlerts(),
  };
}
async function load(seconds, concurrency = 4) {
  const end = Date.now() + seconds * 1000;
  const results = [];
  let active = 0;
  while (Date.now() < end) {
    if (active < concurrency) {
      active++;
      const started = Date.now();
      api(`/api/orders/${orderId}`, { token: riderToken })
        .then(response => results.push({ status: response.status, partial: Boolean(response.body?.partial), elapsed_ms: Date.now() - started, trace_id: response.headers.get('x-trace-id'), instance: response.headers.get('x-instance') }))
        .catch(error => results.push({ status: 0, error: error.name, elapsed_ms: Date.now() - started }))
        .finally(() => { active--; });
    }
    await sleep(60);
  }
  await until(async () => active === 0, 15000, 100);
  const durations = results.map(item => item.elapsed_ms).sort((a, b) => a - b);
  const percentile = p => durations[Math.min(durations.length - 1, Math.floor(durations.length * p))] || null;
  const slowest = results.filter(item => item.trace_id).sort((a, b) => b.elapsed_ms - a.elapsed_ms)[0];
  return {
    requests: results.length,
    ok: results.filter(item => item.status === 200).length,
    partial: results.filter(item => item.partial).length,
    failed: results.filter(item => item.status === 0 || item.status >= 500).length,
    partial_ratio: results.length ? Number((results.filter(item => item.partial).length / results.length).toFixed(3)) : null,
    client_p50_ms: percentile(0.5), client_p95_ms: percentile(0.95), client_max_ms: durations.at(-1) || null,
    sample_trace_id: results.find(item => item.trace_id)?.trace_id || null,
    slowest_trace_id: slowest?.trace_id || null, slowest_elapsed_ms: slowest?.elapsed_ms || null,
  };
}

const riderToken = (await api('/api/auth/login', { method: 'POST', body: { account_id: 'rider-1' } })).body.token;
const driverToken = (await api('/api/auth/login', { method: 'POST', body: { account_id: 'driver-1' } })).body.token;
await api('/api/drivers/me/status', { method: 'PUT', token: driverToken, body: { online: true } });
setFault(0, false);
const current = (await api('/api/orders/current', { token: riderToken })).body.order;
if (current) await api(`/api/orders/${current.id}/cancel`, { method: 'POST', token: riderToken });
const estimate = (await api('/api/orders/estimate', { method: 'POST', token: riderToken, body: { origin_id: 'fudan', destination_id: 'bund' } })).body.estimate;
const created = await api('/api/orders', { method: 'POST', token: riderToken, key: randomUUID(), body: { estimate_id: estimate.id } });
if (created.status !== 201) throw new Error(`create order failed: ${created.status} ${JSON.stringify(created.body)}`);
const orderId = created.body.order.id;
const offer = await until(async () => (await api('/api/drivers/me/offers', { token: driverToken })).body.offers?.find(item => item.order_id === orderId), 15000);
if (!offer) throw new Error('no dispatch offer for the demo order');
const accepted = await api(`/api/offers/${offer.id}/accept`, { method: 'POST', token: driverToken });
if (accepted.status !== 200) throw new Error(`accept failed: ${accepted.status} ${JSON.stringify(accepted.body)}`);
await until(async () => { const detail = await api(`/api/orders/${orderId}`, { token: riderToken }); return detail.status === 200 && detail.body.order.status === 'ACCEPTED'; }, 15000);

const report = { started_at: new Date().toISOString(), order_id: orderId, fault: 'driver profile delay 2000ms', phases: {} };
report.phases.baseline = { load: await load(15), snapshot: await snapshot('baseline') };
setFault(2000, false);
report.phases.fault = { load: await load(75), snapshot: await snapshot('fault'), fault_response: setFault(2000, false) };
const fired = await until(async () => { const alerts = await activeAlerts(); return alerts.some(alert => alert.name === 'OrderQuerySLOBreach' && alert.state === 'active') ? alerts : null; }, 90000, 5000);
report.phases.fault.alert_fired = fired;
const faultTraceId = report.phases.fault.load.slowest_trace_id;
if (faultTraceId) {
  await sleep(2500);
  const traceDetail = await call(`${tempo}/api/traces/${faultTraceId}`);
  const spans = [];
  for (const batch of traceDetail.body?.batches || []) {
    const service = (batch.resource?.attributes || []).find(attribute => attribute.key === 'service.name')?.value?.stringValue;
    for (const scope of batch.scopeSpans || []) for (const span of scope.spans || []) {
      const attributes = Object.fromEntries((span.attributes || []).map(attribute => [attribute.key, Object.values(attribute.value || {})[0]]));
      spans.push({
        service, name: span.name, span_id: span.spanId, parent: span.parentSpanId || null,
        duration_ms: Math.round((Number(span.endTimeUnixNano) - Number(span.startTimeUnixNano)) / 1e6),
        status: span.status?.code, order_id: attributes['order.id'], result: attributes['query.result'],
        http_status: attributes['http.status_code'], error: attributes['error.type'],
      });
    }
  }
  report.phases.fault.trace = {
    trace_id: faultTraceId, client_elapsed_ms: report.phases.fault.load.slowest_elapsed_ms,
    spans: spans.sort((a, b) => b.duration_ms - a.duration_ms).slice(0, 15),
  };
  const end = Date.now() * 1e6;
  const start = end - 10 * 60 * 1e9;
  const query = `{service="order-query"} | json | trace_id="${faultTraceId}"`;
  const logs = await call(`${loki}/loki/api/v1/query_range?query=${encodeURIComponent(query)}&start=${start}&end=${end}&limit=20&direction=backward`);
  report.phases.fault.logs = (logs.body?.data?.result || []).flatMap(stream => stream.values.map(([ts, line]) => ({ ts, line }))).slice(0, 10);
}
setFault(0, false);
report.phases.recovery = { load: await load(60), snapshot: await snapshot('recovery') };
const resolved = await until(async () => { const alerts = await activeAlerts(); return alerts.some(alert => alert.name === 'OrderQuerySLOBreach') ? null : []; }, 180000, 5000);
report.phases.recovery.alert_resolved = resolved !== null;
await sleep(3000);
report.phases.recovery.snapshot = await snapshot('recovery-final');
await api(`/api/orders/${orderId}/cancel`, { method: 'POST', token: riderToken });
await sleep(1000);
report.finished_at = new Date().toISOString();
writeFileSync(path.join(evidence, 'lab5-fault.json'), JSON.stringify(report, null, 2));
writeFileSync(path.join(evidence, 'lab5-fault-summary.md'), [
  '# Lab5 故障分析原始结果', '',
  `- 订单：${orderId}`, '- 故障：driver-service 司机资料接口固定延迟 2000ms', '',
  '| 阶段 | 请求数 | 部分结果比例 | 客户端 P95 | SLO 完整比例(1m) | P95 服务端(s) | 告警 |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  ...['baseline', 'fault', 'recovery'].map(phase => {
    const value = report.phases[phase];
    return `| ${phase} | ${value.load.requests} | ${value.load.partial_ratio} | ${value.load.client_p95_ms}ms | ${value.snapshot.slo_full_ratio_1m} | ${value.snapshot.p95_latency_seconds} | ${value.alert_fired ? 'OrderQuerySLOBreach active' : value.alert_resolved === true ? '已恢复' : '-'} |`;
  }), '',
  `故障阶段 Trace：${report.phases.fault.trace?.trace_id || '未采集'}`, '',
].join('\n'));
console.log(JSON.stringify({
  order_id: orderId,
  phases: Object.fromEntries(Object.entries(report.phases).map(([name, value]) => [name, {
    requests: value.load?.requests, partial_ratio: value.load?.partial_ratio, p95_ms: value.load?.client_p95_ms,
    slo_1m: value.snapshot?.slo_full_ratio_1m, server_p95: value.snapshot?.p95_latency_seconds,
    alert: value.alert_fired ? 'fired' : value.alert_resolved === true ? 'resolved' : undefined,
  }])),
  trace: report.phases.fault.trace,
}, null, 2));
