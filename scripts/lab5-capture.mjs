import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
if (existsSync(path.join(root, '.env'))) process.loadEnvFile(path.join(root, '.env'));
const stage = process.argv[2] || 'recovery';
if (!['baseline', 'fault', 'recovery', 'explore'].includes(stage)) throw new Error('Use baseline, fault, recovery or explore');
const browserPath = process.env.BROWSER_PATH || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find(existsSync);
if (!browserPath) throw new Error('Set BROWSER_PATH to a Chrome or Edge executable');
const grafana = process.env.GRAFANA_URL || 'http://127.0.0.1:' + (process.env.GRAFANA_PORT || 3000);
const port = Number(process.env.BROWSER_DEBUG_PORT || 9333);
const output = path.resolve(root, process.env.LAB5_IMAGE_DIR || '.runtime/lab5/images');
const evidence = path.resolve(root, process.env.LAB5_EVIDENCE_DIR || '.runtime/lab5');
mkdirSync(output, { recursive: true });
mkdirSync(path.join(root, '.runtime'), { recursive: true });
const runtime = mkdtempSync(path.join(root, '.runtime', 'grafana-shot-'));
const logFile = openSync(path.join(runtime, 'edge.log'), 'a');
const browser = spawn(browserPath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(runtime, 'profile')}`, 'about:blank'], { stdio: ['ignore', logFile, logFile], windowsHide: true });

closeSync(logFile);
const exited = new Promise(resolve => browser.once('close', resolve));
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
  await command('Emulation.setDeviceMetricsOverride', { width: 1600, height: file.includes('dashboard') ? 1126 : 1000, deviceScaleFactor: 1, mobile: false }, sessionId);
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

  const files = [];
  const end = Number(process.env.CAPTURE_END_MS);
  const window = end ? ('from=' + (end - 150000) + '&to=' + end) : 'from=now-3m&to=now';
  const dashboardUrl = grafana + '/d/lab5-observability/lab5?kiosk&' + window;
  if (stage === 'baseline' || stage === 'fault') {
    const name = stage === 'baseline' ? 'grafana-dashboard.png' : 'grafana-dashboard-fault.png';
    files.push(await shot(dashboardUrl, name, 4500, "document.body?.innerText.includes('订单详情请求速率')"));
  }
  if (stage === 'fault' || stage === 'recovery') {
    const name = stage === 'fault' ? 'grafana-alerts-firing.png' : 'grafana-alerts-normal.png';
    files.push(await shot(grafana + '/alerting/grafana/lab5-order-query-slo/view', name, 5500));
  }
  if (stage === 'explore') {
    const { phases } = JSON.parse(readFileSync(path.join(evidence, 'lab5-fault.json'), 'utf8'));
    const id = phases.fault.trace.trace_id;
    const range = { from: String(Date.parse(phases.fault.started_at) - 60000), to: String(Date.parse(phases.fault.snapshot.captured_at) + 60000) };
    const explore = (datasource, query) => grafana + '/explore?schemaVersion=1&orgId=1&panes=' +
      encodeURIComponent(JSON.stringify({ lab: { datasource, queries: [{ refId: 'A', ...query }], range } }));
    files.push(await shot(explore('loki', { expr: phases.fault.logql }), 'grafana-logs.png', 6500));
    files.push(await shot(explore('tempo', { queryType: 'traceql', query: id }), 'grafana-trace.png', 7500));
  }
  console.log(JSON.stringify({ captured: files }, null, 2));
} catch (error) {
  console.error(error.stack);
  process.exitCode = 1;
} finally {
  if (socket?.readyState === WebSocket.OPEN) { try { await command('Browser.close'); } catch {} socket.close(); }
  browser.kill();
  await exited;
  rmSync(runtime, { recursive: true, force: true, maxRetries: 3 });
}
