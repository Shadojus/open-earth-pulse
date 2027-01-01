import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { SOURCES, KINDS, SEVERITIES, seedEvents, queryEvents, getEvent, seismicSummary, fetchLive } from './index.mjs';

/** Rate limiter keyed by IPv4 address or IPv6 /64 prefix. */
export class RateLimiter {
  constructor({ limit = 120, windowMs = 60_000, maxKeys = 10_000, now = () => Date.now() } = {}) {
    this.limit = limit; this.windowMs = windowMs; this.maxKeys = maxKeys; this.now = now; this.hits = new Map();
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
    if (!e || t >= e.reset) {
      // Re-insert so the map stays ordered by reset time; evicting the oldest is then O(1).
      this.hits.delete(k);
      while (this.hits.size >= this.maxKeys) this.hits.delete(this.hits.keys().next().value);
      e = { count: 0, reset: t + this.windowMs };
      this.hits.set(k, e);
    }
    e.count++;
    return { allowed: e.count <= this.limit, remaining: Math.max(0, this.limit - e.count), retryAfterSec: Math.ceil((e.reset - t) / 1000) };
  }
}

export function openApiSpec(serverUrl = 'http://localhost:8787') {
  const q = (name, schema, description) => ({ name, in: 'query', required: false, schema, description });
  const ok = (ref) => ({ 200: { description: 'OK', content: { 'application/json': { schema: ref } } } });
  const liveParam = q('live', { type: 'string', enum: ['0', '1', 'true', 'false'] }, 'Fetch live upstream feeds (cached 60s)');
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
            q('radiusKm', { type: 'number' }), q('limit', { type: 'integer', minimum: 1, maximum: 500 }), liveParam,
          ],
          responses: ok({ $ref: '#/components/schemas/EventList' }),
        },
      },
      '/v1/events/near': {
        get: {
          operationId: 'nearEvents',
          parameters: [
            { name: 'lat', in: 'query', required: true, schema: { type: 'number' } },
            { name: 'lng', in: 'query', required: true, schema: { type: 'number' } },
            q('radiusKm', { type: 'number', default: 500 }), q('kind', { enum: KINDS }),
            q('minMag', { type: 'number' }), q('limit', { type: 'integer', minimum: 1, maximum: 500 }), liveParam,
          ],
          responses: { ...ok({ $ref: '#/components/schemas/EventList' }), 400: { description: 'Invalid coordinates' } },
        },
      },
      '/v1/events/{id}': {
        get: {
          operationId: 'getEvent',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, liveParam],
          responses: { ...ok({ $ref: '#/components/schemas/HazardEvent' }), 404: { description: 'Not found' } },
        },
      },
      '/v1/summary': {
        get: {
          operationId: 'summary',
          parameters: [q('kind', { enum: KINDS }), q('minMag', { type: 'number' }), liveParam],
          responses: ok({ type: 'object' }),
        },
      },
    },
    components: {
      schemas: {
        HazardEvent: {
          type: 'object',
          required: ['eventId', 'kind', 'title', 'severity'],
          properties: {
            eventId: { type: 'string' }, kind: { enum: KINDS }, title: { type: 'string' }, severity: { enum: SEVERITIES },
            magnitude: { type: ['number', 'null'] }, depthKm: { type: ['number', 'null'] },
            lat: { type: ['number', 'null'] }, lng: { type: ['number', 'null'] },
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

/** The Host header is client-controlled; only echo a plain host[:port]. */
const safeHost = (h) => (/^(?:[a-z0-9.-]{1,253}|\[[0-9a-f:.]{2,45}\])(?::\d{1,5})?$/i.test(h ?? '') ? h : 'localhost:8787');

const wantsLive = (sp, defaultLive) => {
  const v = sp.get('live');
  if (v == null) return defaultLive;
  return v === '1' || v.toLowerCase() === 'true';
};

export function createApp({
  events = seedEvents(),
  limiter = new RateLimiter(),
  getEvents,
  fetchLiveImpl = fetchLive,
  liveCacheMs = 60_000,
  defaultLive = false,
  now = () => Date.now(),
} = {}) {
  let liveCache = null;
  let livePending = null;

  async function resolveData(live) {
    if (live) {
      const t = now();
      if (!liveCache || t - liveCache.fetchedAt >= liveCacheMs) {
        // Concurrent requests share one upstream refresh.
        livePending ??= (async () => {
          const res = await fetchLiveImpl();
          const fallback = res.events.length === 0;
          liveCache = {
            fetchedAt: t,
            events: fallback ? events : res.events,
            isLive: !fallback,
            fallback,
            errors: res.errors,
          };
        })().finally(() => { livePending = null; });
        await livePending;
      }
      return liveCache;
    }
    const list = getEvents ? await getEvents() : events;
    return { events: list, isLive: false, fallback: false, errors: [] };
  }

  const app = createServer(async (req, res) => {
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
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'if-none-match' });
        return res.end();
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD, OPTIONS' });
      const rl = limiter.check(req.socket.remoteAddress);
      if (!rl.allowed) return send(429, { error: 'rate_limited' }, { 'retry-after': String(rl.retryAfterSec) });
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname.replace(/\/+$/, '') || '/';

      // Static/metadata endpoints MUST NEVER trigger upstream live fetches.
      if (p === '/health') return send(200, { status: 'ok', events: events.length, liveCached: Boolean(liveCache) });
      if (p === '/openapi.json') return send(200, openApiSpec(`http://${safeHost(req.headers.host)}`), { 'cache-control': 'no-store' });
      if (p === '/v1/sources') return send(200, SOURCES);

      const live = wantsLive(url.searchParams, defaultLive);
      const liveMeta = (ctx) => (live ? { isLive: ctx.isLive, fallback: ctx.fallback, errors: ctx.errors } : {});

      if (p === '/v1/summary') {
        const ctx = await resolveData(live);
        const s = seismicSummary(queryEvents(ctx.events, { ...Object.fromEntries(url.searchParams), limit: 500 }));
        return send(200, { ...s, ...liveMeta(ctx) });
      }
      if (p === '/v1/events/near') {
        const lat = Number(url.searchParams.get('lat'));
        const lng = Number(url.searchParams.get('lng'));
        if (!url.searchParams.get('lat')?.trim() || !url.searchParams.get('lng')?.trim() || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
          return send(400, { error: 'invalid_coordinates' });
        }
        const ctx = await resolveData(live);
        const params = Object.fromEntries(url.searchParams);
        const list = queryEvents(ctx.events, { ...params, lat, lng, radiusKm: params.radiusKm ?? params.radius ?? 500 });
        return send(200, { count: list.length, events: list, ...liveMeta(ctx) });
      }
      if (p === '/v1/events') {
        const sp = url.searchParams;
        if (sp.has('lat') || sp.has('lng') || sp.has('radiusKm') || sp.has('radius')) {
          const checkCoord = (k, max) => {
            if (!sp.has(k)) return true;
            const raw = sp.get(k)?.trim() ?? '';
            const n = Number(raw);
            return raw !== '' && Number.isFinite(n) && Math.abs(n) <= max;
          };
          const checkRad = (k) => {
            if (!sp.has(k)) return true;
            const raw = sp.get(k)?.trim() ?? '';
            const n = Number(raw);
            return raw !== '' && Number.isFinite(n) && n >= 0;
          };
          if (!checkCoord('lat', 90) || !checkCoord('lng', 180) || !checkRad('radiusKm') || !checkRad('radius')) {
            return send(400, { error: 'invalid_coordinates' });
          }
        }
        const ctx = await resolveData(live);
        const list = queryEvents(ctx.events, Object.fromEntries(sp));
        return send(200, { count: list.length, events: list, ...liveMeta(ctx) });
      }
      const m = p.match(/^\/v1\/events\/(.+)$/);
      if (m) {
        let id;
        try { id = decodeURIComponent(m[1]); } catch { return send(400, { error: 'invalid_id' }); }
        const ctx = await resolveData(live);
        const ev = getEvent(id, ctx.events);
        return ev ? send(200, live ? { ...ev, ...liveMeta(ctx) } : ev) : send(404, { error: 'not_found', ...liveMeta(ctx) });
      }
      return send(404, { error: 'not_found' });
    } catch (e) {
      return send(500, { error: 'internal_error' });
    }
  });
  app.headersTimeout = 10_000;
  app.requestTimeout = 15_000;
  app.maxConnections = 512;
  return app;
}

export function serve({ port = 8787, host = '127.0.0.1', ...opts } = {}) {
  const app = createApp(opts);
  return new Promise((resolve, reject) => {
    app.once('error', reject);
    app.listen(port, host, () => { app.off('error', reject); resolve(app); });
  });
}
