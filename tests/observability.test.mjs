import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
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
  const text = await renderMetrics();
  assert.match(text, /lab5_test_total\{kind="a"\} 2/);
  assert.match(text, /lab5_test_seconds_bucket\{le="0.25",kind="a"\} 1/);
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

async function detailCounts() {
  const text = await renderMetrics();
  const count = (name, labels) => Number(text.split('\n').find(line => line.startsWith(name + '{' + labels + '} '))?.split(' ').at(-1) || 0);
  return {
    good: count('order_query_slo_total', 'outcome="good"'),
    bad: count('order_query_slo_total', 'outcome="bad"'),
    ...Object.fromEntries(['full', 'sync_pending', 'not_found', 'client_error', 'rate_limited', 'server_error', 'partial', 'circuit_open']
      .map(result => [result, count('order_query_requests_total', 'route="/orders/:id",result="' + result + '"')])),
  };
}

test('SLI: each pending, missing, invalid, limited and unready detail counts once, current orders excluded', async t => {
  let allow = true;
  const query = createQuery({ dbPath: ':memory:', limiter: { take: () => allow, snapshot: () => ({}) } });
  const unready = createQuery({ dbPath: ':memory:', requireBootstrap: true });
  t.after(() => Promise.all([query.close(), unready.close()]));
  const base = await listen(query);
  const other = await listen(unready);
  const before = await detailCounts();
  assert.equal((await request(base, '/orders/missing?min_version=2')).status, 202);
  assert.equal((await request(base, '/orders/missing')).status, 404);
  assert.equal((await request(base, '/orders/missing?min_version=-1')).status, 400);
  allow = false;
  assert.equal((await request(base, '/orders/missing')).status, 429);
  assert.equal((await request(base, '/orders/current')).status, 429);
  assert.equal((await request(other, '/orders/missing')).status, 503);
  const after = await detailCounts();
  assert.equal(after.good, before.good);
  assert.equal(after.bad - before.bad, 5);
  for (const key of ['sync_pending', 'not_found', 'client_error', 'rate_limited', 'server_error']) {
    assert.equal(after[key] - before[key], 1, key);
  }
});

test('SLI: a complete result slower than one second remains full but misses the objective', async t => {
  const query = createQuery({ dbPath: ':memory:', getDriver: async id => {
    await delay(1050);
    return { driver: { id, name: '王师傅' } };
  } });
  const base = await listen(query);
  t.after(() => query.close());
  const order = Order.create({ id: 'ord-slow', riderId: 'rider-1', estimate: sampleEstimate(), at: new Date().toISOString() });
  order.beginAssignment('driver-1', 'offer-slow', 'asg-slow', new Date().toISOString());
  order.confirmAssignment('asg-slow', new Date().toISOString());
  query.project({ event_id: 'evt-slow', event_type: 'order.changed.v1', aggregate_id: order.data.id,
    version: order.data.version, occurred_at: order.data.updated_at, data: order.data });
  const before = await detailCounts();
  const response = await request(base, '/orders/ord-slow');
  assert.equal(response.status, 200);
  assert.equal(response.body.driver.id, 'driver-1');
  assert.equal(response.body.partial, false);
  const after = await detailCounts();
  assert.equal(after.full - before.full, 1);
  assert.equal(after.good, before.good);
  assert.equal(after.bad - before.bad, 1);
});

test('SLI: a failed call that opens the circuit differs from a short-circuited query, even with HTTP 200', async t => {
  const { CircuitBreaker } = await import('../common/resilience.mjs');
  let calls = 0;
  const query = createQuery({ dbPath: ':memory:', breaker: new CircuitBreaker({ failureThreshold: 1 }),
    driverAttempts: 1, getDriver: async () => { calls++; throw new Error('driver delayed'); } });
  const base = await listen(query);
  t.after(() => query.close());
  const order = Order.create({ id: 'ord-sli', riderId: 'rider-1', estimate: sampleEstimate(), at: new Date().toISOString() });
  order.beginAssignment('driver-1', 'offer-sli', 'asg-sli', new Date().toISOString());
  order.confirmAssignment('asg-sli', new Date().toISOString());
  query.project({ event_id: 'evt-sli', event_type: 'order.changed.v1', aggregate_id: order.data.id,
    version: order.data.version, occurred_at: order.data.updated_at, data: order.data });
  const before = await detailCounts();
  for (const attempts of [1, 0]) {
    const r = await request(base, '/orders/ord-sli');
    assert.equal(r.status, 200);
    assert.equal(r.body.partial, true);
    assert.equal(r.body.degradation.attempts, attempts);
  }
  const after = await detailCounts();
  assert.equal(calls, 1);
  assert.equal(after.good, before.good);
  assert.equal(after.bad - before.bad, 2);
  assert.equal(after.partial - before.partial, 1);
  assert.equal(after.circuit_open - before.circuit_open, 1);
});

test('Tracing: concurrent gateway requests propagate independent W3C contexts to order-query', async t => {
  const { login } = await import('../common/auth.mjs');
  const target = { server: http.createServer((req, res) => {
    const parent = parseTraceparent(req.headers.traceparent);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ trace: parent?.traceId, parent: parent?.parentSpanId }));
  }) };
  const queryUrl = await listen(target);
  const gateway = createGateway({ queryUrl });
  const base = await listen(gateway);
  t.after(async () => { await gateway.close(); await new Promise(resolve => target.server.close(resolve)); });
  await Promise.all(['a', 'b', 'c'].map(async char => {
    const id = char.repeat(32);
    const r = await fetch(base + '/api/orders/id-' + char, {
      headers: { traceparent: '00-' + id + '-1234567890abcdef-01', Authorization: 'Bearer ' + login('rider-1').token },
    });
    const value = await r.json();
    assert.equal(r.headers.get('x-trace-id'), id);
    assert.equal(value.trace, id);
    assert.match(value.parent, /^[0-9a-f]{16}$/);
    assert.notEqual(value.parent, '1234567890abcdef');
  }));
});
