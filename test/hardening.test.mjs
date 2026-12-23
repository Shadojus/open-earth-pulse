import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import * as P from '../src/index.mjs';
import { createApp, RateLimiter, serve } from '../src/server.mjs';
import { TOOLS, handleMessage } from '../src/mcp.mjs';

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
