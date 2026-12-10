import { spawn } from 'node:child_process';
import { mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const browserPath = process.env.BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const grafana = process.env.GRAFANA_URL || 'http://127.0.0.1:3000';
const port = Number(process.env.BROWSER_DEBUG_PORT || 9333);
const runtime = path.join(root, '.runtime', `grafana-shot-${process.pid}`);
const output = path.join(root, 'docs', 'images');
mkdirSync(runtime, { recursive: true });
mkdirSync(output, { recursive: true });
const logFile = openSync(path.join(runtime, 'edge.log'), 'a');
const browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(runtime, 'profile')}`, 'about:blank'], { stdio: ['ignore', logFile, logFile], windowsHide: true });

let socket; let seq = 0; const pending = new Map();
function command(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout ${method}`)); }, 15000);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}
async function evaluate(session, expression) {
  const result = await command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
}
async function until(session, expression, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await evaluate(session, expression)) return; await delay(250); }
  throw new Error(`timeout waiting for ${label}`);
}
async function shot(url, file, waitMs, readyExpression, clickText) {
  const { targetId } = await command('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await command('Target.attachToTarget', { targetId, flatten: true });
  await command('Runtime.enable', {}, sessionId);
  await command('Page.enable', {}, sessionId);
  await command('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false }, sessionId);
  await command('Page.navigate', { url }, sessionId);
  if (readyExpression) await until(sessionId, readyExpression, file);
  await delay(waitMs);
  if (clickText) {
    await evaluate(sessionId, `(() => { const el = [...document.querySelectorAll('a,button')].find(node => node.textContent.includes(${JSON.stringify(clickText)})); if (el) el.click(); })()`);
    await delay(5000);
  }
  const { data } = await command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, sessionId);
  writeFileSync(path.join(output, file), Buffer.from(data, 'base64'));
  await command('Target.closeTarget', { targetId });
  return file;
}

try {
  let version;
  for (let i = 0; i < 80 && !version; i++) {
    try { version = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(500) })).json(); }
    catch { await delay(100); }
  }
  if (!version) throw new Error('browser did not start');
  socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const task = pending.get(message.id);
      if (!task) return;
      pending.delete(message.id);
      message.error ? task.reject(new Error(JSON.stringify(message.error))) : task.resolve(message.result);
    }
  });

  const dashboardUrl = `${grafana}/d/lab5-observability/lab5?kiosk&from=now-15m&to=now&refresh=10s`;
  const files = [];
  files.push(await shot(dashboardUrl, 'grafana-dashboard.png', 9000, `document.readyState === 'complete'`));
  files.push(await shot(`${grafana}/alerting/list`, 'grafana-alerts.png', 5000));
  const lokiQuery = encodeURIComponent(JSON.stringify({ datasource: 'loki', queries: [{ refId: 'A', expr: '{service="order-query"} | json | action="query_result"' }], range: { from: 'now-30m', to: 'now' } }));
  files.push(await shot(`${grafana}/explore?left=${lokiQuery}`, 'grafana-logs.png', 7000));
  const evidenceFile = path.join(root, 'docs', 'evidence', 'lab5-fault.json');
  if (readFileSync(evidenceFile, 'utf8')) {
    const evidence = JSON.parse(readFileSync(evidenceFile, 'utf8'));
    const traceId = evidence.phases?.fault?.trace?.trace_id;
    if (traceId) {
      const traceQuery = encodeURIComponent(JSON.stringify({ datasource: 'tempo', queries: [{ refId: 'A', queryType: 'traceql', query: `{ trace:id = "${traceId}" }` }], range: { from: 'now-1h', to: 'now' } }));
      files.push(await shot(`${grafana}/explore?left=${traceQuery}`, 'grafana-trace.png', 6000, null, traceId.slice(0, 8)));
    }
  }
  console.log(JSON.stringify({ captured: files }, null, 2));
} catch (error) {
  console.error(error.stack);
  process.exitCode = 1;
} finally {
  if (socket?.readyState === WebSocket.OPEN) { try { await command('Browser.close'); } catch {} socket.close(); }
  browser.kill();
}
