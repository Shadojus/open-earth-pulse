import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as P from '../src/index.mjs';
import { createApp, RateLimiter } from '../src/server.mjs';
import { buildDb } from '../tools/build-data.mjs';

const cli = new URL('../src/cli.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const decode = (p) => decodeURIComponent(p);

test('seed has ~80 records across all required kinds, unique ids', () => {
  const s = P.seedEvents();
  assert.ok(s.length >= 75);
  assert.equal(new Set(s.map((e) => e.eventId)).size, s.length);
  for (const k of ['earthquake', 'volcano', 'wildfire', 'severe-storm', 'flood', 'tsunami', 'weather-alert']) {
    assert.ok(s.some((e) => e.kind === k), k);
  }
  for (const e of s) assert.ok(e.lat >= -90 && e.lat <= 90 && e.lng >= -180 && e.lng <= 180, e.eventId);
});

test('SOURCES allowlist and URL guard', () => {
  assert.equal(P.ALLOWED_HOSTS.length, 6);
  assert.ok(P.isAllowedUrl(P.LIVE_URLS.usgs));
  for (const u of Object.values(P.LIVE_URLS)) assert.ok(P.isAllowedUrl(u), u);
  for (const bad of ['http://earthquake.usgs.gov/x', 'https://evil.example/x', 'https://u:p@earthquake.usgs.gov/', 'https://earthquake.usgs.gov.evil.com/', 'https://127.0.0.1/', 'nonsense'])
    assert.equal(P.isAllowedUrl(bad), false, bad);
});

test('Gutenberg-Richter energy', () => {
  assert.ok(Math.abs(Math.log10(P.energyJoules(6)) - 13.8) < 1e-9);
  assert.ok(Math.abs(P.energyJoules(7) / P.energyJoules(6) - 10 ** 1.5) < 1e-6);
  assert.equal(P.energyJoules(NaN), 0);
  const s = P.seismicSummary([
    { kind: 'earthquake', magnitude: 6, tsunamiFlag: true, eventId: 'a' },
    { kind: 'earthquake', magnitude: 7, tsunamiFlag: false, eventId: 'b' },
    { kind: 'volcano', magnitude: null, eventId: 'c' },
  ]);
  assert.equal(s.earthquakeCount, 2);
  assert.equal(s.maxMagnitude, 7);
  assert.equal(s.tsunamiFlags, 1);
  assert.ok(Math.abs(s.totalEnergyJoules - (P.energyJoules(6) + P.energyJoules(7))) < 1);
});

test('normalizers', () => {
  const u = P.normalizeUsgs({ features: [{ id: 'x1', geometry: { coordinates: [10.1234, 20.5, 33] }, properties: { mag: 6.4, place: 'Somewhere', time: 1700000000000, updated: 1700000100000, tsunami: 1 } }] });
  assert.equal(u[0].eventId, 'usgs:x1'); assert.equal(u[0].severity, 'severe'); assert.equal(u[0].lat, 20.5); assert.equal(u[0].tsunamiFlag, true);
  assert.match(u[0].occurredAt, /^2023-11-14T22:13:20Z$/);
  const e = P.normalizeEonet({ events: [{ id: 'EONET_1', title: 'Fire', categories: [{ id: 'wildfires' }], geometry: [{ type: 'Point', date: '2026-01-01T00:00:00Z', coordinates: [-120, 38] }] }, { id: 'EONET_2', categories: [{ id: 'other' }], geometry: [] }] });
  assert.equal(e.length, 1); assert.equal(e[0].kind, 'wildfire');
  const em = P.normalizeEmsc({ features: [{ id: '1', geometry: { coordinates: [5, 40, -10] }, properties: { unid: 'U1', mag: 5, flynn_region: 'ITALY', time: '2026-01-01T00:00:00.0Z' } }] });
  assert.equal(em[0].depthKm, 10); assert.equal(em[0].eventId, 'emsc:U1');
  const n = P.normalizeNws({ features: [{ id: 'https://api.weather.gov/alerts/1', geometry: { coordinates: [[[-100, 30], [-98, 30], [-98, 32], [-100, 32]]] }, properties: { event: 'Tornado Warning', severity: 'Extreme', sent: '2026-01-01T00:00:00Z', areaDesc: 'TX' } }] });
  assert.equal(n[0].severity, 'extreme'); assert.equal(n[0].lat, 31);
  const d = P.normalizeDwdCap('<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2"><identifier>X1</identifier><sent>2026-01-01T00:00:00Z</sent><info><language>de-DE</language><event>STURM</event><severity>Severe</severity><headline>Amtliche WARNUNG</headline><area><areaDesc>Berlin</areaDesc><polygon>52.0,13.0 52.0,14.0 53.0,14.0 53.0,13.0</polygon></area></info></alert>');
  assert.equal(d[0].source, 'dwd-cap'); assert.equal(d[0].lat, 52.5);
  const g = P.normalizeGdacs({ features: [{ geometry: { coordinates: [100, 5] }, properties: { eventtype: 'FL', eventid: 9, alertlevel: 'Red', name: 'Flood' } }] });
  assert.equal(g[0].kind, 'flood'); assert.equal(g[0].severity, 'extreme');
});

test('fetchAllowed blocks and fetchLive tolerates failures', async () => {
  await assert.rejects(P.fetchAllowed('https://evil.example/'), /Blocked/);
  const fetchImpl = async (url) => (url.includes('usgs') ? { ok: true, json: async () => ({ features: [] }) } : { ok: false, status: 500 });
  const r = await P.fetchLive(['usgs', 'eonet'], { fetchImpl });
  assert.equal(r.errors.length, 1);
});

test('queryEvents', () => {
  const q = P.queryEvents(P.seedEvents(), { kind: 'earthquake', minMag: 6, limit: 5 });
  assert.ok(q.length > 0 && q.every((e) => e.magnitude >= 6));
  const near = P.queryEvents(P.seedEvents(), { lat: 37.5, lng: 137.2, radiusKm: 100 });
  assert.equal(near[0].eventId, 'usgs:us7000n9k1');
  assert.equal(P.getEvent('nope'), null);
});

test('RateLimiter groups IPv6 by /64', () => {
  assert.equal(RateLimiter.key('2001:db8:1:2:aaaa::1'), RateLimiter.key('2001:db8:1:2:bbbb:0:0:9'));
  assert.notEqual(RateLimiter.key('2001:db8:1:3::1'), RateLimiter.key('2001:db8:1:2::1'));
  assert.equal(RateLimiter.key('::ffff:1.2.3.4'), '1.2.3.4');
  let t = 0;
  const rl = new RateLimiter({ limit: 2, windowMs: 1000, now: () => t });
  assert.ok(rl.check('1.1.1.1').allowed); assert.ok(rl.check('1.1.1.1').allowed);
  assert.equal(rl.check('1.1.1.1').allowed, false);
  t = 1001; assert.ok(rl.check('1.1.1.1').allowed);
});

test('HTTP: OpenAPI 3.1.0, ETag 304, 404, rate limit', async () => {
  const app = createApp({ limiter: new RateLimiter({ limit: 1000 }) });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  try {
    const spec = await (await fetch(`${base}/openapi.json`)).json();
    assert.equal(spec.openapi, '3.1.0');
    const r1 = await fetch(`${base}/v1/events?kind=earthquake&limit=3`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('access-control-allow-origin'), '*');
    const etag = r1.headers.get('etag');
    assert.ok(etag);
    assert.equal((await r1.json()).count, 3);
    const r2 = await fetch(`${base}/v1/events?kind=earthquake&limit=3`, { headers: { 'if-none-match': etag } });
    assert.equal(r2.status, 304);
    assert.equal((await fetch(`${base}/v1/events/${encodeURIComponent('usgs:us7000n9k1')}`)).status, 200);
    assert.equal((await fetch(`${base}/v1/events/zzz`)).status, 404);
    assert.equal((await fetch(`${base}/v1/summary`)).status, 200);
    assert.equal((await fetch(`${base}/v1/sources`)).status, 200);
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/health`, { method: 'POST' })).status, 405);
  } finally { app.close(); }
  const app2 = createApp({ limiter: new RateLimiter({ limit: 1 }) });
  await new Promise((r) => app2.listen(0, '127.0.0.1', r));
  try {
    const b = `http://127.0.0.1:${app2.address().port}/health`;
    assert.equal((await fetch(b)).status, 200);
    assert.equal((await fetch(b)).status, 429);
  } finally { app2.close(); }
});

test('SQLite build', () => {
  const db = buildDb(':memory:', P.seedEvents());
  assert.equal(db.prepare('SELECT COUNT(*) c FROM events').get().c, P.seedEvents().length);
  assert.ok(db.prepare("SELECT COUNT(*) c FROM events WHERE kind='earthquake' AND magnitude>=6").get().c > 0);
  db.close();
});

test('CLI', () => {
  const r = spawnSync(process.execPath, [cli, 'events', '--kind', 'volcano', '--json', '--limit', '3'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  const list = JSON.parse(r.stdout);
  assert.equal(list.length, 3); assert.ok(list.every((e) => e.kind === 'volcano'));
  const s = spawnSync(process.execPath, [cli, 'summary'], { encoding: 'utf8' });
  assert.ok(JSON.parse(s.stdout).totalEnergyJoules > 0);
  assert.equal(spawnSync(process.execPath, [cli, 'bogus'], { encoding: 'utf8' }).status, 2);
});

test('MCP stdio JSON-RPC', async () => {
  const child = spawn(process.execPath, [cli, '--mcp'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = [];
  let buf = '';
  child.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'magnitude_energy', arguments: { magnitude: 6 } } });
  send({ jsonrpc: '2.0', id: 4, method: 'nope' });
  const deadline = Date.now() + 8000;
  while (lines.length < 4 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  child.kill();
  const by = Object.fromEntries(lines.map((l) => [l.id, l]));
  assert.equal(by[1].result.protocolVersion, '2024-11-05');
  assert.ok(by[2].result.tools.some((t) => t.name === 'list_events'));
  assert.ok(JSON.parse(by[3].result.content[0].text).joules > 0);
  assert.equal(by[4].error.code, -32601);
});
