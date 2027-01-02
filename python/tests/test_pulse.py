import http.server
import io
import json
import os
import sys
import threading
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from shadojus_earth_pulse import (  # noqa: E402
    PulseClient,
    PulseError,
    energy_joules,
    haversine_km,
    load_seed_events,
    near,
    seismic_summary,
)
from shadojus_earth_pulse import cli, client  # noqa: E402


class FakeResp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def fake(data):
    return FakeResp(json.dumps(data).encode())


class T(unittest.TestCase):
    def test_live_text_and_links_are_sanitized(self):
        usgs = {"features": [{"id": "x", "geometry": {"coordinates": [1, 2, 3]}, "properties": {
            "mag": 5, "title": "M 5 \x1b[31mred\u202e", "place": "p", "time": 0, "url": "javascript:alert(1)"}}]}
        with mock.patch("shadojus_earth_pulse.client._opener.open", side_effect=lambda r, **k: fake(
                usgs if "usgs" in r.full_url else {"events": []})):
            ev = client.fetch_live_events()["events"][0]
        self.assertEqual(ev["title"], "M 5  [31mred")
        self.assertEqual(ev["officialUrl"], "")

    def test_oversized_response_is_rejected(self):
        with mock.patch("shadojus_earth_pulse.client._MAX_RESPONSE_BYTES", 10), \
                mock.patch("shadojus_earth_pulse.client._opener.open", return_value=fake({"events": ["x" * 50]})):
            with self.assertRaises(PulseError):
                PulseClient(api_url="http://localhost:1").events()

    def test_redirects_are_refused(self):
        hits = []

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path)
                self.send_response(302)
                self.send_header("Location", "/elsewhere")
                self.end_headers()

            def log_message(self, *a):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            with self.assertRaises(PulseError):
                PulseClient(api_url="http://127.0.0.1:%d" % srv.server_port).sources()
        finally:
            srv.shutdown()
            srv.server_close()
        self.assertEqual(hits, ["/v1/sources"])

    def test_energy(self):
        self.assertAlmostEqual(energy_joules(0), 10 ** 4.8)

    def test_haversine(self):
        self.assertAlmostEqual(haversine_km(0, 0, 0, 1), 111.195, delta=0.1)
        self.assertEqual(haversine_km(5, 5, 5, 5), 0)

    def test_near_and_summary(self):
        ev = [
            {"kind": "earthquake", "lat": 0, "lng": 0, "magnitude": 5, "tsunamiFlag": True},
            {"kind": "earthquake", "lat": 50, "lng": 50, "magnitude": 6},
            {"kind": "weather-alert", "lat": None, "lng": None, "magnitude": None},
        ]
        self.assertEqual(len(near(ev, 0, 0.1, 50)), 1)
        s = seismic_summary(ev)
        self.assertEqual(s["count"], 3)
        self.assertEqual(s["earthquakeCount"], 2)
        self.assertEqual(s["maxMagnitude"], 6)
        self.assertEqual(s["tsunamiFlags"], 1)
        self.assertAlmostEqual(s["totalEnergyJoules"], energy_joules(5) + energy_joules(6))

    def test_offline_bundled_seed_default(self):
        """PulseClient() works offline without any running server."""
        seed = load_seed_events()
        self.assertGreaterEqual(len(seed), 60)
        c = PulseClient()
        res = c.events(kind="earthquake", min_magnitude=5.0, limit=5)
        self.assertGreater(res["count"], 0)
        self.assertTrue(all(e["magnitude"] >= 5.0 for e in res["events"]))
        first = res["events"][0]
        self.assertEqual(c.event(first["eventId"])["eventId"], first["eventId"])
        with self.assertRaises(PulseError):
            c.event("does:not:exist")
        s = c.summary()
        self.assertGreater(s["totalEnergyJoules"], 0)
        self.assertGreaterEqual(len(c.sources()["sources"]), 6)

    def test_live_direct_usgs_and_eonet(self):
        usgs_payload = {
            "features": [
                {
                    "id": "us_test1",
                    "geometry": {"coordinates": [140.0, 35.0, 10.0]},
                    "properties": {"mag": 5.2, "place": "Japan", "time": 1700000000000, "tsunami": 0},
                }
            ]
        }
        eonet_payload = {
            "events": [
                {
                    "id": "EONET_99",
                    "title": "Test Volcano",
                    "categories": [{"id": "volcanoes"}],
                    "geometry": [{"type": "Point", "date": "2026-11-28T00:00:00Z", "coordinates": [15.0, 37.7]}],
                }
            ]
        }

        def fake_open(req, timeout=15):
            if "usgs.gov" in req.full_url:
                return fake(usgs_payload)
            return fake(eonet_payload)

        with mock.patch("shadojus_earth_pulse.client._opener.open", side_effect=fake_open):
            res = PulseClient(live=True).events()
        self.assertTrue(res["isLive"])
        self.assertFalse(res["fallback"])
        self.assertEqual(res["count"], 2)

    def test_api_url_rest_mode(self):
        with mock.patch("shadojus_earth_pulse.client._opener.open", return_value=fake({"count": 0, "events": []})) as u:
            PulseClient(api_url="http://localhost:8787").events(kind="earthquake", min_magnitude=5, limit=3)
        url = u.call_args[0][0].full_url
        self.assertTrue(url.startswith("http://localhost:8787/v1/events?"))
        for part in ("kind=earthquake", "minMag=5", "limit=3"):
            self.assertIn(part, url)

    def test_other_rest_endpoints(self):
        c = PulseClient("http://localhost:8787")
        with mock.patch("shadojus_earth_pulse.client._opener.open", side_effect=lambda *a, **k: fake({"ok": 1})) as u:
            c.event("usgs:x")
            c.sources()
            c.summary()
        urls = [x[0][0].full_url for x in u.call_args_list]
        self.assertTrue(urls[0].endswith("/v1/events/usgs%3Ax"))
        self.assertTrue(urls[1].endswith("/v1/sources"))
        self.assertTrue(urls[2].endswith("/v1/summary"))

    def test_https_only(self):
        with self.assertRaises(ValueError):
            PulseClient("http://example.com")
        PulseClient("https://example.com")

    def test_cli_offline_standalone(self):
        buf = io.StringIO()
        with mock.patch("sys.stdout", buf):
            rc = cli.main(["summary"])
        self.assertEqual(rc, 0)
        self.assertGreater(json.loads(buf.getvalue())["totalEnergyJoules"], 0)

        buf2 = io.StringIO()
        with mock.patch("sys.stdout", buf2):
            rc2 = cli.main(["feed", "--kind", "earthquake", "--min-mag", "5.0", "--limit", "2"])
        self.assertEqual(rc2, 0)
        self.assertLessEqual(json.loads(buf2.getvalue())["count"], 2)

    def test_one_malformed_record_does_not_drop_valid_live_events(self):
        usgs = {
            "features": [
                None,
                {"id": "bad_coords", "geometry": {"coordinates": [None, 35.0]}, "properties": {"mag": 5.0}},
                {"id": "bad_mag", "geometry": {"coordinates": [140.0, 35.0, "deep"]}, "properties": {"mag": "bad"}},
                {"id": "ok1", "geometry": {"coordinates": [140.0, 35.0, 10.0]}, "properties": {"mag": 5.2, "place": "Japan", "time": 1700000000000}},
            ]
        }
        eonet = {
            "events": [
                None,
                {"id": "bad_ev", "categories": [None], "geometry": [{"type": "Point", "coordinates": [None, None]}]},
                {"id": "ok2", "title": "Etna", "categories": [{"id": "volcanoes"}], "geometry": [{"type": "Point", "date": "2026-01-01T00:00:00Z", "coordinates": [15.0, 37.75]}]},
            ]
        }
        with mock.patch("shadojus_earth_pulse.client._opener.open", side_effect=lambda r, **k: fake(
                usgs if "usgs" in r.full_url else eonet)):
            res = client.fetch_live_events()
        self.assertEqual(res["errors"], [])
        by_id = {e["eventId"]: e for e in res["events"]}
        self.assertEqual(set(by_id), {"usgs:ok1", "usgs:bad_mag", "eonet:ok2"})
        self.assertIsNone(by_id["usgs:bad_mag"]["magnitude"])
        self.assertIsNone(by_id["usgs:bad_mag"]["depthKm"])

    def test_cli_near_southern_hemisphere_comma_coords(self):
        buf = io.StringIO()
        with mock.patch("sys.stdout", buf):
            rc = cli.main(["near", "-33.86,-70.66", "--radius", "500"])
        self.assertEqual(rc, 0)
        data = json.loads(buf.getvalue())
        self.assertIn("events", data)

    def test_invalid_coordinates_raise_consistent_errors(self):
        sample = [
            {"eventId": "eq:0", "kind": "earthquake", "lat": 0.0, "lng": 0.0, "occurredAt": "2026-01-01T00:00:00Z"},
            {"eventId": "eq:1", "kind": "earthquake", "lat": 35.68, "lng": 139.69, "occurredAt": "2026-01-02T00:00:00Z"},
        ]
        # near() rejects non-numeric, empty, bool, NaN, out-of-range, negative radius
        for bad_args in (
            ("abc", 10, 100),
            (35.68, "xyz", 100),
            (35.68, 139.69, "abc"),
            ("", "", 100),
            (float("nan"), 139.69, 100),
            (95, 10, 100),
            (35.68, 185, 100),
            (35.68, 139.69, -5),
            (True, 10, 100),
        ):
            with self.assertRaises(ValueError, msg=f"near{bad_args}"):
                near(sample, *bad_args)

        # PulseClient.events() rejects invalid/incomplete coordinates and invalid radius_km
        c = PulseClient()
        for kwargs in (
            {"lat": "abc", "lng": 10, "radius_km": 100},
            {"lat": "abc"},
            {"lat": 35.68},
            {"lng": 139.69},
            {"lat": "", "lng": "", "radius_km": 100},
            {"lat": 95, "lng": 10, "radius_km": 100},
            {"lat": 35.68, "lng": 139.69, "radius_km": "abc"},
            {"lat": 35.68, "lng": 139.69, "radius_km": -5},
            {"radius_km": "abc"},
        ):
            with self.assertRaises(ValueError, msg=f"events({kwargs})"):
                c.events(**kwargs)

        # CLI returns non-zero on out-of-range or negative radius
        for argv in (
            ["near", "95,10"],
            ["near", "35.68,139.69", "--radius", "-5"],
            ["near", "abc,10"],
        ):
            err = io.StringIO()
            with mock.patch("sys.stderr", err):
                rc = cli.main(argv)
            self.assertNotEqual(rc, 0, argv)


if __name__ == "__main__":
    unittest.main()
