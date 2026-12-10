import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { verify, verifyInternal } from './auth.mjs';
import { AppError as HttpError } from './errors.mjs';
import { log } from './log.mjs';
import { addAttributes, endSpan, parseTraceparent, startSpan, withSpan } from './telemetry.mjs';
import { recordHttpRequest, renderMetrics } from './metrics.mjs';

export { HttpError, log };
const responseTag = Symbol('response');
export const response = (status, body) => ({ [responseTag]: true, status, body });
const seconds = started => Number(process.hrtime.bigint() - started) / 1e9;

export function createServer({ service, routes, onClose }) {
  const compiled = routes.map(route => ({ ...route, parts: route.path.split('/').filter(Boolean) }));
  const server = http.createServer(async (req, res) => {
    const started = process.hrtime.bigint();
    const requestUrl = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && requestUrl.pathname === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(renderMetrics());
    }
    const requestId = /^[\w-]{1,80}$/.test(req.headers['x-request-id'] || '') ? req.headers['x-request-id'] : randomUUID();
    const parent = parseTraceparent(req.headers.traceparent);
    const span = startSpan(`${req.method} ${requestUrl.pathname}`, {
      kind: 'SERVER', parent,
      attributes: {
        'http.method': req.method, 'http.target': requestUrl.pathname, 'http.user_agent': req.headers['user-agent'],
        'service.name': service, 'service.instance.id': process.env.INSTANCE_ID || `${service}-${process.pid}`,
      },
    });
    let routePath = 'unmatched';
    let status = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('X-Request-ID', requestId);
    res.setHeader('X-Instance', process.env.INSTANCE_ID || `${service}-${process.pid}`);
    res.setHeader('X-Trace-Id', span.traceId);
    res.setHeader('Cache-Control', 'no-store');

    await withSpan(span, async () => {
      try {
        const url = requestUrl;
        const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        const route = compiled.find(r => r.method === req.method && r.parts.length === parts.length && r.parts.every((v, i) => v.startsWith(':') || v === parts[i]));
        if (!route) throw new HttpError(404, 'NOT_FOUND', '接口不存在');
        routePath = route.path;
        const actor = verify(req.headers.authorization);
        if (route.role === 'INTERNAL') {
          if (!verifyInternal(req.headers['x-internal-token'])) throw new HttpError(401, 'UNAUTHORIZED', '内部调用认证失败');
        } else if (route.role && route.role !== 'PUBLIC') {
          if (!actor) throw new HttpError(401, 'UNAUTHORIZED', '请先选择账号登录');
          if (route.role !== 'ANY' && actor.role !== route.role) throw new HttpError(403, 'FORBIDDEN', '当前身份无权执行此操作');
        }
        let raw = ''; let bytes = 0;
        for await (const chunk of req) {
          bytes += chunk.length;
          if (bytes > 65536) throw new HttpError(413, 'BODY_TOO_LARGE', '请求内容过大');
          raw += chunk;
        }
        let body = {};
        if (raw) {
          try { body = JSON.parse(raw); } catch { throw new HttpError(400, 'INVALID_JSON', '请求内容须为有效 JSON'); }
          if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'INVALID_BODY', '请求内容须为 JSON 对象');
        }
        const params = Object.fromEntries(route.parts.flatMap((v, i) => v.startsWith(':') ? [[v.slice(1), parts[i]]] : []));
        const result = await route.handler({ req, res, params, query: url.searchParams, body, actor, requestId, span, startedAt: started });
        const responseStatus = result?.[responseTag] ? result.status : 200;
        const responseBody = result?.[responseTag] ? result.body : result ?? {};
        status = responseStatus;
        res.writeHead(status);
        res.end(JSON.stringify(responseBody));
        const orderId = responseBody.order?.id || body.order_id || body.aggregate_id || (service === 'order' ? params.id : undefined);
        addAttributes(span, { 'order.id': orderId, 'http.route': routePath });
        endSpan(span, {
          status: status >= 500 ? 'ERROR' : 'OK',
          name: `${req.method} ${routePath}`,
          attributes: { 'http.status_code': status, 'http.route': routePath, ...(orderId ? { 'order.id': orderId } : {}) },
        });
        recordHttpRequest(service, req.method, routePath, status, seconds(started));
        if (req.method !== 'GET') log(service, 'request', { request_id: requestId, method: req.method, path: url.pathname, status, order_id: orderId, duration_ms: Math.round(seconds(started) * 1000) });
      } catch (error) {
        status = error.status || 500;
        if (!res.headersSent) {
          if (error.headers && typeof error.headers === 'object') {
            for (const [name, value] of Object.entries(error.headers)) res.setHeader(name, value);
          }
          res.writeHead(status);
        }
        res.end(JSON.stringify({ error: { code: error.code || 'INTERNAL_ERROR', message: status === 500 ? '服务暂时无法完成请求' : error.message, ...(error.details ? { details: error.details } : {}) }, request_id: requestId }));
        endSpan(span, {
          status: status >= 500 ? 'ERROR' : 'OK',
          name: `${req.method} ${routePath}`,
          attributes: { 'http.status_code': status, 'http.route': routePath, 'error.code': error.code, 'error.type': error.name },
        });
        recordHttpRequest(service, req.method, routePath, status, seconds(started));
        log(service, 'request_error', { level: status >= 500 ? 'error' : 'warn', request_id: requestId, method: req.method, path: req.url, status, code: error.code, message: error.message, duration_ms: Math.round(seconds(started) * 1000) });
      }
    });
  });
  if (onClose) server.on('close', onClose);
  return server;
}

export async function httpJson(url, { method = 'GET', body, headers = {}, timeoutMs = 1500, internal = true } = {}) {
  const auth = internal ? { 'X-Internal-Token': process.env.INTERNAL_TOKEN || 'lab3-local-internal' } : {};
  let result;
  try {
    result = await fetch(url, { method, headers: { 'Content-Type': 'application/json', ...auth, ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new HttpError(503, 'DEPENDENCY_UNAVAILABLE', '相关服务暂时不可用，系统将保留进度，请稍后重试', { cause: error.name });
  }
  let value;
  try { value = await result.json(); } catch { throw new HttpError(502, 'BAD_UPSTREAM_RESPONSE', '相关服务返回了无法识别的结果'); }
  if (!result.ok) throw new HttpError(result.status, value.error?.code || 'UPSTREAM_ERROR', value.error?.message || '相关服务未能完成操作', value.error?.details);
  return value;
}
