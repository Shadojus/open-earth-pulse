export type HazardKind = 'earthquake' | 'volcano' | 'wildfire' | 'severe-storm' | 'flood' | 'tsunami' | 'weather-alert' | 'sea-ice';
export type Severity = 'minor' | 'moderate' | 'severe' | 'extreme';

export interface HazardEvent {
  eventId: string;
  kind: HazardKind;
  title: string;
  severity: Severity;
  magnitude: number | null;
  depthKm: number | null;
  lat: number | null;
  lng: number | null;
  occurredAt: string | null;
  updatedAt: string | null;
  region: string;
  source: string;
  license: string;
  officialUrl: string;
  tsunamiFlag: boolean;
  distanceKm?: number;
}

export interface EventQuery {
  kind?: HazardKind;
  severity?: Severity;
  source?: string;
  minMag?: number | string;
  lat?: number | string;
  lng?: number | string;
  radiusKm?: number | string;
  limit?: number | string;
}

export interface SeismicSummary {
  totalEvents: number;
  earthquakeCount: number;
  maxMagnitude: number | null;
  maxMagnitudeEventId: string | null;
  totalEnergyJoules: number;
  log10EnergyJoules: number | null;
  tntEquivalentTons: number;
  tsunamiFlags: number;
  byKind: Record<string, number>;
  formula: string;
}

export const DEFAULT_DB: string;
export const SOURCES: any;
export const ALLOWED_HOSTS: readonly string[];
export const KINDS: readonly HazardKind[];
export const SEVERITIES: readonly Severity[];
export const LIVE_URLS: Record<'usgs' | 'emsc' | 'eonet' | 'nws' | 'dwd' | 'gdacs', string>;
export const NORMALIZERS: Record<string, (doc: any) => HazardEvent[]>;

export function readSqliteEvents(dbPath?: string): HazardEvent[];
export function seedEvents(opts?: { dbPath?: string; seedOnly?: boolean }): HazardEvent[];
export function loadWorldVolcanoes(): Array<{
  id: string; name: string; country: string; continent: string;
  lat: number; lng: number; elevationM: number | null;
  type: string; gvpId: string | null; officialUrl: string;
}>;
export function geojsonCentroid(geometry: any): [number | null, number | null];
export const MAX_RESPONSE_BYTES: number;
export function isAllowedUrl(url: string): boolean;
export function safeOfficialUrl(url: string): string;
export function sanitizeEvent(e: HazardEvent): HazardEvent;
export function energyJoules(magnitude: number): number;
export function severityFromMagnitude(m: number): Severity;
export function normalizeUsgs(doc: any): HazardEvent[];
export function normalizeEmsc(doc: any): HazardEvent[];
export function normalizeEonet(doc: any): HazardEvent[];
export function normalizeNws(doc: any): HazardEvent[];
export function normalizeDwdWfs(doc: any): HazardEvent[];
export function normalizeDwdCap(xml: string): HazardEvent[];
export function normalizeGdacs(doc: any): HazardEvent[];
export function fetchAllowed(url: string, opts?: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number }): Promise<any>;
export function fetchLive(sources?: string[], opts?: { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number }): Promise<{ events: HazardEvent[]; errors: { source: string; error: string }[] }>;
export function dedupe(events: HazardEvent[]): HazardEvent[];
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number;
export function queryEvents(events?: HazardEvent[], q?: EventQuery): HazardEvent[];
export function getEvent(id: string, events?: HazardEvent[]): HazardEvent | null;
export function seismicSummary(events?: HazardEvent[]): SeismicSummary;
