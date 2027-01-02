# Security

## Reporting

Use **Security → Report a vulnerability** on GitHub if the button is shown, otherwise the contact on <https://shadojus.com>. Please do not open a public issue for a vulnerability.

## What this software does and does not do

- No runtime dependencies, no install scripts, no telemetry.
- Offline by default. Only with `--live` / `live` does it request data, over HTTPS and only from the agency hosts listed in the README. The Python client also connects to the REST server you name with `--api-url`.
- The library, CLI and MCP server read the bundled data or a local SQLite file (read-only). Only `tools/build-data.mjs` writes a file. The MCP server has no tool that writes files, runs commands or takes URLs.
- The REST server has no write endpoints, accounts or secrets, and listens on `127.0.0.1` unless you pass `--host`. Any client can request live data from it with `?live=1`.

## Running the REST server publicly

Put it behind a reverse proxy with TLS and its own request limits, under an account without other rights. All clients behind the proxy share one rate-limit bucket.

## Packages

Nothing is published on npm or PyPI at the moment. Install from this repository only.
