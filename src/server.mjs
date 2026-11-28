import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { SOURCES, KINDS, SEVERITIES, seedEvents, queryEvents, getEvent, seismicSummary } from './index.mjs';

/** Rate limiter keyed by IPv4 address or IPv6 /64 prefix. */
export class RateLimiter {
  constructor({ limit = 120, windowMs = 60_000, now = () => Date.now() } = {}) {
    this.limit = limit; this.windowMs = windowMs; this.now = now; this.hits = new Map();
  }
  static key(ip = '') {
    ip = ip.replace(/^::ffff:/i, '');
    if (!isIPv6(ip)) return ip;
    // expand :: then keep first 4 groups (/64)
    let [head, tail] = ip.split('::');
    const h = head ? head.split(':') : [];
    const t = tail ? tail.split(':') : [];
    const groups = ip.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
    return groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, '')).join(':') + '::/64';
  }
  check(ip) {
    const k = RateLimiter.key(ip);
    const t = this.now();
    let e = this.hits.get(k);
    if (!e || t >= e.reset) { e = { count: 0, reset: t + this.windowMs }; this.hits.set(k, e); }
    e.count++;
    if (this.hits.size > 10_000) for (const [kk, v] of this.hits) if (t >= v.reset) this.hits.delete(kk);
    return { allowed: e.count <= this.limit, remaining: Math.max(0, this.limit - e.count), retryAfterSec: Math.ceil((e.reset - t) / 1000) };
  }
}

export function openApiSpec(serverUrl = 'http://localhost:8787') {
  const q = (name, schema, description) => ({ name, in: 'query', required: false, schema, description });
  const ok = (ref) => ({ 200: { description: 'OK', content: { 'application/json': { schema: ref } } } });
  return {
    openapi: '3.1.0',
    info: { title: 'open-earth-pulse', version: '1.0.0', description: 'Unified multi-hazard feed (USGS, EMSC, NASA EONET, NOAA NWS, DWD, GDACS).', license: { name: 'MIT', identifier: 'MIT' } },
    servers: [{ url: serverUrl }],
    paths: {
      '/health': { get: { operationId: 'health', responses: ok({ type: 'object' }) } },
      '/openapi.json': { get: { operationId: 'openapi', responses: ok({ type: 'object' }) } },
      '/v1/sources': { get: { operationId: 'listSources', responses: ok({ type: 'object' }) } },
      '/v1/events': {
        get: {
          operationId: 'listEvents',
          parameters: [
            q('kind', { enum: KINDS }, 'Hazard kind'), q('severity', { enum: SEVERITIES }, 'Severity'),
            q('minMag', { type: 'number' }, 'Minimum magnitude'), q('lat', { type: 'number' }), q('lng', { type: 'number' }),
            q('radiusKm', { type: 'number' }), q('limit', { type: 'integer', minimum: 1, maximum: 500 }),
          ],
          responses: ok({ $ref: '#/components/schemas/EventList' }),
        },
      },
      '/v1/events/{id}': {
        get: {
          operationId: 'getEvent',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { ...ok({ $ref: '#/components/schemas/HazardEvent' }), 404: { description: 'Not found' } },
        },
      },
      '/v1/summary': { get: { operationId: 'summary', responses: ok({ type: 'object' }) } },
    },
    components: {
      schemas: {
        HazardEvent: {
          type: 'object',
          required: ['eventId', 'kind', 'title', 'severity', 'lat', 'lng'],
          properties: {
            eventId: { type: 'string' }, kind: { enum: KINDS }, title: { type: 'string' }, severity: { enum: SEVERITIES },
            magnitude: { type: ['number', 'null'] }, depthKm: { type: ['number', 'null'] }, lat: { type: 'number' }, lng: { type: 'number' },
            occurredAt: { type: ['string', 'null'], format: 'date-time' }, updatedAt: { type: ['string', 'null'], format: 'date-time' },
            region: { type: 'string' }, source: { type: 'string' }, license: { type: 'string' }, officialUrl: { type: 'string', format: 'uri' },
            tsunamiFlag: { type: 'boolean' },
          },
        },
        EventList: { type: 'object', properties: { count: { type: 'integer' }, events: { type: 'array', items: { $ref: '#/components/schemas/HazardEvent' } } } },
      },
    },
  };
}

export function createApp({ events = seedEvents(), limiter = new RateLimiter(), getEvents } = {}) {
  return createServer(async (req, res) => {
    const send = (status, body, extra = {}) => {
      const text = JSON.stringify(body);
      const etag = '"' + createHash('sha256').update(text).digest('hex').slice(0, 32) + '"';
      const h = {
        'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, OPTIONS', 'x-content-type-options': 'nosniff',
        'cache-control': 'public, max-age=30', etag, ...extra,
      };
      if (status === 200 && req.headers['if-none-match'] === etag) { res.writeHead(304, h); return res.end(); }
      res.writeHead(status, h);
      res.end(req.method === 'HEAD' ? undefined : text);
    };
    try {
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'if-none-match' }); return res.end(); }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD, OPTIONS' });
      const rl = limiter.check(req.socket.remoteAddress);
      if (!rl.allowed) return send(429, { error: 'rate_limited' }, { 'retry-after': String(rl.retryAfterSec) });
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname.replace(/\/+$/, '') || '/';
      const data = getEvents ? await getEvents() : events;
      if (p === '/health') return send(200, { status: 'ok', events: data.length });
      if (p === '/openapi.json') return send(200, openApiSpec(`http://${req.headers.host ?? 'localhost:8787'}`));
      if (p === '/v1/sources') return send(200, SOURCES);
      if (p === '/v1/summary') return send(200, seismicSummary(queryEvents(data, { ...Object.fromEntries(url.searchParams), limit: 500 })));
      if (p === '/v1/events') {
        const list = queryEvents(data, Object.fromEntries(url.searchParams));
        return send(200, { count: list.length, events: list });
      }
      const m = p.match(/^\/v1\/events\/(.+)$/);
      if (m) {
        const ev = getEvent(decodeURIComponent(m[1]), data);
        return ev ? send(200, ev) : send(404, { error: 'not_found' });
      }
      return send(404, { error: 'not_found' });
    } catch (e) {
      return send(500, { error: 'internal_error' });
    }
  });
}

export function serve({ port = 8787, host = '127.0.0.1', ...opts } = {}) {
  const app = createApp(opts);
  return new Promise((resolve) => app.listen(port, host, () => resolve(app)));
}
