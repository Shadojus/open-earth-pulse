import { createInterface } from 'node:readline';
import { KINDS, seedEvents, queryEvents, getEvent, seismicSummary, energyJoules, fetchLive } from './index.mjs';

const PROTOCOL = '2024-11-05';

const TOOLS = [
  {
    name: 'list_events', description: 'List recent hazard events, optionally filtered by kind, minimum magnitude, or radius.',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: KINDS }, minMag: { type: 'number' }, lat: { type: 'number' }, lng: { type: 'number' }, radiusKm: { type: 'number' }, limit: { type: 'integer' }, live: { type: 'boolean', description: 'Fetch live feeds instead of bundled seed' } } },
  },
  { name: 'get_event', description: 'Get one event by eventId.', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'seismic_summary', description: 'Seismic summary with Gutenberg-Richter energy release (log10 E = 4.8 + 1.5 M, Joules).', inputSchema: { type: 'object', properties: { kind: { type: 'string' }, minMag: { type: 'number' } } } },
  { name: 'magnitude_energy', description: 'Energy in Joules for a magnitude.', inputSchema: { type: 'object', properties: { magnitude: { type: 'number' } }, required: ['magnitude'] } },
];

async function callTool(name, a = {}) {
  const pool = a.live ? (await fetchLive()).events : seedEvents();
  switch (name) {
    case 'list_events': { const list = queryEvents(pool.length ? pool : seedEvents(), a); return { count: list.length, events: list }; }
    case 'get_event': return getEvent(a.id, pool) ?? { error: 'not_found' };
    case 'seismic_summary': return seismicSummary(queryEvents(pool, { ...a, limit: 500 }));
    case 'magnitude_energy': {
      if (typeof a.magnitude !== 'number') throw new Error('magnitude must be a number');
      return { magnitude: a.magnitude, joules: energyJoules(a.magnitude) };
    }
    default: throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
  }
}

export async function handleMessage(msg) {
  const { id, method, params } = msg;
  const isNote = id === undefined;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  try {
    switch (method) {
      case 'initialize':
        return ok({ protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: 'open-earth-pulse', version: '1.0.0' } });
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: TOOLS });
      case 'tools/call': {
        try {
          const out = await callTool(params?.name, params?.arguments);
          return ok({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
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

export function runMcp(input = process.stdin, output = process.stdout) {
  const rl = createInterface({ input });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); return; }
    const r = await handleMessage(msg);
    if (r) output.write(JSON.stringify(r) + '\n');
  });
  return rl;
}

if (import.meta.url === new URL(process.argv[1] ?? '', 'file:///').href) runMcp();
