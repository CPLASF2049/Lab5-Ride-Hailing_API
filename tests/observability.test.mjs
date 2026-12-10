import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { createServer } from '../common/http.mjs';
import { createQuery } from '../services/query/service.mjs';
import { createDriver } from '../services/driver/service.mjs';
import { createGateway } from '../services/gateway/service.mjs';
import { Order } from '../services/order/domain/order.mjs';
import { parseTraceparent, startSpan, endSpan, withSpan } from '../common/telemetry.mjs';
import { defineCounter, defineHistogram, inc, observe, renderMetrics } from '../common/metrics.mjs';
import { listen, request, sampleEstimate, testDirectory } from './helpers.mjs';

test('Tracing: W3C traceparent parsing, parent inheritance and trace id response header', async t => {
  assert.equal(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01').traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.equal(parseTraceparent('invalid'), null);
  assert.equal(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), null);

  const parent = parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
  const serverSpan = startSpan('GET /demo', { kind: 'SERVER', parent });
  assert.equal(serverSpan.traceId, parent.traceId);
  assert.equal(serverSpan.parentSpanId, parent.parentSpanId);
  let childTrace;
  await withSpan(serverSpan, async () => {
    const clientSpan = startSpan('GET driver', { kind: 'CLIENT' });
    childTrace = clientSpan.traceId;
    assert.equal(clientSpan.parentSpanId, serverSpan.spanId);
    endSpan(clientSpan, { status: 'OK' });
  });
  endSpan(serverSpan, { status: 'OK' });
  assert.equal(childTrace, parent.traceId);

  const app = createServer({ service: 'trace-test', routes: [{ method: 'GET', path: '/ping', role: 'PUBLIC', handler: () => ({ ok: true }) }] });
  const base = await new Promise(resolve => app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${app.address().port}`)));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const response = await fetch(base + '/ping', { headers: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' } });
  assert.equal(response.headers.get('x-trace-id'), '4bf92f3577b34da6a3ce929d0e0e4736');
});

test('Metrics: counters, histograms and HTTP /metrics exposition', async t => {
  defineCounter('lab5_test_total', 'test counter', ['kind']);
  defineHistogram('lab5_test_seconds', 'test histogram', ['kind']);
  inc('lab5_test_total', { kind: 'a' });
  inc('lab5_test_total', { kind: 'a' });
  observe('lab5_test_seconds', { kind: 'a' }, 0.2);
  const text = renderMetrics();
  assert.match(text, /lab5_test_total\{kind="a"\} 2/);
  assert.match(text, /lab5_test_seconds_bucket\{kind="a",le="0.25"\} 1/);
  assert.match(text, /process_resident_memory_bytes\{service="[^"]+"\} \d+/);
  assert.match(text, /nodejs_eventloop_lag_seconds/);

  const app = createServer({ service: 'metrics-test', routes: [{ method: 'GET', path: '/ping', role: 'PUBLIC', handler: () => ({ ok: true }) }] });
  const base = await new Promise(resolve => app.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${app.address().port}`)));
  t.after(() => new Promise(resolve => app.close(resolve)));
  await fetch(base + '/ping');
  const metrics = await fetch(base + '/metrics');
  assert.equal(metrics.status, 200);
  assert.match(metrics.headers.get('content-type'), /text\/plain/);
  const body = await metrics.text();
  assert.match(body, /http_requests_total\{service="metrics-test",method="GET",route="\/ping",status="200"\} 1/);
  assert.match(body, /http_request_duration_seconds_bucket/);
});

test('Order-query business metrics: full query and SLO outcome are recorded', async t => {
  const directory = testDirectory(t);
  const service = createQuery({ dbPath: path.join(directory, 'query.sqlite'), getDriver: async () => ({ driver: { id: 'driver-1', name: '王师傅' } }), driverAttempts: 1 });
  const base = await listen(service);
  t.after(() => service.close());
  const root = Order.create({ id: 'order-metrics', riderId: 'rider-1', estimate: sampleEstimate(), at: new Date().toISOString() });
  root.beginAssignment('driver-1', 'offer-metrics', 'asg-metrics', new Date().toISOString());
  root.confirmAssignment('asg-metrics', new Date().toISOString());
  service.project({ event_id: 'seed-metrics', event_type: 'order.changed.v1', aggregate_id: root.data.id, version: root.data.version, occurred_at: root.data.updated_at, data: root.data });

  const detail = await request(base, '/orders/order-metrics');
  assert.equal(detail.status, 200);
  const metrics = await (await fetch(base + '/metrics')).text();
  assert.match(metrics, /order_query_requests_total\{route="\/orders\/:id",result="full"\} [1-9]\d*/);
  assert.match(metrics, /order_query_slo_total\{outcome="good"\} [1-9]\d*/);
  assert.match(metrics, /order_query_driver_calls_total\{outcome="success"\} [1-9]\d*/);
});

test('Driver fault switch: delay and failure are applied only to the profile dependency', async t => {
  const directory = testDirectory(t);
  const service = createDriver({ dbPath: path.join(directory, 'driver.sqlite') });
  const base = await listen(service);
  t.after(() => service.close());

  const setFault = await request(base, '/internal/fault', { method: 'POST', internal: true, body: { delay_ms: 120, fail: false } });
  assert.equal(setFault.status, 200);
  const started = Date.now();
  const delayed = await request(base, '/internal/drivers/driver-1', { internal: true, actor: null });
  assert.equal(delayed.status, 200);
  assert.ok(Date.now() - started >= 100, 'profile endpoint should wait for the injected delay');

  await request(base, '/internal/fault', { method: 'POST', internal: true, body: { fail: true } });
  const failed = await request(base, '/internal/drivers/driver-1', { internal: true, actor: null });
  assert.equal(failed.status, 500);
  assert.equal(failed.body.error.code, 'DRIVER_FAULT');

  await request(base, '/internal/fault', { method: 'POST', internal: true, body: { fail: false, delay_ms: 0 } });
  assert.equal((await request(base, '/internal/drivers/driver-1', { internal: true, actor: null })).status, 200);
});

test('Gateway exposes Prometheus metrics without authentication', async t => {
  const gateway = createGateway({ timeouts: 1000 });
  const base = await listen(gateway);
  t.after(() => gateway.close());
  const response = await fetch(base + '/metrics');
  assert.equal(response.status, 200);
  assert.match(await response.text(), /# TYPE http_requests_total counter/);
});
