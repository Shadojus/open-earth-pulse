#!/usr/bin/env node
import { seedEvents, queryEvents, getEvent, seismicSummary, fetchLive, SOURCES, energyJoules } from './index.mjs';

const HELP = `open-earth-pulse - unified multi-hazard feed

Usage:
  open-earth-pulse events [--kind K] [--min-mag M] [--near LAT,LNG] [--radius KM] [--limit N] [--live] [--json]
  open-earth-pulse event <eventId> [--json]
  open-earth-pulse summary [--kind K] [--min-mag M] [--live]
  open-earth-pulse energy <magnitude>
  open-earth-pulse sources
  open-earth-pulse serve [--port 8787] [--host 127.0.0.1]
  open-earth-pulse --mcp          Run MCP server on stdio
`;

function parse(argv) {
  const flags = {}; const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (['json', 'live', 'mcp', 'help'].includes(k)) flags[k] = true;
      else flags[k] = argv[++i];
    } else pos.push(a);
  }
  return { flags, pos };
}

export async function main(argv = process.argv.slice(2), out = (s) => process.stdout.write(s + '\n')) {
  const { flags, pos } = parse(argv);
  if (flags.mcp) { (await import('./mcp.mjs')).runMcp(); return 0; }
  const cmd = pos[0];
  if (!cmd || flags.help || cmd === 'help') { out(HELP); return 0; }
  const pool = async () => (flags.live ? (await fetchLive()).events : seedEvents());
  const print = (v, line) => out(flags.json ? JSON.stringify(v, null, 2) : line(v));
  switch (cmd) {
    case 'events': {
      const q = { kind: flags.kind, minMag: flags['min-mag'], limit: flags.limit ?? 20, radiusKm: flags.radius };
      if (flags.near) [q.lat, q.lng] = flags.near.split(',').map(Number);
      if (q.lat != null && q.radiusKm == null) q.radiusKm = 500;
      const list = queryEvents(await pool(), q);
      print(list, (l) => l.map((e) => `${e.occurredAt ?? '?'}  ${e.kind.padEnd(13)} ${e.severity.padEnd(8)} ${e.title}`).join('\n') || 'No events.');
      return 0;
    }
    case 'event': {
      const e = getEvent(pos[1], await pool());
      if (!e) { process.stderr.write('not found\n'); return 1; }
      out(JSON.stringify(e, null, 2)); return 0;
    }
    case 'summary': {
      const s = seismicSummary(queryEvents(await pool(), { kind: flags.kind, minMag: flags['min-mag'], limit: 500 }));
      out(JSON.stringify(s, null, 2)); return 0;
    }
    case 'energy': {
      const m = Number(pos[1]);
      if (!Number.isFinite(m)) { process.stderr.write('usage: energy <magnitude>\n'); return 1; }
      out(JSON.stringify({ magnitude: m, joules: energyJoules(m) })); return 0;
    }
    case 'sources': out(JSON.stringify(SOURCES.sources.map(({ id, name, host, license }) => ({ id, name, host, license })), null, 2)); return 0;
    case 'serve': {
      const { serve } = await import('./server.mjs');
      const port = Number(flags.port ?? 8787);
      await serve({ port, host: flags.host ?? '127.0.0.1', getEvents: flags.live ? async () => (await fetchLive()).events : undefined });
      out(`open-earth-pulse listening on http://${flags.host ?? '127.0.0.1'}:${port}`);
      return null;
    }
    default: process.stderr.write(`Unknown command: ${cmd}\n${HELP}`); return 2;
  }
}

const code = await main();
if (code !== null) process.exitCode = code;
