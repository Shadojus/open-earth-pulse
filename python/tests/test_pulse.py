import io
import json
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from shadojus_earth_pulse import (PulseClient, energy_joules, haversine_km,
                                  near, seismic_summary)
from shadojus_earth_pulse import cli


class FakeResp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def fake(data):
    return FakeResp(json.dumps(data).encode())


class T(unittest.TestCase):
    def test_energy(self):
        self.assertAlmostEqual(energy_joules(0), 10 ** 4.8)

    def test_haversine(self):
        self.assertAlmostEqual(haversine_km(0, 0, 0, 1), 111.195, delta=0.1)
        self.assertEqual(haversine_km(5, 5, 5, 5), 0)

    def test_near_and_summary(self):
        ev = [{"lat": 0, "lng": 0, "magnitude": 5, "tsunamiFlag": True},
              {"lat": 50, "lng": 50, "magnitude": 6}]
        self.assertEqual(len(near(ev, 0, 0.1, 50)), 1)
        s = seismic_summary(ev)
        self.assertEqual(s["count"], 2)
        self.assertEqual(s["maxMagnitude"], 6)
        self.assertEqual(s["tsunamiFlags"], 1)
        self.assertAlmostEqual(s["totalEnergyJoules"], energy_joules(5) + energy_joules(6))

    def test_events_url(self):
        with mock.patch("urllib.request.urlopen", return_value=fake([])) as u:
            PulseClient().events(kind="earthquake", min_magnitude=5, limit=3)
        url = u.call_args[0][0].full_url
        self.assertTrue(url.startswith("http://localhost:8787/v1/events?"))
        for part in ("kind=earthquake", "minMag=5", "limit=3"):
            self.assertIn(part, url)

    def test_other_endpoints(self):
        c = PulseClient()
        with mock.patch("urllib.request.urlopen", side_effect=lambda *a, **k: fake({"ok": 1})) as u:
            c.event("usgs:x"); c.sources(); c.summary()
        urls = [x[0][0].full_url for x in u.call_args_list]
        self.assertTrue(urls[0].endswith("/v1/events/usgs%3Ax"))
        self.assertTrue(urls[1].endswith("/v1/sources"))
        self.assertTrue(urls[2].endswith("/v1/summary"))

    def test_https_only(self):
        with self.assertRaises(ValueError):
            PulseClient("http://example.com")
        PulseClient("https://example.com")

    def test_cli(self):
        with mock.patch("urllib.request.urlopen", return_value=fake([])), \
                mock.patch("sys.stdout", new_callable=io.StringIO):
            self.assertEqual(cli.main(["summary"]), 0)


if __name__ == "__main__":
    unittest.main()
