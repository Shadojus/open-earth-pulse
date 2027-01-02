import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as P from '../src/index.mjs';
import { createApp, RateLimiter } from '../src/server.mjs';
import { handleMessage, TOOLS } from '../src/mcp.mjs';
import { main as cliMain, parseArgs } from '../src/cli.mjs';
import { buildDb } from '../tools/build-data.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'src', 'cli.mjs');
const mcpFile = path.join(root, 'src', 'mcp.mjs');

test('seed has verified real events, unique ids, harmonized sources, byte-identical copies', () => {
  const s = P.seedEvents({ seedOnly: true });
  assert.ok(s.length >= 60, `expected >= 60 seed events, got ${s.length}`);
  assert.equal(new Set(s.map((e) => e.eventId)).size, s.length);
  const sourceIds = new Set(P.SOURCES.sources.map((x) => x.id));
  for (const k of ['earthquake', 'volcano', 'wildfire', 'severe-storm', 'flood', 'weather-alert', 'sea-ice']) {
    assert.ok(s.some((e) => e.kind === k), `missing kind ${k}`);
  }
  assert.ok(s.some((e) => e.tsunamiFlag), 'expected at least one tsunamiFlag event');
  for (const e of s) {
    assert.ok(sourceIds.has(e.source), `unharmonized source ${e.source} on ${e.eventId}`);
    assert.match(e.officialUrl, /^https:\/\//, e.eventId);
    if (e.lat !== null || e.lng !== null) {
      assert.ok(typeof e.lat === 'number' && e.lat >= -90 && e.lat <= 90, e.eventId);
      assert.ok(typeof e.lng === 'number' && e.lng >= -180 && e.lng <= 180, e.eventId);
    }
  }
  // Byte-identical synced copies
  const rawSeed = fs.readFileSync(path.join(root, 'data', 'seed.json'), 'utf8');
  assert.equal(fs.readFileSync(path.join(root, 'docs', 'pulse-seed.json'), 'utf8'), rawSeed);
  assert.equal(fs.readFileSync(path.join(root, 'python', 'shadojus_earth_pulse', 'seed.json'), 'utf8'), rawSeed);
});

test('SOURCES allowlist and URL guard', () => {
  assert.equal(P.ALLOWED_HOSTS.length, 7);
  assert.ok(P.ALLOWED_HOSTS.includes('maps.dwd.de'));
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

test('normalizers (including NWS null geometry and DWD WFS GeoJSON)', () => {
  const u = P.normalizeUsgs({ features: [{ id: 'x1', geometry: { coordinates: [10.1234, 20.5, 33] }, properties: { mag: 6.4, place: 'Somewhere', time: 1700000000000, updated: 1700000100000, tsunami: 1 } }] });
  assert.equal(u[0].eventId, 'usgs:x1'); assert.equal(u[0].severity, 'severe'); assert.equal(u[0].lat, 20.5); assert.equal(u[0].tsunamiFlag, true);
  assert.match(u[0].occurredAt, /^2023-11-14T22:13:20Z$/);

  const e = P.normalizeEonet({ events: [{ id: 'EONET_1', title: 'Fire', categories: [{ id: 'wildfires' }], geometry: [{ type: 'Point', date: '2026-01-01T00:00:00Z', coordinates: [-120, 38], magnitudeValue: 5000 }] }, { id: 'EONET_2', categories: [{ id: 'other' }], geometry: [] }] });
  assert.equal(e.length, 1); assert.equal(e[0].kind, 'wildfire'); assert.equal(e[0].magnitude, null);

  const em = P.normalizeEmsc({ features: [{ id: '1', geometry: { coordinates: [5, 40, -10] }, properties: { unid: 'U1', mag: 5, flynn_region: 'ITALY', time: '2026-01-01T00:00:00.0Z' } }] });
  assert.equal(em[0].depthKm, 10); assert.equal(em[0].eventId, 'emsc:U1');

  // NWS: polygon AND null geometry both retained!
  const n = P.normalizeNws({
    features: [
      { id: 'https://api.weather.gov/alerts/1', geometry: { type: 'Polygon', coordinates: [[[-100, 30], [-98, 30], [-98, 32], [-100, 32]]] }, properties: { id: 'n1', event: 'Tornado Warning', severity: 'Extreme', sent: '2026-01-01T00:00:00Z', areaDesc: 'TX' } },
      { id: 'https://api.weather.gov/alerts/2', geometry: null, properties: { id: 'n2', event: 'Winter Storm Warning', severity: 'Severe', sent: '2026-01-01T01:00:00Z', areaDesc: 'Northern AK' } },
    ],
  });
  assert.equal(n.length, 2);
  assert.equal(n[0].severity, 'extreme'); assert.equal(n[0].lat, 31); assert.equal(n[0].source, 'noaa-nws');
  assert.equal(n[1].lat, null); assert.equal(n[1].lng, null); assert.equal(n[1].region, 'Northern AK');

  // Spatial query skips null lat/lng, non-spatial query retains them
  assert.equal(P.queryEvents(n, { kind: 'weather-alert' }).length, 2);
  assert.equal(P.queryEvents(n, { lat: 31, lng: -99, radiusKm: 100 }).length, 1);

  const dCap = P.normalizeDwdCap('<alert xmlns="urn:oasis:names:tc:emergency:cap:1.2"><identifier>X1</identifier><sent>2026-01-01T00:00:00Z</sent><info><language>de-DE</language><event>STURM</event><severity>Severe</severity><headline>Amtliche WARNUNG</headline><area><areaDesc>Berlin</areaDesc><polygon>52.0,13.0 52.0,14.0 53.0,14.0 53.0,13.0</polygon></area></info></alert>');
  assert.equal(dCap[0].source, 'dwd-cap'); assert.equal(dCap[0].lat, 52.5);

  const dWfs = P.normalizeDwdWfs({
    features: [
      { id: 'f1', geometry: { type: 'MultiPolygon', coordinates: [[[[10, 48], [12, 48], [12, 50], [10, 50]]]] }, properties: { IDENTIFIER: 'DWD-1', HEADLINE: 'Amtliche WARNUNG vor FROST', SEVERITY: 'Minor', SENT: '2026-11-28T11:32:00Z', NAME: 'Stadt Test' } },
      { id: 'f2', geometry: { type: 'MultiPolygon', coordinates: [[[[10, 48], [12, 48], [12, 50], [10, 50]]]] }, properties: { IDENTIFIER: 'DWD-1', HEADLINE: 'Amtliche WARNUNG vor FROST', SEVERITY: 'Minor', SENT: '2026-11-28T11:32:00Z', NAME: 'Stadt Test 2' } },
    ],
  });
  assert.equal(dWfs.length, 1, 'deduplicates by IDENTIFIER');
  assert.equal(dWfs[0].source, 'dwd-cap'); assert.equal(dWfs[0].lat, 49); assert.equal(dWfs[0].lng, 11);

  const g = P.normalizeGdacs({ features: [{ geometry: { type: 'Point', coordinates: [100, 5] }, properties: { eventtype: 'FL', eventid: 9, alertlevel: 'Red', eventname: 'Flood' } }] });
  assert.equal(g[0].kind, 'flood'); assert.equal(g[0].severity, 'extreme'); assert.equal(g[0].source, 'gdacs');
});

test('fetchAllowed blocks and fetchLive tolerates failures', async () => {
  await assert.rejects(P.fetchAllowed('https://evil.example/'), /Blocked/);
  const fetchImpl = async (url) => (url.includes('usgs') ? { ok: true, json: async () => ({ features: [] }) } : { ok: false, status: 500 });
  const r = await P.fetchLive(['usgs', 'eonet'], { fetchImpl });
  assert.equal(r.errors.length, 1);
});

test('queryEvents & getEvent', () => {
  const seed = P.seedEvents({ seedOnly: true });
  const q = P.queryEvents(seed, { kind: 'earthquake', minMag: 5.5, limit: 5 });
  assert.ok(q.length > 0 && q.every((e) => e.magnitude >= 5.5));
  const target = seed.find((e) => e.lat !== null && e.lng !== null);
  const near = P.queryEvents(seed, { lat: target.lat, lng: target.lng, radiusKm: 10 });
  assert.ok(near.some((e) => e.eventId === target.eventId));
  assert.equal(P.getEvent(target.eventId, seed).eventId, target.eventId);
  assert.equal(P.getEvent('nope', seed), null);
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

test('HTTP: OpenAPI 3.1.0, ETag 304, /v1/events/near, ?live=1 cache, /health never fetches live', async () => {
  const seed = P.seedEvents({ seedOnly: true });
  const firstWithCoords = seed.find((e) => e.lat !== null && e.lng !== null);
  let liveCalls = 0;
  let clock = 1000;
  const fetchLiveImpl = async () => {
    liveCalls++;
    return {
      events: [{ ...firstWithCoords, eventId: 'live:test1', title: 'Live Test Event' }],
      errors: [],
    };
  };
  const app = createApp({ events: seed, limiter: new RateLimiter({ limit: 1000 }), fetchLiveImpl, now: () => clock });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.address().port}`;
  try {
    // /health, /openapi.json, /v1/sources MUST NEVER trigger fetchLiveImpl
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const spec = await (await fetch(`${base}/openapi.json`)).json();
    assert.equal(spec.openapi, '3.1.0');
    assert.ok(spec.paths['/v1/events/near']);
    assert.equal((await fetch(`${base}/v1/sources`)).status, 200);
    assert.equal(liveCalls, 0, '/health, /openapi.json, /v1/sources must never fetch live');

    const r1 = await fetch(`${base}/v1/events?kind=earthquake&limit=3`);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('access-control-allow-origin'), '*');
    const etag = r1.headers.get('etag');
    assert.ok(etag);
    assert.equal((await r1.json()).count, 3);
    const r2 = await fetch(`${base}/v1/events?kind=earthquake&limit=3`, { headers: { 'if-none-match': etag } });
    assert.equal(r2.status, 304);

    // /v1/events/near offline
    const nearRes = await (await fetch(`${base}/v1/events/near?lat=${firstWithCoords.lat}&lng=${firstWithCoords.lng}&radiusKm=50`)).json();
    assert.ok(nearRes.count >= 1);
    assert.equal((await fetch(`${base}/v1/events/near`)).status, 400);

    // ?live=1 hits cache within 60s across /v1/events, /v1/events/near, /v1/summary, /v1/events/:id
    const liveList = await (await fetch(`${base}/v1/events?live=1`)).json();
    assert.equal(liveList.isLive, true);
    assert.equal(liveList.events[0].eventId, 'live:test1');
    assert.equal(liveCalls, 1);

    const liveEv = await (await fetch(`${base}/v1/events/${encodeURIComponent('live:test1')}?live=1`)).json();
    assert.equal(liveEv.eventId, 'live:test1');
    assert.equal(liveCalls, 1, 'cached within 60s');

    const liveSum = await (await fetch(`${base}/v1/summary?live=1`)).json();
    assert.equal(liveSum.isLive, true);
    assert.equal(liveCalls, 1, 'cached within 60s');

    const liveNear = await (await fetch(`${base}/v1/events/near?lat=${firstWithCoords.lat}&lng=${firstWithCoords.lng}&live=1`)).json();
    assert.equal(liveNear.isLive, true);
    assert.equal(liveCalls, 1, 'cached within 60s');

    clock += 61_000;
    await fetch(`${base}/v1/events?live=1`);
    assert.equal(liveCalls, 2, 'refreshes after 60s TTL');

    assert.equal((await fetch(`${base}/v1/events/${encodeURIComponent(firstWithCoords.eventId)}`)).status, 200);
    assert.equal((await fetch(`${base}/v1/events/zzz`)).status, 404);
    assert.equal((await fetch(`${base}/v1/summary`)).status, 200);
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

test('SQLite build and src/index.mjs readSqliteEvents integration', () => {
  const seed = P.seedEvents({ seedOnly: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oep-sqlite-'));
  const dbPath = path.join(tmpDir, 'pulse.sqlite');
  try {
    const db = buildDb(dbPath, seed);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM events').get().c, seed.length);
    db.close();
    const loaded = P.seedEvents({ dbPath });
    assert.equal(loaded.length, seed.length);
    assert.equal(loaded[0].eventId, seed[0].eventId);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI: import guard, events|feed, --min-mag|--min-magnitude, near comma/space, boolean flags any position', async () => {
  // Importing cliMain above did NOT execute CLI; call directly in-process:
  let out = '';
  const rc = await cliMain(['--json', 'feed', '--kind', 'volcano', '--limit', '2'], (s) => { out += s; });
  assert.equal(rc, 0);
  const feedList = JSON.parse(out);
  assert.equal(feedList.length, 2);
  assert.ok(feedList.every((e) => e.kind === 'volcano'));

  assert.equal(parseArgs(['--live', '--json', 'events', '--min-magnitude', '5']).flags.live, true);
  assert.equal(parseArgs(['events', '--json', '--min-mag', '5']).flags.json, true);

  const seed = P.seedEvents({ seedOnly: true });
  const eq = seed.find((e) => e.kind === 'earthquake' && e.lat !== null);

  const r1 = spawnSync(process.execPath, [cli, 'events', '--kind', 'volcano', '--json', '--limit', '3'], { encoding: 'utf8' });
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(JSON.parse(r1.stdout).length, 3);

  const r2 = spawnSync(process.execPath, [cli, '--json', 'feed', '--min-magnitude', '5.5', '--limit', '3'], { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(JSON.parse(r2.stdout).every((e) => e.magnitude >= 5.5));

  const rNearComma = spawnSync(process.execPath, [cli, 'near', `${eq.lat},${eq.lng}`, '--radius', '100', '--json'], { encoding: 'utf8' });
  assert.equal(rNearComma.status, 0, rNearComma.stderr);
  assert.ok(JSON.parse(rNearComma.stdout).some((e) => e.eventId === eq.eventId));

  const rNearSpace = spawnSync(process.execPath, [cli, 'near', String(eq.lat), String(eq.lng), '--radius', '100', '--json'], { encoding: 'utf8' });
  assert.equal(rNearSpace.status, 0, rNearSpace.stderr);
  assert.ok(JSON.parse(rNearSpace.stdout).some((e) => e.eventId === eq.eventId));

  const s = spawnSync(process.execPath, [cli, 'summary'], { encoding: 'utf8' });
  assert.ok(JSON.parse(s.stdout).totalEnergyJoules > 0);
  assert.equal(spawnSync(process.execPath, [cli, 'bogus'], { encoding: 'utf8' }).status, 2);
});

test('MCP: schemas have live, get_event not_found sets isError:true, live metadata included, direct entrypoint works', async () => {
  const getTool = TOOLS.find((t) => t.name === 'get_event');
  const sumTool = TOOLS.find((t) => t.name === 'seismic_summary');
  assert.equal(getTool.inputSchema.properties.live.type, 'boolean');
  assert.equal(sumTool.inputSchema.properties.live.type, 'boolean');

  const notFound = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_event', arguments: { id: 'does:not:exist' } } });
  assert.equal(notFound.result.isError, true);
  assert.equal(JSON.parse(notFound.result.content[0].text).error, 'not_found');

  const liveFallback = await handleMessage(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'seismic_summary', arguments: { live: true } } },
    { fetchLiveImpl: async () => ({ events: [], errors: [{ source: 'usgs', error: 'timeout' }] }) },
  );
  const fbBody = JSON.parse(liveFallback.result.content[0].text);
  assert.equal(fbBody.isLive, false);
  assert.equal(fbBody.fallback, true);
  assert.equal(fbBody.errors.length, 1);

  // Direct execution of src/mcp.mjs via isMain guard
  const child = spawn(process.execPath, [mcpFile], { stdio: ['pipe', 'pipe', 'pipe'] });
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

test('bundled volcano catalogue: documented, unique ids, elevations in metres', () => {
  const v = P.loadWorldVolcanoes();
  const doc = P.SOURCES.bundledDatasets.find((d) => d.id === 'volcanoes-world');
  assert.equal(doc.spdx, 'CC0-1.0');
  assert.equal(v.length, 1600);
  assert.equal(new Set(v.map((x) => x.id)).size, v.length);
  // Ojos del Salado is the highest volcano on Earth; anything above it is a value in feet.
  for (const x of v) assert.ok(x.elevationM === null || x.elevationM <= 6893, `${x.name}: ${x.elevationM}`);
  const byId = Object.fromEntries(v.map((x) => [x.gvpId, x.elevationM]));
  assert.equal(byId['390021'], 4025); // 13,205 ft
  assert.equal(byId['312100'], 1336); // 4,383 ft
  assert.equal(byId['321030'], 4389); // Mount Rainier, already in metres
});
