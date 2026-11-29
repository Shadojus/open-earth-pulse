# open-earth-pulse

Zero-dependency unified real-time hazard feed: **USGS** earthquakes, **EMSC** SeismicPortal, **NASA EONET v3**, **NOAA NWS** alerts, **DWD CAP** and **GDACS**, normalized into one schema. Ships a library, REST server (OpenAPI 3.1.0, ETag/304, IPv6 /64 rate limiter), CLI, MCP stdio server, a static explorer (`docs/`) and a Python client.

**Live Tool:** <https://open-earth-pulse.shadojus.com> (part of [shadojus.com/open](https://shadojus.com/open)).

Requires Node >= 22.5. No runtime dependencies.

```sh
npx @shadojus/open-earth-pulse events --kind earthquake --min-mag 6
npx @shadojus/open-earth-pulse summary
npx @shadojus/open-earth-pulse serve --port 8787      # add --live for real feeds
curl localhost:8787/v1/events?kind=volcano
```

Offline by default (bundled `data/seed.json`, ~80 records); pass `--live` / `live: true` to fetch from upstream.

## Library

```js
import { seedEvents, queryEvents, seismicSummary, fetchLive, energyJoules } from '@shadojus/open-earth-pulse';
seismicSummary(queryEvents(seedEvents(), { kind: 'earthquake', minMag: 5 }));
```

`seismicSummary` uses the Gutenberg-Richter energy relation `log10 E = 4.8 + 1.5 M` (Joules).

## REST

`/health`, `/openapi.json`, `/v1/sources`, `/v1/events` (`kind, severity, minMag, lat, lng, radiusKm, limit, live`), `/v1/events/near`, `/v1/events/:id`, `/v1/summary`.

## MCP

```json
{ "mcpServers": { "earth-pulse": { "command": "npx", "args": ["-y", "@shadojus/open-earth-pulse", "--mcp"] } } }
```

Tools: `list_events`, `get_event`, `seismic_summary`, `magnitude_energy`. JSON-RPC 2.0 over stdio, protocol `2024-11-05`.

## Python

`pip install ./python` → `from shadojus_earth_pulse import PulseClient` (stdlib only; offline bundled seed by default, `--live` fetches USGS + NASA EONET directly, or pass `--api-url` for a local REST server).

## Security

Outbound fetches are HTTPS-only to an allowlist (`earthquake.usgs.gov`, `www.seismicportal.eu`, `eonet.gsfc.nasa.gov`, `api.weather.gov`, `opendata.dwd.de`, `maps.dwd.de`, `www.gdacs.org`); no redirects, no credentials.

## Data & licenses

See `data/SOURCES.json`. Bundled `data/seed.json` contains real verified agency events with official URLs; for life-safety decisions always consult official agency warnings directly.

MIT
