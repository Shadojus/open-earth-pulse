import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const dataUrl = (f) => new URL(`../data/${f}`, import.meta.url);
const load = (f) => JSON.parse(readFileSync(dataUrl(f), 'utf8'));

export const DEFAULT_DB = process.env.OPEN_EARTH_PULSE_DB || fileURLToPath(dataUrl('pulse.sqlite'));
export const SOURCES = load('SOURCES.json');
export const ALLOWED_HOSTS = Object.freeze([...SOURCES.allowlistedHosts]);
export const KINDS = Object.freeze([
  'earthquake', 'volcano', 'wildfire', 'severe-storm', 'flood', 'tsunami', 'weather-alert', 'sea-ice',
]);
export const SEVERITIES = Object.freeze(['minor', 'moderate', 'severe', 'extreme']);

let _seedJson;
let _worldVolcanoes;

export function loadWorldVolcanoes() {
  if (_worldVolcanoes) return _worldVolcanoes;
  const gzUrl = dataUrl('volcanoes-world.json.gz');
  if (!existsSync(gzUrl)) return [];
  const doc = JSON.parse(gunzipSync(readFileSync(gzUrl)).toString('utf8'));
  _worldVolcanoes = (doc.volcanoes ?? []).map(([id, name, country, continent, lat, lon, elevationM, type, gvpId, url]) => ({
    id,
    name,
    country: country || '',
    continent: continent || '',
    lat,
    lng: lon,
    elevationM: elevationM ?? null,
    type: type || 'Volcano',
    gvpId: gvpId || null,
    officialUrl: url || 'https://volcano.si.edu/',
  }));
  return _worldVolcanoes;
}
export function readSqliteEvents(dbPath = DEFAULT_DB) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT event_id, kind, title, severity, magnitude, depth_km, lat, lng,
      occurred_at, updated_at, region, source, license, official_url, tsunami_flag FROM events`).all();
    return rows.map((r) => ({
      eventId: r.event_id,
      kind: r.kind,
      title: r.title,
      severity: r.severity,
      magnitude: r.magnitude ?? null,
      depthKm: r.depth_km ?? null,
      lat: r.lat ?? null,
      lng: r.lng ?? null,
      occurredAt: r.occurred_at ?? null,
      updatedAt: r.updated_at ?? null,
      region: r.region ?? '',
      source: r.source ?? '',
      license: r.license ?? '',
      officialUrl: r.official_url ?? '',
      tsunamiFlag: Boolean(r.tsunami_flag),
    }));
  } finally {
    db.close();
  }
}

export function seedEvents({ dbPath = DEFAULT_DB, seedOnly = false } = {}) {
  if (!seedOnly && dbPath && existsSync(dbPath)) {
    return readSqliteEvents(dbPath);
  }
  return (_seedJson ??= load('seed.json'));
}

/** HTTPS-only, allowlisted host, no credentials, no raw IPs. */
export function isAllowedUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
  return ALLOWED_HOSTS.includes(u.hostname);
}

/** Gutenberg-Richter: log10 E = 4.8 + 1.5 M (Joules). */
export function energyJoules(magnitude) {
  if (typeof magnitude !== 'number' || !Number.isFinite(magnitude)) return 0;
  return 10 ** (4.8 + 1.5 * magnitude);
}

export function severityFromMagnitude(m) {
  if (m >= 7) return 'extreme';
  if (m >= 6) return 'severe';
  if (m >= 4.5) return 'moderate';
  return 'minor';
}

const iso = (t) => {
  if (t == null || t === '') return null;
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().replace(/\.\d{3}Z$/, 'Z');
};
const r3 = (n) => Math.round(n * 1000) / 1000;

/** Compute [lat, lng] centroid for Point, Polygon, MultiPolygon, or [null, null] if absent. */
export function geojsonCentroid(geometry) {
  if (!geometry || !geometry.coordinates) return [null, null];
  const pts = [];
  const collect = (arr, depth) => {
    if (!Array.isArray(arr) || depth > 8) return;   // MultiPolygon needs 4 levels
    if (typeof arr[0] === 'number' && typeof arr[1] === 'number') { pts.push(arr); return; }
    for (const x of arr) collect(x, depth + 1);
  };
  collect(geometry.coordinates, 0);
  if (!pts.length) return [null, null];
  const lng = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const lat = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  return Number.isFinite(lat) && Number.isFinite(lng) ? [r3(lat), r3(lng)] : [null, null];
}

/** Upstream text is untrusted: drop control and bidi characters (terminal escapes, spoofed text) and cap the length. */
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g;
const cleanText = (v, max = 500) => String(v ?? '').replace(UNSAFE_CHARS, ' ').trim().slice(0, max);

/** Only absolute https links without credentials may leave the library as officialUrl. */
export function safeOfficialUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : '';
  } catch { return ''; }
}

const finiteOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Enforce field types on an event built from live upstream data. */
export function sanitizeEvent(e) {
  return {
    ...e,
    eventId: cleanText(e.eventId, 300),
    title: cleanText(e.title),
    region: cleanText(e.region, 1000),
    magnitude: finiteOrNull(e.magnitude),
    depthKm: finiteOrNull(e.depthKm),
    lat: finiteOrNull(e.lat),
    lng: finiteOrNull(e.lng),
    officialUrl: safeOfficialUrl(e.officialUrl),
  };
}

// ---------- normalizers ----------
export function normalizeUsgs(fc) {
  const out = [];
  for (const f of fc?.features ?? []) {
    if (!Array.isArray(f?.geometry?.coordinates)) continue;
    const [lng, lat, depth] = f.geometry.coordinates;
    if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const p = f.properties ?? {};
    const mag = typeof p.mag === 'number' && Number.isFinite(p.mag) ? p.mag : null;
    out.push({
      eventId: `usgs:${f.id}`, kind: 'earthquake', title: p.title ?? `M ${mag} - ${p.place}`,
      severity: severityFromMagnitude(mag ?? 0), magnitude: mag, depthKm: finiteOrNull(depth),
      lat: r3(lat), lng: r3(lng), occurredAt: iso(p.time), updatedAt: iso(p.updated),
      region: p.place ?? '', source: 'usgs-earthquakes', license: 'Public Domain (USGS)',
      officialUrl: p.url ?? `https://earthquake.usgs.gov/earthquakes/eventpage/${f.id}`,
      tsunamiFlag: p.tsunami === 1,
    });
  }
  return out;
}

export function normalizeEmsc(fc) {
  const out = [];
  for (const f of fc?.features ?? []) {
    if (!Array.isArray(f?.geometry?.coordinates)) continue;
    const [lng, lat, z] = f.geometry.coordinates;
    if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const p = f.properties ?? {};
    const mag = typeof p.mag === 'number' && Number.isFinite(p.mag) ? p.mag : null;
    const depth = finiteOrNull(z);
    out.push({
      eventId: `emsc:${p.unid ?? f.id}`, kind: 'earthquake', title: `M ${mag} - ${p.flynn_region ?? ''}`.trim(),
      severity: severityFromMagnitude(mag ?? 0), magnitude: mag, depthKm: depth == null ? finiteOrNull(p.depth) : Math.abs(depth),
      lat: r3(lat), lng: r3(lng), occurredAt: iso(p.time), updatedAt: iso(p.lastupdate ?? p.time),
      region: p.flynn_region ?? '', source: 'emsc-seismic', license: 'CC BY 4.0 (EMSC-CSEM)',
      officialUrl: `https://www.seismicportal.eu/eventdetails.html?unid=${p.unid ?? f.id}`,
      tsunamiFlag: false,
    });
  }
  return out;
}

const EONET_KIND = {
  volcanoes: 'volcano', wildfires: 'wildfire', severeStorms: 'severe-storm', floods: 'flood', seaLakeIce: 'sea-ice',
};
export function normalizeEonet(doc) {
  const out = [];
  for (const e of doc?.events ?? []) {
    const kind = EONET_KIND[e.categories?.[0]?.id];
    const g = e.geometry?.[e.geometry.length - 1];
    if (!kind || !g) continue;
    let lat, lng;
    if (g.type === 'Point' && Array.isArray(g.coordinates)) {
      const [cLng, cLat] = g.coordinates;
      if (typeof cLat === 'number' && typeof cLng === 'number' && Number.isFinite(cLat) && Number.isFinite(cLng)) {
        [lat, lng] = [r3(cLat), r3(cLng)];
      } else {
        [lat, lng] = [null, null];
      }
    } else {
      [lat, lng] = geojsonCentroid(g);
    }
    if (lat == null || lng == null) continue;
    out.push({
      eventId: `eonet:${e.id}`, kind, title: e.title, severity: 'moderate', magnitude: null,
      depthKm: null, lat, lng, occurredAt: iso(g.date),
      updatedAt: iso(g.date), region: '', source: 'nasa-eonet', license: 'Public Domain (NASA Open Data)',
      officialUrl: e.link ?? `https://eonet.gsfc.nasa.gov/api/v3/events/${e.id}`, tsunamiFlag: false,
    });
  }
  return out;
}

const NWS_SEV = { Minor: 'minor', Moderate: 'moderate', Severe: 'severe', Extreme: 'extreme' };
export function normalizeNws(fc) {
  const out = [];
  for (const f of fc?.features ?? []) {
    const p = f.properties ?? {};
    const [lat, lng] = geojsonCentroid(f.geometry);
    const isTsunami = /tsunami/i.test(p.event ?? '');
    out.push({
      eventId: `nws:${p.id ?? f.id}`, kind: isTsunami ? 'tsunami' : 'weather-alert',
      title: p.headline ?? p.event ?? 'NWS alert',
      severity: NWS_SEV[p.severity] ?? 'minor', magnitude: null, depthKm: null, lat, lng,
      occurredAt: iso(p.sent ?? p.effective), updatedAt: iso(p.sent ?? p.effective), region: p.areaDesc ?? '',
      source: 'noaa-nws', license: 'Public Domain (NOAA/NWS)', officialUrl: f.id ?? 'https://api.weather.gov/alerts',
      tsunamiFlag: isTsunami,
    });
  }
  return out;
}

/** DWD WarnWetter GeoServer WFS GeoJSON normalizer (deduplicated by CAP IDENTIFIER). */
export function normalizeDwdWfs(fc) {
  const out = [];
  const seen = new Set();
  for (const f of fc?.features ?? []) {
    const p = f.properties ?? {};
    const rawId = p.IDENTIFIER ?? f.id;
    if (!rawId || seen.has(rawId)) continue;
    seen.add(rawId);
    const [lat, lng] = geojsonCentroid(f.geometry);
    out.push({
      eventId: `dwd:${rawId}`, kind: 'weather-alert',
      title: p.HEADLINE ?? p.EVENT ?? 'DWD alert',
      severity: NWS_SEV[p.SEVERITY] ?? 'minor', magnitude: null, depthKm: null, lat, lng,
      occurredAt: iso(p.SENT ?? p.EFFECTIVE), updatedAt: iso(p.SENT ?? p.EFFECTIVE),
      region: p.NAME ?? p.AREADESC ?? 'Germany',
      source: 'dwd-cap', license: 'CC BY 4.0 (DWD Open Data / GeoNutzV)',
      officialUrl: 'https://opendata.dwd.de/weather/alerts/cap/',
      tsunamiFlag: false,
    });
  }
  return out;
}

/** Minimal CAP 1.2 XML (DWD) parser: one <alert> -> events (centroid of first polygon or circle). */
export function normalizeDwdCap(xml) {
  // Linear scan: a lazy regex over untrusted XML goes quadratic when closing tags are missing.
  const blocks = (s, t) => {
    const out = [];
    const re = new RegExp(`<(/?)(?:\\w{1,32}:)?${t}>`, 'g');
    let start = -1;
    for (let m = re.exec(s); m; m = re.exec(s)) {
      if (!m[1]) { if (start < 0) start = re.lastIndex; } else if (start >= 0) { out.push(s.slice(start, m.index)); start = -1; }
    }
    return out;
  };
  const tag = (s, t) => blocks(s, t)[0]?.trim();
  const infos = blocks(String(xml ?? ''), 'info');
  const info = infos.find((i) => /<(?:\w{1,32}:)?language>de/i.test(i)) ?? infos[0];
  if (!info) return [];
  const poly = tag(info, 'polygon');
  const circ = tag(info, 'circle');
  let lat, lng;
  if (poly) {
    const pts = poly.split(/\s+/).map((p) => p.split(',').map(Number)).filter((p) => p.length === 2 && p.every(Number.isFinite));
    if (!pts.length) return [];
    lat = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    lng = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  } else if (circ) {
    const parts = circ.trim().split(/[ ,]+/);
    if (parts.length < 2) return [];
    [lat, lng] = [Number(parts[0]), Number(parts[1])];
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
  } else return [];
  const id = tag(xml, 'identifier') ?? 'unknown';
  return [{
    eventId: `dwd:${id}`, kind: 'weather-alert', title: tag(info, 'headline') ?? tag(info, 'event') ?? 'DWD alert',
    severity: NWS_SEV[tag(info, 'severity')] ?? 'minor', magnitude: null, depthKm: null, lat: r3(lat), lng: r3(lng),
    occurredAt: iso(tag(xml, 'sent')), updatedAt: iso(tag(xml, 'sent')), region: tag(info, 'areaDesc') ?? 'Germany',
    source: 'dwd-cap', license: 'CC BY 4.0 (DWD Open Data / GeoNutzV)',
    officialUrl: 'https://www.dwd.de/DE/wetter/warnungen_gemeinden/warnWetter_node.html',
    tsunamiFlag: false,
  }];
}

const GDACS_KIND = { EQ: 'earthquake', TC: 'severe-storm', FL: 'flood', VO: 'volcano', WF: 'wildfire', TS: 'tsunami' };
const GDACS_SEV = { Green: 'minor', Orange: 'severe', Red: 'extreme' };
export function normalizeGdacs(fc) {
  const out = [];
  for (const f of fc?.features ?? []) {
    const p = f.properties ?? {};
    const kind = GDACS_KIND[p.eventtype];
    const [lat, lng] = geojsonCentroid(f.geometry);
    if (!kind || lat == null || lng == null) continue;
    out.push({
      eventId: `gdacs:${p.eventtype}${p.eventid}`, kind, title: p.name ?? p.eventname ?? p.htmldescription ?? 'GDACS event',
      severity: GDACS_SEV[p.alertlevel] ?? 'minor', magnitude: p.eventtype === 'EQ' ? (p.severitydata?.severity ?? null) : null,
      depthKm: null, lat, lng, occurredAt: iso(p.fromdate), updatedAt: iso(p.todate ?? p.fromdate),
      region: p.country ?? '', source: 'gdacs', license: 'GDACS (attribution required)',
      officialUrl: p.url?.report ?? `https://www.gdacs.org/report.aspx?eventtype=${p.eventtype}&eventid=${p.eventid}`,
      tsunamiFlag: p.eventtype === 'TS',
    });
  }
  return out;
}

export const NORMALIZERS = {
  usgs: normalizeUsgs,
  emsc: normalizeEmsc,
  eonet: normalizeEonet,
  nws: normalizeNws,
  dwd: normalizeDwdWfs,
  gdacs: normalizeGdacs,
};

// ---------- live fetch ----------
export const LIVE_URLS = {
  usgs: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_week.geojson',
  emsc: 'https://www.seismicportal.eu/fdsnws/event/1/query?format=json&limit=200&minmag=2.5',
  eonet: 'https://eonet.gsfc.nasa.gov/api/v3/events?status=open&limit=300',
  nws: 'https://api.weather.gov/alerts/active?severity=Extreme,Severe',
  dwd: 'https://maps.dwd.de/geoserver/dwd/ows?service=WFS&version=2.0.0&request=GetFeature&typeName=dwd:Warnungen_Gemeinden&outputFormat=application/json&count=50',
  gdacs: 'https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH',
};

export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** Read a response body as JSON, aborting once maxBytes is exceeded. */
async function readJsonBounded(res, maxBytes) {
  if (!res.body?.getReader) return res.json();
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`Response larger than ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
}

export async function fetchAllowed(url, { fetchImpl = globalThis.fetch, timeoutMs = 15000, maxBytes = MAX_RESPONSE_BYTES } = {}) {
  if (!isAllowedUrl(url)) throw new Error(`Blocked URL (not HTTPS allowlisted host): ${url}`);
  const res = await fetchImpl(url, {
    headers: { accept: 'application/json', 'user-agent': 'open-earth-pulse/1.0 (+https://github.com/shadojus/open-earth-pulse)' },
    signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return readJsonBounded(res, maxBytes);
}

/** Normalize record by record, so one malformed record cannot drop a whole source. */
function normalizeEach(source, doc) {
  const key = source === 'eonet' ? 'events' : 'features';
  const list = Array.isArray(doc?.[key]) ? doc[key] : [];
  return list.flatMap((item) => {
    try { return NORMALIZERS[source]({ [key]: [item] }); } catch { return []; }
  });
}

/** Fetch selected live sources; failures are collected, never thrown. */
export async function fetchLive(sources = Object.keys(LIVE_URLS), opts = {}) {
  const events = [];
  const errors = [];
  await Promise.all(sources.map(async (s) => {
    try {
      if (!LIVE_URLS[s] || !NORMALIZERS[s]) throw new Error(`Unknown live source: ${s}`);
      for (const e of normalizeEach(s, await fetchAllowed(LIVE_URLS[s], opts))) events.push(sanitizeEvent(e));
    } catch (e) {
      errors.push({ source: s, error: e.message });
    }
  }));
  return { events: dedupe(events), errors };
}

export function dedupe(events) {
  const m = new Map();
  for (const e of events) m.set(e.eventId, e);
  return [...m.values()];
}

// ---------- query ----------
export function haversineKm(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lng2 - lng1) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function queryEvents(events = seedEvents(), q = {}) {
  let r = events;
  if (q.kind) r = r.filter((e) => e.kind === q.kind);
  if (q.severity) r = r.filter((e) => e.severity === q.severity);
  if (q.source) r = r.filter((e) => e.source === q.source);
  const minMag = q.minMag ?? q.minMagnitude;
  if (minMag != null && minMag !== '') r = r.filter((e) => typeof e.magnitude === 'number' && e.magnitude >= Number(minMag));
  const parseFinite = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      return Number.isFinite(n) ? n : NaN;
    }
    return NaN;
  };
  const hasLat = q.lat != null;
  const hasLng = q.lng != null;
  const hasRadKm = q.radiusKm != null;
  const hasRad = q.radius != null;
  if (hasLat || hasLng || hasRadKm || hasRad) {
    if (hasLat !== hasLng) throw new RangeError('invalid_coordinates');
    let rad = 500;
    if (hasRadKm) {
      rad = parseFinite(q.radiusKm);
      if (!Number.isFinite(rad) || rad < 0) throw new RangeError('invalid_coordinates');
    }
    if (hasRad) {
      const r2 = parseFinite(q.radius);
      if (!Number.isFinite(r2) || r2 < 0) throw new RangeError('invalid_coordinates');
      if (!hasRadKm) rad = r2;
    }
    if (hasLat) {
      const qLat = parseFinite(q.lat);
      const qLng = parseFinite(q.lng);
      if (!Number.isFinite(qLat) || !Number.isFinite(qLng) || Math.abs(qLat) > 90 || Math.abs(qLng) > 180) {
        throw new RangeError('invalid_coordinates');
      }
      r = r
        .filter((e) => typeof e.lat === 'number' && typeof e.lng === 'number' && Number.isFinite(e.lat) && Number.isFinite(e.lng))
        .map((e) => ({ ...e, distanceKm: Math.round(haversineKm(qLat, qLng, e.lat, e.lng) * 10) / 10 }))
        .filter((e) => e.distanceKm <= rad)
        .sort((a, b) => a.distanceKm - b.distanceKm);
    } else {
      r = [...r].sort((a, b) => (b.occurredAt ?? '').localeCompare(a.occurredAt ?? ''));
    }
  } else {
    r = [...r].sort((a, b) => (b.occurredAt ?? '').localeCompare(a.occurredAt ?? ''));
  }
  const limit = Math.min(Math.max(parseInt(q.limit ?? 100, 10) || 100, 1), 500);
  return r.slice(0, limit);
}

export function getEvent(id, events = seedEvents()) {
  return events.find((e) => e.eventId === id) ?? null;
}

export function seismicSummary(events = seedEvents()) {
  const eq = events.filter((e) => e.kind === 'earthquake' && typeof e.magnitude === 'number');
  const total = eq.reduce((s, e) => s + energyJoules(e.magnitude), 0);
  const max = eq.reduce((m, e) => (m && m.magnitude >= e.magnitude ? m : e), null);
  const byKind = {};
  for (const e of events) byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
  return {
    totalEvents: events.length,
    earthquakeCount: eq.length,
    maxMagnitude: max?.magnitude ?? null,
    maxMagnitudeEventId: max?.eventId ?? null,
    totalEnergyJoules: total,
    log10EnergyJoules: total > 0 ? Math.round(Math.log10(total) * 1000) / 1000 : null,
    tntEquivalentTons: total / 4.184e9,
    tsunamiFlags: events.filter((e) => e.tsunamiFlag).length,
    byKind,
    formula: 'log10(E) = 4.8 + 1.5 * M  (Joules, Gutenberg-Richter)',
  };
}
