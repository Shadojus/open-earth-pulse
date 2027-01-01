#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { seedEvents, queryEvents, getEvent, seismicSummary, fetchLive, SOURCES, energyJoules } from './index.mjs';

const HELP = `open-earth-pulse - unified multi-hazard feed

Usage:
  open-earth-pulse events|feed [--kind K] [--min-mag|--min-magnitude M] [--near LAT,LNG] [--radius KM] [--limit N] [--live] [--json]
  open-earth-pulse near <lat>,<lng> | <lat> <lng> [--radius KM] [--kind K] [--min-mag M] [--limit N] [--live] [--json]
  open-earth-pulse event <eventId> [--live] [--json]
  open-earth-pulse summary [--kind K] [--min-mag|--min-magnitude M] [--live] [--json]
  open-earth-pulse energy <magnitude>
  open-earth-pulse sources
  open-earth-pulse serve [--port 8787] [--host 127.0.0.1] [--live]
  open-earth-pulse --mcp          Run MCP server on stdio
`;

const BOOL_FLAGS = new Set(['json', 'live', 'mcp', 'help', 'seed']);

export function parseArgs(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--') && a.length > 2) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      if (BOOL_FLAGS.has(k)) {
        flags[k] = inline === undefined ? true : !['false', '0', 'no'].includes(inline.toLowerCase());
      } else if (k === 'near') {
        const first = inline ?? argv[++i];
        if (first && !first.includes(',') && argv[i + 1] && !argv[i + 1].startsWith('--') && Number.isFinite(Number(argv[i + 1]))) {
          flags[k] = `${first},${argv[++i]}`;
        } else {
          flags[k] = first;
        }
      } else {
        flags[k] = inline ?? argv[++i];
      }
    } else {
      pos.push(a);
    }
  }
  return { flags, pos };
}

function parseCoords(tokens) {
  if (!tokens.length || (typeof tokens[0] !== 'string' && typeof tokens[0] !== 'number')) return [NaN, NaN];
  const first = String(tokens[0]).trim();
  if (!first) return [NaN, NaN];
  if (first.includes(',')) {
    const parts = first.split(',');
    if (parts.length !== 2) return [NaN, NaN];
    const a = parts[0].trim();
    const b = parts[1].trim() || (tokens[1] != null ? String(tokens[1]).trim() : '');
    if (!a || !b) return [NaN, NaN];
    return [Number(a), Number(b)];
  }
  if (tokens.length < 2) return [NaN, NaN];
  const second = String(tokens[1] ?? '').trim();
  if (!second) return [NaN, NaN];
  return [Number(first), Number(second)];
}

export async function main(argv = process.argv.slice(2), out = (s) => process.stdout.write(s + '\n')) {
  const { flags, pos } = parseArgs(argv);
  if (flags.mcp) { (await import('./mcp.mjs')).runMcp(); return null; }
  const cmd = pos[0];
  if (!cmd || flags.help || cmd === 'help') { out(HELP); return 0; }
  const minMag = flags['min-mag'] ?? flags['min-magnitude'];
  const pool = async () => (flags.live ? (await fetchLive()).events : seedEvents({ seedOnly: !!flags.seed }));
  const print = (v, line) => out(flags.json ? JSON.stringify(v, null, 2) : line(v));
  const fmtList = (l) => l.map((e) => `${e.occurredAt ?? '?'}  ${e.kind.padEnd(13)} ${e.severity.padEnd(8)} ${e.title}`).join('\n') || 'No events.';

  switch (cmd) {
    case 'events':
    case 'feed': {
      const q = { kind: flags.kind, minMag, limit: flags.limit ?? 20, radiusKm: flags.radius ?? flags['radius-km'] };
      if ('near' in flags) {
        const [lat, lng] = parseCoords([flags.near]);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          process.stderr.write('usage: --near <lat>,<lng> or --near <lat> <lng>\n');
          return 2;
        }
        q.lat = lat;
        q.lng = lng;
      }
      if (q.lat != null && q.radiusKm == null) q.radiusKm = 500;
      let list;
      try {
        queryEvents([], q);
        list = queryEvents(await pool(), q);
      } catch (e) {
        if (e instanceof RangeError) { process.stderr.write(`error: ${e.message}\n`); return 2; }
        throw e;
      }
      print(list, fmtList);
      return 0;
    }
    case 'near': {
      const [lat, lng] = parseCoords(pos.slice(1));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        process.stderr.write('usage: near <lat>,<lng> | <lat> <lng> [--radius KM]\n');
        return 2;
      }
      const q = {
        lat, lng,
        radiusKm: flags.radius ?? flags['radius-km'] ?? 500,
        kind: flags.kind,
        minMag,
        limit: flags.limit ?? 20,
      };
      let list;
      try {
        queryEvents([], q);
        list = queryEvents(await pool(), q);
      } catch (e) {
        if (e instanceof RangeError) { process.stderr.write(`error: ${e.message}\n`); return 2; }
        throw e;
      }
      print(list, fmtList);
      return 0;
    }
    case 'event': {
      const e = getEvent(pos[1], await pool());
      if (!e) { process.stderr.write('not found\n'); return 1; }
      out(JSON.stringify(e, null, 2));
      return 0;
    }
    case 'summary': {
      const s = seismicSummary(queryEvents(await pool(), { kind: flags.kind, minMag, limit: 500 }));
      out(JSON.stringify(s, null, 2));
      return 0;
    }
    case 'energy': {
      const m = Number(pos[1]);
      if (!Number.isFinite(m)) { process.stderr.write('usage: energy <magnitude>\n'); return 1; }
      out(JSON.stringify({ magnitude: m, joules: energyJoules(m) }));
      return 0;
    }
    case 'sources':
      out(JSON.stringify(SOURCES.sources.map(({ id, name, host, license }) => ({ id, name, host, license })), null, 2));
      return 0;
    case 'serve': {
      const { serve } = await import('./server.mjs');
      const port = Number(flags.port ?? 8787);
      const host = flags.host ?? '127.0.0.1';
      await serve({ port, host, defaultLive: !!flags.live });
      out(`open-earth-pulse listening on http://${host}:${port}`);
      return null;
    }
    default:
      process.stderr.write(`Unknown command: ${cmd}\n${HELP}`);
      return 2;
  }
}

const isMain = (() => {
  try {
    return !!process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href;
  } catch { return false; }
})();

if (isMain) {
  main().then((code) => {
    if (code !== null) process.exitCode = code;
  }, (err) => {
    process.stderr.write(`open-earth-pulse: ${err?.message || err}\n`);
    process.exitCode = 3;
  });
}
