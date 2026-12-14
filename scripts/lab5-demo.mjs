import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
process.chdir(root);
if (existsSync('.env')) process.loadEnvFile('.env');
const { checkStack, correlate, expressions, gateway, snapshot, until } = await import('./lab5-evidence.mjs');
const compose = args => execFileSync('docker', ['compose', ...args], { encoding: 'utf8', timeout: 20000 }).trim();
const report = { started_at: new Date().toISOString(), fault: 'Driver profile delay 2000 ms', gateway, expressions, phases: {} };
const now = () => new Date().toISOString();
let interrupted;
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { interrupted = signal; });
const checkSignal = () => { if (interrupted) throw new Error('Interrupted by ' + interrupted); };

async function api(route, token, body, method = body ? 'POST' : 'GET') {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (route === '/api/orders') headers['Idempotency-Key'] = randomUUID();
  const r = await fetch(gateway + route, { method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  const data = await r.json();
  if (!r.ok) throw new Error(`${route}: ${r.status} ${data.error?.code}`);
  return { ...data, status: r.status, trace_id: r.headers.get('x-trace-id') };
}

// Use the running container's token. Avoid writing secrets to argv or evidence.
function fault(change) {
  const options = change ? { method: 'POST', body: JSON.stringify(change) } : {};
  const program = `fetch('http://127.0.0.1:3103/internal/fault', {
    ...${JSON.stringify(options)}, headers: { 'Content-Type':'application/json','X-Internal-Token':process.env.INTERNAL_TOKEN }
  }).then(async r => { if (!r.ok) throw Error(String(r.status)); console.log(JSON.stringify((await r.json()).fault)); })`;
  const state = JSON.parse(compose(['exec', '-T', 'driver', 'node', '-e', program]));
  if (change) assert.deepEqual(state, change);
  return state;
}

const sloRule = snap => snap.alerts.find(a => a.name === 'OrderQuerySLOBreach');
const quiet = { delay_ms: 0, fail: false };
let rider, driver, orderId;
const online = value => api('/api/drivers/me/status', driver, { online: value }, 'PUT');
const detail = () => api('/api/orders/' + orderId, rider);

async function phase(label) {
  const faulted = label === 'fault';
  const started = Date.now();
  const minSeconds = label === 'baseline' ? 60 : 75;
  let stop = false, sample, snap, total = 0, partial = 0, shortCircuits = 0;
  const durations = [], history = [];
  console.log(now(), label, 'started');
  async function load() {
    // Run up to four requests concurrently. A slow call cannot stop other workers.
    while (!stop && !interrupted) {
      const start = Date.now();
      const r = await detail();
      const elapsed_ms = Date.now() - start;
      assert.equal(r.status, 200);
      assert.equal(r.order?.id, orderId);
      assert.ok(r.partial || r.driver?.id === 'driver-1');
      total++;
      partial += Number(r.partial);
      shortCircuits += Number(r.degradation?.attempts === 0);
      durations.push(elapsed_ms);
      if (!sample && (faulted ? r.degradation?.attempts === 2 : !r.partial)) {
        sample = { started: start, elapsed_ms, trace_id: r.trace_id, status: r.status, partial: r.partial,
          warning: r.warnings?.[0]?.code, attempts: r.degradation?.attempts };
      }
      await sleep(400);
    }
  }
  let loadError;
  const workers = Array.from({ length: 4 }, () => load().catch(error => { loadError = error; stop = true; }));
  try {
    for (;;) {
      await sleep(5000);
      checkSignal();
      if (loadError) throw loadError;
      snap = await snapshot();
      const rule = sloRule(snap);
      const ratio = snap.slo_full_ratio_1m;
      history.push({ time: snap.captured_at, sli: ratio, state: rule.state, lastEvaluation: rule.lastEvaluation });
      const elapsed = (Date.now() - started) / 1000;
      if (elapsed >= minSeconds && sample && ratio !== null && (faulted
        ? ratio < 0.01 && rule.state === 'firing' && snap.driver_timeout_rate_1m > 0
        : ratio >= 0.99 && rule.state === 'inactive')) break;
      if (elapsed > 160) throw new Error(`${label}: expected metrics and alert state not reached: ${JSON.stringify(snap)}`);
    }
  } finally {
    stop = true;
    await Promise.all(workers);
  }
  if (loadError) throw loadError;
  durations.sort((a, b) => a - b);
  const loadResult = { requests: total, partial, short_circuits: shortCircuits, partial_ratio: partial / total,
    client_p95_ms: durations[Math.ceil(total * 0.95) - 1], client_max_ms: durations.at(-1) };
  if (faulted) assert.ok(shortCircuits > 0 && partial === total);
  else if (label === 'baseline') assert.equal(partial, 0);
  const phase = { started_at: new Date(started).toISOString(), load: loadResult, snapshot: snap, history, sample };
  writeFileSync('.runtime/lab5/' + label + '.json', JSON.stringify(phase, null, 2));
  console.log(now(), label, total, 'requests, SLI', snap.slo_full_ratio_1m, sloRule(snap).state, sample.trace_id);
  report.phases[label] = { ...phase, ...await correlate(sample, faulted, orderId) };
}

async function run() {
  mkdirSync('.runtime/lab5', { recursive: true });
  const port = compose(['port', 'gateway', '8083']).split(':').at(-1);
  assert.equal(new URL(gateway).port, port, 'Select the matching Compose project');
  await until(checkStack, 'six scrape targets, Grafana rules, Loki and Tempo', 90000);
  const login = async account_id => (await api('/api/auth/login', null, { account_id })).token;
  rider = await login('rider-1');
  driver = await login('driver-1');
  const before = (await api('/api/drivers/me', driver)).driver;
  assert.equal(before.active_order_id, null, 'Demo driver is busy');
  assert.equal((await api('/api/orders/current', rider)).order, null, 'Demo rider already has an active order');
  assert.deepEqual(fault(), quiet, 'Turn off any pre-existing fault before running the experiment');
  let injected = false;
  try {
    if (!before.online) await online(true);
    const quote = await api('/api/orders/estimate', rider, { origin_id: 'fudan', destination_id: 'bund' });
    const created = await api('/api/orders', rider, { estimate_id: quote.estimate.id });
    report.order_id = orderId = created.order.id;
    const offer = await until(async () => (await api('/api/drivers/me/offers', driver)).offers.find(o => o.order_id === orderId), 'dispatch offer', 12000);
    await api('/api/offers/' + offer.id + '/accept', driver, {});
    await until(async () => (await api('/api/orders/current', rider)).order?.status === 'ACCEPTED', 'order projection');
    await phase('baseline');
    checkSignal();
    injected = true;
    report.injected = fault({ delay_ms: 2000, fail: false });
    await phase('fault');
    report.restored = fault(quiet);
    injected = false;
    await phase('recovery');
  } finally {
    try {
      if (injected) fault(quiet);
    } finally {
      try {
        if (orderId) await api('/api/orders/' + orderId + '/cancel', rider, {});
      } finally {
        if (!before.online) await online(false);
      }
    }
  }
  report.finished_at = now();
  const rows = Object.entries(report.phases).map(([stage, p]) => [
    stage, p.load.requests, p.load.partial, p.load.client_p95_ms,
    (p.snapshot.slo_full_ratio_1m * 100).toFixed(2) + '%', sloRule(p.snapshot).state, p.trace.trace_id,
  ].join(' | '));
  const output = process.env.LAB5_EVIDENCE_DIR || '.runtime/lab5';
  mkdirSync(output, { recursive: true });
  writeFileSync(output + '/lab5-fault.json', JSON.stringify(report, null, 2) + '\n');
  writeFileSync(output + '/lab5-fault-summary.md', [
    '# Lab 5 订单详情查询故障实验', '', '订单 ' + orderId, '', report.started_at + ' 至 ' + report.finished_at, '',
    '| 阶段 | 请求数 | 部分结果数 | 客户端 P95（ms） | 阶段结束时的 1 分钟 SLI | SLO 告警 | Trace ID |',
    '| --- | ---: | ---: | ---: | ---: | --- | --- |', ...rows.map(r => '| ' + r + ' |'), '',
    '各阶段的调用链、关联日志、指标和告警评估时间见[实验数据](lab5-fault.json)。', '',
  ].join('\n'));
  console.log('Evidence: ' + output + '/lab5-fault.json');
  console.log('PASS: normal → firing → normal, three Tempo traces matched Loki logs');
}

const mode = process.argv[2];
if (mode === '--inject') console.log(fault({ delay_ms: 2000, fail: false }));
else if (mode === '--restore') console.log(fault(quiet));
else if (mode === '--status') console.log(fault());
else if (mode) throw new Error('Usage: node scripts/lab5-demo.mjs [--inject | --restore | --status]');
else await run();
