"""Stdlib-only client for the Open Earth Pulse REST API."""
import json
import math
from typing import Any, Dict, Iterable, List, Optional
from urllib.parse import urlencode, quote, urlparse
import urllib.request
import urllib.error

_LOCAL_HOSTS = ("localhost", "127.0.0.1", "::1")


class PulseError(Exception):
    pass


def energy_joules(m: float) -> float:
    return 10 ** (4.8 + 1.5 * m)


def haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6371.0088
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def near(events: Iterable[Dict[str, Any]], lat: float, lng: float,
         radius_km: float) -> List[Dict[str, Any]]:
    out = []
    for e in events:
        if e.get("lat") is None or e.get("lng") is None:
            continue
        if haversine_km(lat, lng, e["lat"], e["lng"]) <= radius_km:
            out.append(e)
    return out


def seismic_summary(events: Iterable[Dict[str, Any]]) -> Dict[str, Any]:
    count = 0
    mx = None
    total = 0.0
    tsu = 0
    for e in events:
        count += 1
        m = e.get("magnitude")
        if m is not None:
            mx = m if mx is None else max(mx, m)
            total += energy_joules(m)
        if e.get("tsunamiFlag"):
            tsu += 1
    return {"count": count, "maxMagnitude": mx,
            "totalEnergyJoules": total, "tsunamiFlags": tsu}


class PulseClient:
    def __init__(self, base_url: str = "http://localhost:8787", timeout: float = 10.0):
        u = urlparse(base_url)
        if u.scheme == "https":
            pass
        elif u.scheme == "http" and u.hostname in _LOCAL_HOSTS:
            pass
        else:
            raise ValueError("base_url must be HTTPS or http://localhost")
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    def _get(self, path: str, params: Optional[Dict[str, Any]] = None) -> Any:
        url = self.base_url + path
        if params:
            q = {k: v for k, v in params.items() if v is not None}
            if q:
                url += "?" + urlencode(q)
        req = urllib.request.Request(url, headers={"Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.URLError as ex:
            raise PulseError(str(ex)) from ex

    def events(self, kind=None, min_magnitude=None, limit=None):
        return self._get("/v1/events", {"kind": kind, "minMag": min_magnitude, "limit": limit})

    def event(self, id):
        return self._get("/v1/events/" + quote(str(id), safe=""))

    def sources(self):
        return self._get("/v1/sources")

    def summary(self):
        return self._get("/v1/summary")
