import { readdirSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { expressions, validateTrace } from './lab5-evidence.mjs';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js 24+ is required for built-in SQLite.');
let checked = 0;
function walk(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (['vendor','.git','.runtime','data','node_modules'].includes(item.name)) continue;
    const absolute = path.join(dir, item.name);
    if (item.isDirectory()) walk(absolute);
    else if (/\.(mjs|js)$/.test(item.name)) {
      const result = spawnSync(process.execPath, ['--check', absolute], { stdio: 'inherit' });
      if (result.error || result.status !== 0) throw result.error || new Error(`Syntax error: ${path.relative(root, absolute)}`);
      checked++;
    }
  }
}
walk(root);
for (const file of ['README.md','report-lab5.md','package-lock.json','scripts/lab5-demo.mjs','scripts/lab5-evidence.mjs','docs/evidence/lab5-fault.json','docs/data-model.png','compose.yaml','deploy/observability/prometheus.yaml','deploy/observability/grafana/dashboards/lab5-observability.json','deploy/observability/grafana/provisioning/alerting/rules.yaml','contracts/driver-profile.pact.json','frontend/vendor/leaflet/LICENSE']) {
  if (!existsSync(path.join(root, file))) throw new Error(`Missing deliverable: ${file}`);
}
const dashboard = JSON.parse(readFileSync(path.join(root, 'deploy/observability/grafana/dashboards/lab5-observability.json'), 'utf8'));
if (!dashboard.uid || !Array.isArray(dashboard.panels) || dashboard.panels.length < 6) throw new Error('Grafana dashboard is incomplete');
const alertRules = readFileSync(path.join(root, 'deploy/observability/grafana/provisioning/alerting/rules.yaml'), 'utf8');
if (!alertRules.includes('order_query_slo_total') || !alertRules.includes('for: 30s')) throw new Error('SLO alert rule is missing');
if (!alertRules.includes(expressions.slo_full_ratio_1m) || !dashboard.panels.some(p => p.targets.some(t => t.expr === expressions.slo_full_ratio_1m))) {
  throw new Error('The experiment, dashboard and Grafana rule must use the same SLI');
}
// Check the archived run without requiring a live stack or retained Tempo data.
const run = JSON.parse(readFileSync(path.join(root, 'docs/evidence/lab5-fault.json'), 'utf8'));
assert.equal(run.expressions.slo_full_ratio_1m, expressions.slo_full_ratio_1m);
for (const stage of ['baseline', 'fault', 'recovery']) {
  const { trace, logs, sample, snapshot, load } = run.phases[stage];
  const fault = stage === 'fault';
  assert.equal(trace.trace_id, sample.trace_id);
  validateTrace(trace.trace_id, trace.spans, logs, fault, run.order_id);
  assert.equal(snapshot.alerts.find(a => a.name === 'OrderQuerySLOBreach')?.state, fault ? 'firing' : 'inactive');
  assert.ok(snapshot.slo_full_ratio_1m !== null && (fault ? snapshot.slo_full_ratio_1m < 0.99 : snapshot.slo_full_ratio_1m >= 0.99));
  assert.ok(load.requests > 0 && load.short_circuits <= load.partial && load.partial <= load.requests);
}
assert.deepEqual(run.restored, { delay_ms: 0, fail: false });
const contract = JSON.parse(readFileSync(path.join(root, 'contracts', 'driver-profile.pact.json'), 'utf8'));
if (!Array.isArray(contract.interactions) || contract.interactions.length < 2) throw new Error('Pact contract needs at least two interactions');
for (const interaction of contract.interactions) {
  if (!interaction.request?.method || !interaction.request?.path || !interaction.response?.status) throw new Error('Pact interaction is incomplete');
}
const business = JSON.parse(readFileSync(path.join(root, 'contracts', 'openapi.json'), 'utf8'));
const operations = Object.values(business.paths).flatMap(pathItem => Object.values(pathItem));
console.log(`PASS: ${checked} JavaScript modules parse; ${operations.length} business API operations; ${contract.interactions.length} contract interactions; required deliverables exist; Node ${process.version}.`);
