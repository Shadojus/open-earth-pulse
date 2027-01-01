"""CLI for shadojus-earth-pulse (offline bundled seed by default, --live direct USGS+EONET, or --api-url REST)."""
import argparse
import json
import re
import sys

from .client import PulseClient, PulseError

_NEG_COORD_PAIR_RE = re.compile(r"^(-(?:\d+(?:\.\d+)?|\.\d+))\s*,\s*([+-]?(?:\d+(?:\.\d+)?|\.\d+))$")


def _normalize_argv(argv):
    tokens = list(sys.argv[1:] if argv is None else argv)
    out = []
    in_near = False
    for tok in tokens:
        if tok == "near":
            in_near = True
            out.append(tok)
            continue
        if in_near:
            m = _NEG_COORD_PAIR_RE.match(tok.strip())
            if m:
                out.extend((m.group(1), m.group(2)))
                continue
        out.append(tok)
    return out


def main(argv=None):
    p = argparse.ArgumentParser(prog="open-earth-pulse")
    p.add_argument("--api-url", "--base-url", dest="api_url", default=None,
                   help="Optional Open Earth Pulse REST API URL (default: offline bundled seed)")
    p.add_argument("--live", action="store_true", default=False,
                   help="Fetch live USGS + NASA EONET feeds directly")
    p.add_argument("--json", action="store_true", default=False, help="Output JSON")

    sub = p.add_subparsers(dest="cmd", required=True)

    def add_common(sp):
        sp.add_argument("--api-url", "--base-url", dest="api_url", default=argparse.SUPPRESS)
        sp.add_argument("--live", action="store_true", default=argparse.SUPPRESS)
        sp.add_argument("--json", action="store_true", default=argparse.SUPPRESS)

    e = sub.add_parser("events", aliases=["feed"], help="List hazard events")
    e.add_argument("--kind")
    e.add_argument("--min-mag", "--min-magnitude", dest="min_magnitude", type=float)
    e.add_argument("--limit", type=int)
    add_common(e)

    n = sub.add_parser("near", help="Find events near <lat>,<lng> or <lat> <lng>")
    n.add_argument("coords", nargs="+")
    n.add_argument("--radius", "--radius-km", dest="radius_km", type=float, default=500.0)
    n.add_argument("--kind")
    n.add_argument("--min-mag", "--min-magnitude", dest="min_magnitude", type=float)
    n.add_argument("--limit", type=int)
    add_common(n)

    g = sub.add_parser("event", help="Get one event by eventId")
    g.add_argument("id")
    add_common(g)

    s_src = sub.add_parser("sources", help="List data sources")
    add_common(s_src)

    s_sum = sub.add_parser("summary", help="Seismic summary")
    s_sum.add_argument("--kind")
    s_sum.add_argument("--min-mag", "--min-magnitude", dest="min_magnitude", type=float)
    add_common(s_sum)

    a = p.parse_args(_normalize_argv(argv))
    try:
        c = PulseClient(api_url=getattr(a, "api_url", None), live=bool(getattr(a, "live", False)))
        if a.cmd in ("events", "feed"):
            r = c.events(kind=a.kind, min_magnitude=a.min_magnitude, limit=a.limit)
        elif a.cmd == "near":
            parts = a.coords
            if len(parts) == 1 and "," in parts[0]:
                lat_s, lng_s = parts[0].split(",", 1)
            elif len(parts) >= 2:
                lat_s, lng_s = parts[0].rstrip(","), parts[1]
            else:
                raise ValueError("near requires <lat>,<lng> or <lat> <lng>")
            r = c.near(float(lat_s), float(lng_s), radius_km=a.radius_km,
                       kind=a.kind, min_magnitude=a.min_magnitude, limit=a.limit)
        elif a.cmd == "event":
            r = c.event(a.id)
        elif a.cmd == "sources":
            r = c.sources()
        else:
            r = c.summary(kind=getattr(a, "kind", None), min_magnitude=getattr(a, "min_magnitude", None))
    except (PulseError, ValueError) as ex:
        print("error: %s" % ex, file=sys.stderr)
        return 1
    print(json.dumps(r, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
