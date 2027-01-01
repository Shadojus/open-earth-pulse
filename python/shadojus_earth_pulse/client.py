"""Stdlib-only offline + live client for Open Earth Pulse."""
import datetime
import json
import math
import pathlib
import re
from typing import Any, Dict, Iterable, List, Optional
from urllib.parse import urlencode, quote, urlparse
import urllib.request
import urllib.error

_LOCAL_HOSTS = ("localhost", "127.0.0.1", "::1")
_SEED_FILE = pathlib.Path(__file__).resolve().parent / "seed.json"
_USER_AGENT = "open-earth-pulse/1.0 (+https://github.com/shadojus/open-earth-pulse)"

USGS_LIVE_URL = "https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson"
EONET_LIVE_URL = "https://eonet.gsfc.nasa.gov/api/v3/events?status=open&limit=50"

_EONET_KIND = {
    "volcanoes": "volcano",
    "wildfires": "wildfire",
    "severeStorms": "severe-storm",
    "floods": "flood",
    "seaLakeIce": "sea-ice",
}

_SOURCES = [
    {"id": "usgs-earthquakes", "name": "USGS Earthquake Hazards Program", "host": "earthquake.usgs.gov", "license": "Public Domain (USGS)"},
    {"id": "emsc-seismic", "name": "EMSC-CSEM Euro-Med Seismic Portal", "host": "www.seismicportal.eu", "license": "CC BY 4.0 (EMSC-CSEM)"},
    {"id": "nasa-eonet", "name": "NASA Earth Observatory Natural Event Tracker (EONET v3)", "host": "eonet.gsfc.nasa.gov", "license": "Public Domain (NASA Open Data)"},
    {"id": "dwd-cap", "name": "DWD WarnWetter WFS & CAP Weather Warnings", "host": "maps.dwd.de", "license": "CC BY 4.0 (DWD Open Data / GeoNutzV)"},
    {"id": "noaa-nws", "name": "NOAA National Weather Service Active Alerts API", "host": "api.weather.gov", "license": "Public Domain (NOAA/NWS)"},
    {"id": "gdacs", "name": "Global Disaster Alert and Coordination System (GDACS)", "host": "www.gdacs.org", "license": "GDACS (attribution required)"},
]


class PulseError(Exception):
    pass


_MAX_RESPONSE_BYTES = 32 * 1024 * 1024
_UNSAFE_CHARS = re.compile("[\\x00-\\x1f\\x7f-\\x9f\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]+")


def _is_allowed_api_url(url: str) -> bool:
    u = urlparse(url)
    return u.scheme == "https" or (u.scheme == "http" and u.hostname in _LOCAL_HOSTS)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse redirects, so a response can never point the client at another host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def _fetch_json(url: str, timeout: float) -> Any:
    req = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": _USER_AGENT})
    with _opener.open(req, timeout=timeout) as r:
        raw = r.read(_MAX_RESPONSE_BYTES + 1)
    if len(raw) > _MAX_RESPONSE_BYTES:
        raise ValueError("response larger than %d bytes" % _MAX_RESPONSE_BYTES)
    return json.loads(raw.decode("utf-8"))


def _clean_text(value: Any, limit: int = 500) -> str:
    """Upstream text is untrusted: drop control and bidi characters and cap the length."""
    return _UNSAFE_CHARS.sub(" ", "" if value is None else str(value)).strip()[:limit]


def _sanitize_event(e: Dict[str, Any]) -> Dict[str, Any]:
    out = dict(e)
    out["eventId"] = _clean_text(e.get("eventId"), 300)
    out["title"] = _clean_text(e.get("title"))
    out["region"] = _clean_text(e.get("region"), 1000)
    for key in ("occurredAt", "updatedAt"):
        out[key] = _clean_text(e[key], 40) if e.get(key) is not None else None
    url = _clean_text(e.get("officialUrl"), 2000)
    out["officialUrl"] = url if url.lower().startswith("https://") else ""
    return out


def energy_joules(m: float) -> float:
    return 10 ** (4.8 + 1.5 * m)


def haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371.0088
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def _parse_finite(val: Any) -> float:
    if isinstance(val, bool) or val is None:
        raise ValueError("invalid_coordinates")
    if isinstance(val, str):
        s = val.strip()
        if not s:
            raise ValueError("invalid_coordinates")
        val = s
    elif not isinstance(val, (int, float)):
        raise ValueError("invalid_coordinates")
    try:
        f = float(val)
    except (ValueError, TypeError, OverflowError):
        raise ValueError("invalid_coordinates") from None
    if not math.isfinite(f):
        raise ValueError("invalid_coordinates")
    return f


def _parse_coord(val: Any, max_abs: float) -> float:
    f = _parse_finite(val)
    if abs(f) > max_abs:
        raise ValueError("invalid_coordinates")
    return f


def _parse_radius(val: Any) -> float:
    f = _parse_finite(val)
    if f < 0.0:
        raise ValueError("invalid_coordinates")
    return f


def _validate_spatial(lat: Any, lng: Any, radius_km: Any):
    has_lat = lat is not None
    has_lng = lng is not None
    has_rad = radius_km is not None
    if not (has_lat or has_lng or has_rad):
        return None
    if has_lat != has_lng:
        raise ValueError("invalid_coordinates")
    rad_f = _parse_radius(radius_km) if has_rad else 500.0
    if not has_lat:
        return None
    return _parse_coord(lat, 90.0), _parse_coord(lng, 180.0), rad_f


def near(events: Iterable[Dict[str, Any]], lat: float, lng: float,
         radius_km: float) -> List[Dict[str, Any]]:
    lat_f = _parse_coord(lat, 90.0)
    lng_f = _parse_coord(lng, 180.0)
    rad_f = _parse_radius(radius_km)
    out = []
    for e in events:
        if e.get("lat") is None or e.get("lng") is None:
            continue
        dist = haversine_km(lat_f, lng_f, float(e["lat"]), float(e["lng"]))
        if dist <= rad_f:
            item = dict(e)
            item["distanceKm"] = round(dist, 1)
            out.append(item)
    out.sort(key=lambda x: x["distanceKm"])
    return out


def seismic_summary(events: Iterable[Dict[str, Any]]) -> Dict[str, Any]:
    count = 0
    eq_count = 0
    mx = None
    total = 0.0
    tsu = 0
    by_kind: Dict[str, int] = {}
    for e in events:
        count += 1
        k = e.get("kind")
        if k:
            by_kind[k] = by_kind.get(k, 0) + 1
        m = e.get("magnitude")
        if (k is None or k == "earthquake") and isinstance(m, (int, float)):
            eq_count += 1
            mx = m if mx is None else max(mx, m)
            total += energy_joules(float(m))
        if e.get("tsunamiFlag"):
            tsu += 1
    return {
        "count": count,
        "totalEvents": count,
        "earthquakeCount": eq_count,
        "maxMagnitude": mx,
        "totalEnergyJoules": total,
        "tsunamiFlags": tsu,
        "byKind": by_kind,
    }


def _severity_from_mag(m: Optional[float]) -> str:
    v = m or 0.0
    if v >= 7.0:
        return "extreme"
    if v >= 6.0:
        return "severe"
    if v >= 4.5:
        return "moderate"
    return "minor"


def _finite_number(val: Any) -> Optional[float]:
    if isinstance(val, bool) or not isinstance(val, (int, float)):
        return None
    f = float(val)
    return f if math.isfinite(f) else None


def _iso_ms(ms: Any) -> Optional[str]:
    if ms is None:
        return None
    if isinstance(ms, str):
        return ms
    if isinstance(ms, bool):
        return None
    try:
        dt = datetime.datetime.fromtimestamp(float(ms) / 1000.0, tz=datetime.timezone.utc)
        return dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    except (ValueError, TypeError, OverflowError, OSError):
        return None


def _normalize_usgs(doc: Dict[str, Any]) -> List[Dict[str, Any]]:
    if not isinstance(doc, dict):
        return []
    out = []
    for f in doc.get("features") or []:
        if not isinstance(f, dict):
            continue
        geom = f.get("geometry")
        coords = geom.get("coordinates") if isinstance(geom, dict) else None
        if not isinstance(coords, list) or len(coords) < 2:
            continue
        lng = _finite_number(coords[0])
        lat = _finite_number(coords[1])
        if lat is None or lng is None:
            continue
        depth = _finite_number(coords[2]) if len(coords) > 2 else None
        p = f.get("properties") if isinstance(f.get("properties"), dict) else {}
        mag = _finite_number(p.get("mag"))
        fid = f.get("id", "")
        out.append({
            "eventId": f"usgs:{fid}",
            "kind": "earthquake",
            "title": p.get("title") or f"M {mag} - {p.get('place', '')}",
            "severity": _severity_from_mag(mag),
            "magnitude": mag,
            "depthKm": round(depth, 3) if depth is not None else None,
            "lat": round(lat, 3),
            "lng": round(lng, 3),
            "occurredAt": _iso_ms(p.get("time")),
            "updatedAt": _iso_ms(p.get("updated") or p.get("time")),
            "region": p.get("place") or "",
            "source": "usgs-earthquakes",
            "license": "Public Domain (USGS)",
            "officialUrl": p.get("url") or f"https://earthquake.usgs.gov/earthquakes/eventpage/{fid}",
            "tsunamiFlag": p.get("tsunami") == 1,
        })
    return out


def _normalize_eonet(doc: Dict[str, Any]) -> List[Dict[str, Any]]:
    if not isinstance(doc, dict):
        return []
    out = []
    for e in doc.get("events") or []:
        if not isinstance(e, dict):
            continue
        cats = e.get("categories") or []
        first_cat = cats[0] if isinstance(cats, list) and cats and isinstance(cats[0], dict) else None
        kind = _EONET_KIND.get(first_cat.get("id")) if first_cat else None
        geoms = e.get("geometry") or []
        if not kind or not isinstance(geoms, list) or not geoms:
            continue
        g = geoms[-1]
        if not isinstance(g, dict) or g.get("type") != "Point":
            continue
        coords = g.get("coordinates")
        if not isinstance(coords, list) or len(coords) < 2:
            continue
        lng = _finite_number(coords[0])
        lat = _finite_number(coords[1])
        if lat is None or lng is None:
            continue
        eid = e.get("id", "")
        out.append({
            "eventId": f"eonet:{eid}",
            "kind": kind,
            "title": e.get("title") or "",
            "severity": "moderate",
            "magnitude": None,
            "depthKm": None,
            "lat": round(lat, 3),
            "lng": round(lng, 3),
            "occurredAt": g.get("date"),
            "updatedAt": g.get("date"),
            "region": "",
            "source": "nasa-eonet",
            "license": "Public Domain (NASA Open Data)",
            "officialUrl": e.get("link") or f"https://eonet.gsfc.nasa.gov/api/v3/events/{eid}",
            "tsunamiFlag": False,
        })
    return out


def load_seed_events() -> List[Dict[str, Any]]:
    """Load bundled verified seed events from package data."""
    with open(_SEED_FILE, "r", encoding="utf-8") as f:
        return json.load(f)


def fetch_live_events(timeout: float = 15.0) -> Dict[str, Any]:
    """Fetch live events directly from USGS and NASA EONET via stdlib urllib."""
    events: List[Dict[str, Any]] = []
    errors: List[Dict[str, str]] = []
    for name, url, norm in (
        ("usgs", USGS_LIVE_URL, _normalize_usgs),
        ("eonet", EONET_LIVE_URL, _normalize_eonet),
    ):
        try:
            events.extend(_sanitize_event(e) for e in norm(_fetch_json(url, timeout)))
        except Exception as ex:
            errors.append({"source": name, "error": str(ex)})
    dedup = {}
    for ev in events:
        dedup[ev["eventId"]] = ev
    return {"events": list(dedup.values()), "errors": errors}


def _filter_events(events: List[Dict[str, Any]], kind=None, min_magnitude=None,
                   lat=None, lng=None, radius_km=None, limit=None) -> List[Dict[str, Any]]:
    spatial = _validate_spatial(lat, lng, radius_km)
    r = list(events)
    if kind:
        r = [e for e in r if e.get("kind") == kind]
    if min_magnitude is not None:
        r = [e for e in r if isinstance(e.get("magnitude"), (int, float)) and e["magnitude"] >= float(min_magnitude)]
    if spatial is not None:
        r = near(r, spatial[0], spatial[1], spatial[2])
    else:
        r.sort(key=lambda e: e.get("occurredAt") or "", reverse=True)
    if limit is not None:
        r = r[: max(1, min(500, int(limit)))]
    return r


class PulseClient:
    """Offline-by-default client reading bundled seed.json, with direct --live USGS+EONET and optional REST api_url."""

    def __init__(self, base_url: Optional[str] = None, timeout: float = 15.0,
                 api_url: Optional[str] = None, live: bool = False):
        target = api_url if api_url is not None else base_url
        if target is not None:
            if not _is_allowed_api_url(target):
                raise ValueError("base_url must be HTTPS or http://localhost")
            self.base_url: Optional[str] = target.rstrip("/")
        else:
            self.base_url = None
        self.timeout = timeout
        self.live = live
        self._seed: Optional[List[Dict[str, Any]]] = None

    def _get(self, path: str, params: Optional[Dict[str, Any]] = None) -> Any:
        assert self.base_url is not None
        url = self.base_url + path
        if params:
            q = {k: v for k, v in params.items() if v is not None}
            if q:
                url += "?" + urlencode(q)
        try:
            return _fetch_json(url, self.timeout)
        except (urllib.error.URLError, ValueError) as ex:
            raise PulseError(str(ex)) from ex

    def _pool(self, live: Optional[bool] = None) -> Dict[str, Any]:
        use_live = self.live if live is None else bool(live)
        if use_live:
            res = fetch_live_events(timeout=self.timeout)
            fallback = len(res["events"]) == 0
            if fallback:
                if self._seed is None:
                    self._seed = load_seed_events()
                return {"events": self._seed, "isLive": False, "fallback": True, "errors": res["errors"]}
            return {"events": res["events"], "isLive": True, "fallback": False, "errors": res["errors"]}
        if self._seed is None:
            self._seed = load_seed_events()
        return {"events": self._seed, "isLive": False, "fallback": False, "errors": []}

    def events(self, kind=None, min_magnitude=None, limit=None,
               lat=None, lng=None, radius_km=None, live: Optional[bool] = None):
        _validate_spatial(lat, lng, radius_km)
        if self.base_url is not None:
            params = {
                "kind": kind, "minMag": min_magnitude, "limit": limit,
                "lat": lat, "lng": lng, "radiusKm": radius_km,
                "live": "1" if (self.live if live is None else live) else None,
            }
            return self._get("/v1/events", params)
        ctx = self._pool(live=live)
        filtered = _filter_events(
            ctx["events"], kind=kind, min_magnitude=min_magnitude,
            lat=lat, lng=lng, radius_km=radius_km, limit=limit,
        )
        out: Dict[str, Any] = {"count": len(filtered), "events": filtered}
        if self.live if live is None else live:
            out.update({"isLive": ctx["isLive"], "fallback": ctx["fallback"], "errors": ctx["errors"]})
        return out

    def near(self, lat: float, lng: float, radius_km: float = 500.0,
             kind=None, min_magnitude=None, limit=None, live: Optional[bool] = None):
        _parse_coord(lat, 90.0)
        _parse_coord(lng, 180.0)
        _parse_radius(radius_km)
        if self.base_url is not None:
            params = {
                "lat": lat, "lng": lng, "radiusKm": radius_km,
                "kind": kind, "minMag": min_magnitude, "limit": limit,
                "live": "1" if (self.live if live is None else live) else None,
            }
            return self._get("/v1/events/near", params)
        return self.events(kind=kind, min_magnitude=min_magnitude, limit=limit,
                           lat=lat, lng=lng, radius_km=radius_km, live=live)

    def event(self, id: str, live: Optional[bool] = None):
        if self.base_url is not None:
            params = {"live": "1"} if (self.live if live is None else live) else None
            return self._get("/v1/events/" + quote(str(id), safe=""), params)
        ctx = self._pool(live=live)
        for ev in ctx["events"]:
            if ev.get("eventId") == id:
                return ev
        raise PulseError(f"Event not found: {id}")

    def sources(self):
        if self.base_url is not None:
            return self._get("/v1/sources")
        return {"sources": _SOURCES}

    def summary(self, kind=None, min_magnitude=None, live: Optional[bool] = None):
        if self.base_url is not None:
            params = {
                "kind": kind, "minMag": min_magnitude,
                "live": "1" if (self.live if live is None else live) else None,
            }
            return self._get("/v1/summary", params)
        ctx = self._pool(live=live)
        filtered = _filter_events(ctx["events"], kind=kind, min_magnitude=min_magnitude)
        out = seismic_summary(filtered)
        if self.live if live is None else live:
            out.update({"isLive": ctx["isLive"], "fallback": ctx["fallback"], "errors": ctx["errors"]})
        return out
