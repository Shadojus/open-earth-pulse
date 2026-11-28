import { readFileSync } from 'node:fs';

const dataUrl = (f) => new URL(`../data/${f}`, import.meta.url);
const load = (f) => JSON.parse(readFileSync(dataUrl(f), 'utf8'));

export const SOURCES = load('SOURCES.json');
export const ALLOWED_HOSTS = Object.freeze([...SOURCES.allowlistedHosts]);
export const KINDS = Object.freeze([
  'earthquake', 'volcano', 'wildfire', 'severe-storm', 'flood', 'tsunami', 'weather-alert', 'sea-ice',
]);
export const SEVERITIES = Object.freeze(['minor', 'moderate', 'severe', 'extreme']);

let _seed;
export function seedEvents() {
  return (_seed ??= load('seed.json'));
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

const iso = (t) => (t == null ? null : new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z'));
const r3 = (n) => Math.round(n * 1000) / 1000;

// ---------- normalizers ----------
export function normalizeUsgs(fc) {
  return (fc?.features ?? []).filter((f) => f?.geometry?.coordinates).map((f) => {
    const p = f.properties ?? {};
    const [lng, lat, depth] = f.geometry.coordinates;
    const mag = p.mag ?? null;
    return {
      eventId: `usgs:${f.id}`, kind: 'earthquake', title: p.title ?? `M ${mag} - ${p.place}`,
      severity: severityFromMagnitude(mag ?? 0), magnitude: mag, depthKm: depth ?? null,
      lat: r3(lat), lng: r3(lng), occurredAt: iso(p.time), updatedAt: iso(p.updated),
      region: p.place ?? '', source: 'usgs-earthquakes', license: 'Public Domain (USGS)',
      officialUrl: p.url ?? `https://earthquake.usgs.gov/earthquakes/eventpage/${f.id}`,
      tsunamiFlag: p.tsunami === 1,
    };
  });
}

export function normalizeEmsc(fc) {
  return (fc?.features ?? []).filter((f) => f?.geometry?.coordinates).map((f) => {
    const p = f.properties ?? {};
    const [lng, lat, z] = f.geometry.coordinates;
    const mag = p.mag ?? null;
    return {
      eventId: `emsc:${p.unid ?? f.id}`, kind: 'earthquake', title: `M ${mag} - ${p.flynn_region ?? ''}`.trim(),
      severity: severityFromMagnitude(mag ?? 0), magnitude: mag, depthKm: z == null ? (p.depth ?? null) : Math.abs(z),
      lat: r3(lat), lng: r3(lng), occurredAt: iso(p.time), updatedAt: iso(p.lastupdate ?? p.time),
      region: p.flynn_region ?? '', source: 'emsc-seismic', license: 'CC BY 4.0 (EMSC-CSEM)',
      officialUrl: `https://www.seismicportal.eu/eventdetails.html?unid=${p.unid ?? f.id}`,
      tsunamiFlag: false,
    };
  });
}

const EONET_KIND = {
  volcanoes: 'volcano', wildfires: 'wildfire', severeStorms: 'severe-storm', floods: 'flood', seaLakeIce: 'sea-ice',
};
export function normalizeEonet(doc) {
  const out = [];
  for (const e of doc?.events ?? []) {
    const kind = EONET_KIND[e.categories?.[0]?.id];
    const g = e.geometry?.[e.geometry.length - 1];
    if (!kind || !g || g.type !== 'Point') continue;
    out.push({
      eventId: `eonet:${e.id}`, kind, title: e.title, severity: 'moderate', magnitude: g.magnitudeValue ?? null,
      depthKm: null, lat: r3(g.coordinates[1]), lng: r3(g.coordinates[0]), occurredAt: iso(g.date),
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
    let c = f.geometry?.coordinates?.[0];
    if (Array.isArray(c?.[0])) {
      const n = c.length;
      c = [c.reduce((s, x) => s + x[0], 0) / n, c.reduce((s, x) => s + x[1], 0) / n];
    }
    if (!Array.isArray(c) || typeof c[0] !== 'number') continue;
    out.push({
      eventId: `nws:${p.id ?? f.id}`, kind: 'weather-alert', title: p.headline ?? p.event ?? 'NWS alert',
      severity: NWS_SEV[p.severity] ?? 'minor', magnitude: null, depthKm: null, lat: r3(c[1]), lng: r3(c[0]),
      occurredAt: iso(p.sent ?? p.effective), updatedAt: iso(p.sent ?? p.effective), region: p.areaDesc ?? '',
      source: 'noaa-nws', license: 'Public Domain (NOAA/NWS)', officialUrl: f.id ?? 'https://api.weather.gov/alerts',
      tsunamiFlag: /tsunami/i.test(p.event ?? ''),
    });
  }
  return out;
}

/** Minimal CAP 1.2 XML (DWD) parser: one <alert> -> events (centroid of first polygon or circle). */
export function normalizeDwdCap(xml) {
  const tag = (s, t) => (s.match(new RegExp(`<(?:\\w+:)?${t}>([\\s\\S]*?)</(?:\\w+:)?${t}>`)) ?? [])[1]?.trim();
  const info = (xml.match(/<(?:\w+:)?info>[\s\S]*?<\/(?:\w+:)?info>/g) ?? []).find((i) => /<(?:\w+:)?language>de/i.test(i)) ??
    (xml.match(/<(?:\w+:)?info>[\s\S]*?<\/(?:\w+:)?info>/) ?? [])[0];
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
    [lat, lng] = circ.split(/[ ,]/).map(Number);
  } else return [];
  const id = tag(xml, 'identifier') ?? 'unknown';
  return [{
    eventId: `dwd:${id}`, kind: 'weather-alert', title: tag(info, 'headline') ?? tag(info, 'event') ?? 'DWD alert',
    severity: NWS_SEV[tag(info, 'severity')] ?? 'minor', magnitude: null, depthKm: null, lat: r3(lat), lng: r3(lng),
    occurredAt: iso(tag(xml, 'sent')), updatedAt: iso(tag(xml, 'sent')), region: tag(info, 'areaDesc') ?? 'Germany',
    source: 'dwd-cap', license: 'GeoNutzV (DWD Open Data)', officialUrl: 'https://opendata.dwd.de/weather/alerts/cap/',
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
    const c = f.geometry?.coordinates;
    if (!kind || !Array.isArray(c) || typeof c[0] !== 'number') continue;
    out.push({
      eventId: `gdacs:${p.eventtype}${p.eventid}`, kind, title: p.name ?? p.htmldescription ?? 'GDACS event',
      severity: GDACS_SEV[p.alertlevel] ?? 'minor', magnitude: p.eventtype === 'EQ' ? (p.severitydata?.severity ?? null) : null,
      depthKm: null, lat: r3(c[1]), lng: r3(c[0]), occurredAt: iso(p.fromdate), updatedAt: iso(p.todate ?? p.fromdate),
      region: p.country ?? '', source: 'gdacs', license: 'GDACS (attribution required)',
      officialUrl: p.url?.report ?? 'https://www.gdacs.org', tsunamiFlag: p.eventtype === 'TS',
    });
  }
  return out;
}

export const NORMALIZERS = { usgs: normalizeUsgs, emsc: normalizeEmsc, eonet: normalizeEonet, nws: normalizeNws, gdacs: normalizeGdacs };

// ---------- live fetch ----------
export const LIVE_URLS = {
  usgs: 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson',
  emsc: 'https://www.seismicportal.eu/fdsnws/event/1/query?format=json&limit=50&minmag=2.5',
  eonet: 'https://eonet.gsfc.nasa.gov/api/v3/events?status=open&limit=50',
  nws: 'https://api.weather.gov/alerts/active?severity=Severe,Extreme',
  gdacs: 'https://www.gdacs.org/gdacsapi/api/events/geteventlist/MAP',
};

export async function fetchAllowed(url, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  if (!isAllowedUrl(url)) throw new Error(`Blocked URL (not HTTPS allowlisted host): ${url}`);
  const res = await fetchImpl(url, {
    headers: { accept: 'application/json', 'user-agent': 'open-earth-pulse/1.0 (+https://github.com/shadojus/open-earth-pulse)' },
    signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

/** Fetch selected live sources; failures are collected, never thrown. */
export async function fetchLive(sources = Object.keys(LIVE_URLS), opts = {}) {
  const events = [];
  const errors = [];
  await Promise.all(sources.map(async (s) => {
    try { events.push(...NORMALIZERS[s](await fetchAllowed(LIVE_URLS[s], opts))); } catch (e) { errors.push({ source: s, error: e.message }); }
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
  if (q.minMag != null && q.minMag !== '') r = r.filter((e) => typeof e.magnitude === 'number' && e.magnitude >= Number(q.minMag));
  if (q.lat != null && q.lng != null && q.radiusKm != null) {
    r = r.map((e) => ({ ...e, distanceKm: Math.round(haversineKm(+q.lat, +q.lng, e.lat, e.lng) * 10) / 10 }))
      .filter((e) => e.distanceKm <= +q.radiusKm).sort((a, b) => a.distanceKm - b.distanceKm);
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
