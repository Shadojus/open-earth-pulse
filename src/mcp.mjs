#!/usr/bin/env node
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { KINDS, seedEvents, queryEvents, getEvent, seismicSummary, energyJoules, fetchLive } from './index.mjs';

export const PROTOCOL = '2024-11-05';

export const TOOLS = Object.freeze([
  {
    name: 'list_events',
    description: 'List recent hazard events, optionally filtered by kind, minimum magnitude, or radius.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: KINDS },
        minMag: { type: 'number' },
        lat: { type: 'number' },
        lng: { type: 'number' },
        radiusKm: { type: 'number' },
        limit: { type: 'integer' },
        live: { type: 'boolean', description: 'Fetch live feeds instead of bundled seed' },
      },
    },
  },
  {
    name: 'get_event',
    description: 'Get one event by eventId.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        live: { type: 'boolean', description: 'Fetch live feeds instead of bundled seed' },
      },
      required: ['id'],
    },
  },
  {
    name: 'seismic_summary',
    description: 'Seismic summary with Gutenberg-Richter energy release (log10 E = 4.8 + 1.5 M, Joules).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string' },
        minMag: { type: 'number' },
        live: { type: 'boolean', description: 'Fetch live feeds instead of bundled seed' },
      },
    },
  },
  {
    name: 'magnitude_energy',
    description: 'Energy in Joules for a magnitude.',
    inputSchema: {
      type: 'object',
      properties: { magnitude: { type: 'number' } },
      required: ['magnitude'],
    },
  },
]);

// Agents often call several tools in a row: reuse one live fetch for 60 s and share concurrent ones.
const LIVE_CACHE_MS = 60_000;
const liveCache = new WeakMap(); // fetchLiveImpl -> { at, result }

function cachedLive(fetchLiveImpl) {
  const hit = liveCache.get(fetchLiveImpl);
  if (hit && Date.now() - hit.at < LIVE_CACHE_MS) return hit.result;
  const result = fetchLiveImpl();
  liveCache.set(fetchLiveImpl, { at: Date.now(), result });
  Promise.resolve(result).then(
    (r) => { if (!r.events.length) liveCache.delete(fetchLiveImpl); },
    () => liveCache.delete(fetchLiveImpl),
  );
  return result;
}

async function resolvePool(live, fetchLiveImpl = fetchLive) {
  if (!live) return { pool: seedEvents(), meta: null };
  const res = await cachedLive(fetchLiveImpl);
  const fallback = res.events.length === 0;
  return {
    pool: fallback ? seedEvents() : res.events,
    meta: { isLive: !fallback, fallback, errors: res.errors },
  };
}

async function callTool(name, a = {}, { fetchLiveImpl = fetchLive } = {}) {
  switch (name) {
    case 'list_events': {
      queryEvents([], a);
      const { pool, meta } = await resolvePool(Boolean(a.live), fetchLiveImpl);
      const list = queryEvents(pool, a);
      return { data: { count: list.length, events: list, ...(meta ?? { isLive: false }) }, isError: false };
    }
    case 'get_event': {
      const { pool, meta } = await resolvePool(Boolean(a.live), fetchLiveImpl);
      const ev = getEvent(a.id, pool);
      if (!ev) return { data: { error: 'not_found', id: a.id ?? '', ...(meta ?? {}) }, isError: true };
      return { data: meta ? { ...ev, ...meta } : ev, isError: false };
    }
    case 'seismic_summary': {
      queryEvents([], { ...a, limit: 500 });
      const { pool, meta } = await resolvePool(Boolean(a.live), fetchLiveImpl);
      const summary = seismicSummary(queryEvents(pool, { ...a, limit: 500 }));
      return { data: { ...summary, ...(meta ?? { isLive: false }) }, isError: false };
    }
    case 'magnitude_energy': {
      if (typeof a.magnitude !== 'number' || !Number.isFinite(a.magnitude)) throw new Error('magnitude must be a number');
      return { data: { magnitude: a.magnitude, joules: energyJoules(a.magnitude) }, isError: false };
    }
    default:
      throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  }
}

export async function handleMessage(msg, opts = {}) {
  const { id, method, params } = msg ?? {};
  const isNote = id === undefined;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  try {
    switch (method) {
      case 'initialize':
        return ok({ protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'open-earth-pulse', version: '1.0.0' } });
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null;
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: TOOLS });
      case 'tools/call': {
        try {
          const { data, isError } = await callTool(params?.name, params?.arguments, opts);
          return ok({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], ...(isError ? { isError: true } : {}) });
        } catch (e) {
          if (e.code === -32602) return err(-32602, e.message);
          return ok({ content: [{ type: 'text', text: e.message }], isError: true });
        }
      }
      default:
        return isNote ? null : err(-32601, `Method not found: ${method}`);
    }
  } catch (e) {
    return isNote ? null : err(-32603, e.message);
  }
}

export function runMcp(input = process.stdin, output = process.stdout, opts = {}) {
  const rl = createInterface({ input });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); return; }
    const r = await handleMessage(msg, opts);
    if (r) output.write(JSON.stringify(r) + '\n');
  });
  return rl;
}

const isMain = (() => {
  try {
    return !!process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href;
  } catch { return false; }
})();
if (isMain) runMcp();
