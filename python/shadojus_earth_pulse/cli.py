import argparse
import json
import sys

from .client import PulseClient, PulseError


def main(argv=None):
    p = argparse.ArgumentParser(prog="open-earth-pulse")
    p.add_argument("--base-url", default="http://localhost:8787")
    sub = p.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("events")
    e.add_argument("--kind")
    e.add_argument("--min-magnitude", type=float)
    e.add_argument("--limit", type=int)
    g = sub.add_parser("event")
    g.add_argument("id")
    sub.add_parser("sources")
    sub.add_parser("summary")
    a = p.parse_args(argv)
    try:
        c = PulseClient(a.base_url)
        if a.cmd == "events":
            r = c.events(a.kind, a.min_magnitude, a.limit)
        elif a.cmd == "event":
            r = c.event(a.id)
        elif a.cmd == "sources":
            r = c.sources()
        else:
            r = c.summary()
    except (PulseError, ValueError) as ex:
        print("error: %s" % ex, file=sys.stderr)
        return 1
    print(json.dumps(r, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
