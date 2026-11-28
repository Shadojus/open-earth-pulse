#!/usr/bin/env node
// Builds a SQLite database from data/seed.json using node:sqlite (Node >= 22.5).
import { DatabaseSync } from 'node:sqlite';
import fs, { readFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export function buildDb(path, events) {
  if (path !== ':memory:') { mkdirSync(dirname(path), { recursive: true }); rmSync(path, { force: true }); }
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE events (
    event_id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, severity TEXT NOT NULL,
    magnitude REAL, depth_km REAL, lat REAL, lng REAL, occurred_at TEXT, updated_at TEXT,
    region TEXT, source TEXT, license TEXT, official_url TEXT, tsunami_flag INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_events_kind ON events(kind);
  CREATE INDEX idx_events_mag ON events(magnitude);`);
  const ins = db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  for (const e of events) {
    ins.run(e.eventId, e.kind, e.title, e.severity, e.magnitude ?? null, e.depthKm ?? null, e.lat ?? null, e.lng ?? null,
      e.occurredAt ?? null, e.updatedAt ?? null, e.region ?? '', e.source ?? '', e.license ?? '', e.officialUrl ?? '', e.tsunamiFlag ? 1 : 0);
  }
  db.exec('COMMIT');
  return db;
}

const isMain = (() => {
  try {
    return !!process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href;
  } catch { return false; }
})();

if (isMain) {
  const root = new URL('../', import.meta.url);
  const events = JSON.parse(readFileSync(new URL('data/seed.json', root), 'utf8'));
  const out = process.argv[2] ?? fileURLToPath(new URL('data/pulse.sqlite', root));
  const db = buildDb(out, events);
  console.log(`Wrote ${db.prepare('SELECT COUNT(*) c FROM events').get().c} events -> ${out}`);
  db.close();
}
