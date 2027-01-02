import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import * as P from '../src/index.mjs';
import { createApp, RateLimiter, serve } from '../src/server.mjs';
import { TOOLS, handleMessage } from '../src/mcp.mjs';
import { main as cliMain } from '../src/cli.mjs';

const listen = async (app) => {
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${app.address().port}`;
};

test('live events: control characters removed, only https links kept', async () => {
  const doc = { features: [{ id: 'x', geometry: { coordinates: [1, 2, 3] }, properties: { mag: 5, title: 'M 5 \u001b[31mred\u202e', place: 'p', time: 0, url: 'javascript:alert(1)' } }] };
  const { events } = await P.fetchLive(['usgs'], { fetchImpl: async () => new Response(JSON.stringify(doc)) });
  assert.equal(events[0].title, 'M 5  [31mred');
  assert.equal(events[0].officialUrl, '');
  assert.equal(P.safeOfficialUrl('https://user:pw@example.org/'), '');
  assert.equal(P.safeOfficialUrl('https://example.org/a'), 'https://example.org/a');
});

test('fetchAllowed stops reading oversized responses', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ a: 'x'.repeat(1000) }));
  await assert.rejects(P.fetchAllowed(P.LIVE_URLS.usgs, { fetchImpl, maxBytes: 100 }), /larger than/);
});

test('concurrent live requests share one upstream refresh', async () => {
  let calls = 0;
  const app = createApp({ fetchLiveImpl: async () => { calls++; await new Promise((r) => setTimeout(r, 50)); return { events: [], errors: [] }; } });
  const base = await listen(app);
  try {
    await Promise.all(Array.from({ length: 10 }, () => fetch(`${base}/v1/summary?live=1`).then((r) => r.json())));
    assert.equal(calls, 1);
  } finally { app.close(); }
});

test('a failed live refresh does not block later ones', async () => {
  let calls = 0;
  const app = createApp({ fetchLiveImpl: async () => { if (calls++ === 0) throw new Error('boom'); return { events: [], errors: [] }; } });
  const base = await listen(app);
  try {
    assert.equal((await fetch(`${base}/v1/summary?live=1`)).status, 500);
    assert.equal((await fetch(`${base}/v1/summary?live=1`)).status, 200);
  } finally { app.close(); }
});

test('malformed ids are a client error and a forged Host header is not echoed', async () => {
  const app = createApp();
  const base = await listen(app);
  try {
    assert.equal((await fetch(`${base}/v1/events/%E0%A4%A`)).status, 400);
    const get = (host) => new Promise((resolve, reject) => {
      http.get(`${base}/openapi.json`, { headers: { host } }, (res) => {
        let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ url: JSON.parse(b).servers[0].url, cc: res.headers['cache-control'] }));
      }).on('error', reject);
    });
    assert.deepEqual(await get('evil.example/path?x='), { url: 'http://localhost:8787', cc: 'no-store' });
    assert.equal((await get('api.example.org:8080')).url, 'http://api.example.org:8080');
  } finally { app.close(); }
});

test('rate limiter memory is bounded', () => {
  const rl = new RateLimiter({ maxKeys: 100, now: () => 0 });
  for (let i = 0; i < 1000; i++) rl.check(`10.0.${i >> 8}.${i & 255}`);
  assert.equal(rl.hits.size, 100);
});

test('serve rejects when the port is taken', async () => {
  const app = await serve({ port: 0 });
  try { await assert.rejects(serve({ port: app.address().port }), /EADDRINUSE/); } finally { app.close(); }
});

test('MCP tools expose no path, URL or command parameters', () => {
  const allowed = new Set(['kind', 'minMag', 'lat', 'lng', 'radiusKm', 'limit', 'live', 'id', 'magnitude']);
  for (const t of TOOLS) for (const k of Object.keys(t.inputSchema.properties)) assert.ok(allowed.has(k), `${t.name}.${k}`);
});

test('docs do not advertise unpublished package names; explorer has a CSP', () => {
  const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  for (const f of ['README.md', 'docs/explorer.js']) {
    assert.doesNotMatch(read(f), /npx|pip install shadojus/, f);
  }
  assert.match(read('docs/index.html'), /Content-Security-Policy" content="default-src 'none'/);
});

test('CAP parser stays linear on unclosed tags', () => {
  const t0 = performance.now();
  P.normalizeDwdCap('<info>'.repeat(200_000));
  P.normalizeDwdCap(`<info>${'<polygon>'.repeat(200_000)}</info>`);
  assert.ok(performance.now() - t0 < 1500);
});

test('one malformed record does not drop the rest of a source', async () => {
  let deep = [1, 2];
  for (let i = 0; i < 3000; i++) deep = [deep];
  const good = { id: 'ok', geometry: { type: 'Point', coordinates: [1, 2] }, properties: { eventtype: 'FL', eventid: 1, name: 'x' } };
  const { events, errors } = await P.fetchLive(['gdacs'], {
    fetchImpl: async () => new Response(JSON.stringify({ features: [null, { geometry: { coordinates: deep }, properties: { eventtype: 'FL' } }, good] })),
  });
  assert.equal(errors.length, 0);
  assert.deepEqual(events.map((e) => e.eventId), ['gdacs:FL1']);
  assert.deepEqual(P.geojsonCentroid({ coordinates: deep }), [null, null]);
});

test('empty coordinates are rejected instead of being read as 0,0', async () => {
  const app = createApp();
  const base = await listen(app);
  try { assert.equal((await fetch(`${base}/v1/events/near?lat=&lng=`)).status, 400); } finally { app.close(); }
});

test('MCP reuses one live fetch for consecutive and concurrent calls', async () => {
  let calls = 0;
  const event = { ...P.seedEvents({ seedOnly: true })[0] };
  const fetchLiveImpl = async () => { calls++; return { events: [event], errors: [] }; };
  const call = () => handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'seismic_summary', arguments: { live: true } } }, { fetchLiveImpl });
  await Promise.all([call(), call()]);
  await call();
  assert.equal(calls, 1);
});

test('empty coordinates on /v1/events and queryEvents are not read as 0,0', async () => {
  const sample = [
    { eventId: 'eq:null-island', kind: 'earthquake', title: 'Null Island', severity: 'minor', lat: 0, lng: 0, occurredAt: '2026-01-01T00:00:00Z' },
    { eventId: 'eq:tokyo', kind: 'earthquake', title: 'Tokyo', severity: 'minor', lat: 35.68, lng: 139.69, occurredAt: '2026-01-02T00:00:00Z' },
  ];
  assert.throws(() => P.queryEvents(sample, { lat: '', lng: '', radiusKm: 100 }), RangeError);
  const app = createApp({ events: sample });
  const base = await listen(app);
  try {
    assert.equal((await fetch(`${base}/v1/events?lat=&lng=&radiusKm=100`)).status, 400);
    assert.equal((await fetch(`${base}/v1/events?lat=35.68&lng=139.69&radiusKm=`)).status, 400);
  } finally { app.close(); }
});

test('normalizers reject null and non-finite coordinates instead of emitting 0,0 or NaN', () => {
  assert.deepEqual(P.normalizeUsgs({
    features: [
      { id: 'bad1', geometry: { coordinates: [null, null, 10] }, properties: { mag: 5, place: 'x', time: 1700000000000 } },
      { id: 'bad2', geometry: { coordinates: [] }, properties: { mag: 5, place: 'y', time: 1700000000000 } },
    ],
  }), []);
  assert.deepEqual(P.normalizeEmsc({
    features: [{ id: 'e1', geometry: { coordinates: [null, null] }, properties: { unid: 'u1', mag: 4 } }],
  }), []);
  assert.deepEqual(P.normalizeEonet({
    events: [
      { id: 'E1', title: 'Null', categories: [{ id: 'volcanoes' }], geometry: [{ type: 'Point', coordinates: [null, null], date: '2026-01-01T00:00:00Z' }] },
      { id: 'E2', title: 'Empty', categories: [{ id: 'volcanoes' }], geometry: [{ type: 'Point', coordinates: [], date: '2026-01-01T00:00:00Z' }] },
    ],
  }), []);
  assert.deepEqual(P.normalizeDwdCap('<alert><info><circle>invalid</circle></info></alert>'), []);
});

test('invalid coordinates raise consistent errors across queryEvents, REST, MCP and CLI', async () => {
  const sample = [
    { eventId: 'eq:null-island', kind: 'earthquake', title: 'Null Island', severity: 'minor', lat: 0, lng: 0, occurredAt: '2026-01-01T00:00:00Z' },
    { eventId: 'eq:tokyo', kind: 'earthquake', title: 'Tokyo', severity: 'minor', lat: 35.68, lng: 139.69, occurredAt: '2026-01-02T00:00:00Z' },
  ];

  // JS library: queryEvents must reject malformed, empty, incomplete, boolean, and out-of-range coordinates/radius
  for (const bad of [
    { lat: 'abc', lng: 10, radiusKm: 100 },
    { lat: 35.68, lng: 'xyz', radiusKm: 100 },
    { lat: 35.68, lng: 139.69, radiusKm: 'abc' },
    { lat: Number.NaN, lng: 139.69, radiusKm: 100 },
    { lat: '', lng: '', radiusKm: 100 },
    { lat: 95, lng: 10, radiusKm: 100 },
    { lat: 35.68, lng: 185, radiusKm: 100 },
    { lat: 35.68, lng: 139.69, radiusKm: -5 },
    { lat: 35.68 },
    { lng: 139.69 },
    { lat: true, lng: 10, radiusKm: 100 },
  ]) {
    assert.throws(() => P.queryEvents(sample, bad), RangeError, `queryEvents should throw for ${JSON.stringify(bad)}`);
  }

  // REST: /v1/events, /v1/events/near and /v1/summary return 400 invalid_coordinates without triggering live fetches
  let liveCalls = 0;
  const app = createApp({ events: sample, fetchLiveImpl: async () => { liveCalls++; return { events: [], errors: [] }; } });
  const base = await listen(app);
  try {
    for (const path of [
      '/v1/events?lat=abc&lng=10&radiusKm=100&live=1',
      '/v1/events?lat=35.68',
      '/v1/events?lat=95&lng=10&radiusKm=100',
      '/v1/events/near?lat=35.68&lng=139.69&radiusKm=abc&live=1',
      '/v1/events/near?lat=35.68&lng=139.69&radiusKm=-5',
      '/v1/summary?lat=abc&lng=10&radiusKm=100&live=1',
    ]) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 400, path);
    }
    assert.equal(liveCalls, 0, 'invalid coordinates must not trigger upstream live fetches');
  } finally { app.close(); }

  // MCP: list_events returns isError: true on invalid coordinates without triggering live fetches
  let mcpLiveCalls = 0;
  const mcpOpts = { fetchLiveImpl: async () => { mcpLiveCalls++; return { events: [], errors: [] }; } };
  for (const args of [
    { lat: 'abc', lng: 10, radiusKm: 100, live: true },
    { lat: '', lng: '', radiusKm: 100 },
    { lat: 95, lng: 10, radiusKm: 100 },
    { lat: 35.68, lng: 139.69, radiusKm: 'abc' },
    { lat: 35.68 },
  ]) {
    const r = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_events', arguments: args } }, mcpOpts);
    assert.equal(r.result.isError, true, `MCP list_events should set isError for ${JSON.stringify(args)}`);
  }
  assert.equal(mcpLiveCalls, 0, 'MCP invalid coordinates must not trigger upstream live fetches');

  // CLI: out-of-range, empty-side comma, extra comma, missing --near value, and invalid radius exit with code 2
  const origErr = process.stderr.write;
  process.stderr.write = () => true;
  try {
    for (const argv of [
      ['near', 'abc,10'],
      ['near', ',10'],
      ['near', '10,20,30'],
      ['near', '95,10'],
      ['near', '35.68,139.69', '--radius', 'abc'],
      ['near', '35.68,139.69', '--radius', '-5'],
      ['events', '--near'],
      ['events', '--near', '95,10'],
      ['events', '--radius', 'abc'],
    ]) {
      const rc = await cliMain(argv, () => {});
      assert.equal(rc, 2, `CLI should exit 2 for ${argv.join(' ')}`);
    }
  } finally {
    process.stderr.write = origErr;
  }
});
