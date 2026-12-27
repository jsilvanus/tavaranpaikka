# tavaranpaikka

Multi-tenant inventory, storage, place, item, and QR code tracking application (Node.js 24 / Express 5 server + React 19 / Vite 6 client).

## Access

| Who | Can |
| --- | --- |
| Anonymous | Only QR code views (`/c/:code`, and `/c/:code/storage` via a storage's own QR code): scan, report, vote, lease/return |
| member (generic signed-in user) | + browse storages and their contents (read-only); no management, no label printing |
| keeper | + manage storages/places/items, print labels, handle reports |
| admin | + privacy settings, leases overview, cleanup |

## Development & Configuration

- **Runtime:** Node.js 24 (`"type": "module"`).
- **Environment:** Copy `.env.example` as needed. When `DATABASE_URL` is empty in non-production, the server uses in-memory `pg-mem`; `STORAGE_DRIVER` defaults to `local` (`./data/uploads`) and supports `s3`; `AUTH_MODE` defaults to `dev` in local development (`oidc` is required when `NODE_ENV=production`). `BASE_URL` subpath hosting (e.g. `/tavara`) is supported automatically.
- **Scripts (`package.json`):**
  - `npm run dev` — start server with `--watch` (`server/src/index.js`)
  - `npm start` — start server (`server/src/index.js`)
  - `npm test` — run Vitest (`test:server` for `server/`, `test:client` for `client/`)
  - `npm run typecheck` — `tsc --noEmit`
  - `npm run lint` — `eslint server/src client/src`
  - `npm run build` — build client (`npm --prefix client run build`)
  - `npm run openapi:build` — regenerate OpenAPI artifacts (`python scripts/build_openapi.py`)
  - `npm run mcp` — run MCP server over stdio (`node server/src/mcp/cli.js`)
  - `npm run screenshots` — capture UI screenshots (`node scripts/screenshots.mjs`)

### System & Auth Endpoints

- `GET /health` — DB healthcheck (`{ ok, db }`; also kept at root `/health` when `BASE_URL` uses a subpath)
- `GET /metrics` — Prometheus metrics (requires `Authorization: Bearer <METRICS_BEARER_TOKEN>` when `METRICS_BEARER_TOKEN` is set)
- `/api/auth/*` — OIDC login/callback/logout (`/login`, `/callback`, `/logout`), org switching (`POST /switch-org`), and OIDC Back-Channel Logout (`POST /backchannel`)

## Label printing

The print view has sliders for QR code size and text size, and a logo selector: inside the QR code,
as a separate logo left of the QR code, or as a separate logo right of the text.
The same options (`qrScale`, `fontScale`, `logoPlacement`) are accepted by `POST /api/labels/pdf`
(with A4 layouts `a4-3x8`, `a4-5x13`, `a4-2x7`, and `a4-1x1`).

## OpenAPI Specification & Documentation

The API contract is defined in OpenAPI 3.1:
- Specification document: [`docs/openapi.yaml`](docs/openapi.yaml) and [`server/src/openapi.json`](server/src/openapi.json)
- Served dynamically by the API:
  - `GET /api/openapi.json` (OpenAPI 3.1 JSON)
  - `GET /api/openapi.yaml` (OpenAPI 3.1 YAML)
  - `GET /api/docs` (Interactive documentation via Scalar)
- Rebuilding the specification: `npm run openapi:build`

## Model Context Protocol (MCP)

Tavaranpaikka includes a Model Context Protocol (MCP) server enabling AI agents to search inventory, manage storages/places/items, scan and issue QR codes, and record inspections.

MCP results never contain names, emails or account ids of people. An AI sees references (`self` or `person:XXXXXXXX`) instead, and contact details in free text are masked. See [docs/mcp-personal-data.md](docs/mcp-personal-data.md) for what the AI sees, the limits, and how to add a field.

### Transports & Authentication

1. **Streamable HTTP** (recommended for remote AI agents and connectors):
   - Endpoint: `POST /mcp` (or `POST /api/mcp`), under the BASE_URL subpath if one is set
   - Authentication: Tunnus access token as `Authorization: Bearer <token>` (RS256, checked against the issuer's JWKS, audience `<BASE_URL>/mcp` or `OIDC_CLIENT_ID`). Without a valid token the endpoint answers 401 with a `WWW-Authenticate` header that points to the RFC 9728 metadata at `/.well-known/oauth-protected-resource<basePath>/mcp` (and `/.well-known/oauth-protected-resource`).
   - Organisations and roles come from the token's `groups` (mapped by `OIDC_GROUP_ROLE_MAP`, as at web login) plus manual memberships. A caller can name an `organizationId` only where they have a membership. Read and write tools need the `keeper` role; resolving a code needs `member`.
   - If `OIDC_ISSUER` or `OIDC_CLIENT_ID` is unset, `/mcp` answers 503 and stays closed.
   - Healthcheck: `HEAD /mcp` or `HEAD /api/mcp` (requires a token too)
2. **Stdio Transport** (for local agents, Claude Desktop, Cursor, and Antigravity):
   - Run: `npm run mcp` (or `node server/src/mcp/cli.js`). Runs on the operator's machine and acts as admin of the default organisation; it does not use Tunnus.

### ImageHost MCP Support

Tavaranpaikka seamlessly integrates with **ImageHost MCP** (and any HTTP/HTTPS photo source). AI agents can obtain a presigned download URL from ImageHost MCP (via `get_image_download_url`) and pass it directly to Tavaranpaikka tools:
- `tavaranpaikka_create_item`: Accepts `photoUrl` to download and attach an initial photo.
- `tavaranpaikka_add_item_photo`: Takes `itemId` and `photoUrl` to download and attach gallery photos.
- `tavaranpaikka_create_storage`: Accepts `photoUrl` to set the storage photo/map.
- `tavaranpaikka_add_storage_photo`: Takes `storageId` and `photoUrl`.

Tavaranpaikka downloads the image directly, strips EXIF data, normalizes orientation, optimizes it into WebP with Sharp, stores it in object storage, and links it to the item or storage.

### MCP Tools

- Storages: `tavaranpaikka_list_storages`, `tavaranpaikka_get_storage`, `tavaranpaikka_create_storage`, `tavaranpaikka_record_inspection`, `tavaranpaikka_add_storage_photo`
- Places: `tavaranpaikka_list_places`, `tavaranpaikka_get_place`, `tavaranpaikka_create_place`
- Items: `tavaranpaikka_list_items`, `tavaranpaikka_get_item`, `tavaranpaikka_create_item`, `tavaranpaikka_update_item`, `tavaranpaikka_move_item`, `tavaranpaikka_add_item_photo`
- Codes: `tavaranpaikka_resolve_code`, `tavaranpaikka_issue_code`
- Reports: `tavaranpaikka_list_reports`, `tavaranpaikka_create_report`

`tavaranpaikka_create_storage` takes `responsiblePerson: "self"` for the signed-in user; names and emails of responsible people and reporter names are set in the app.

### MCP Resources

- `tavara://storages`: Overview of all storages in the tenant.
- `tavara://storages/{storageId}`: Detailed storage layout, photos, and places.
- `tavara://items/{itemId}`: Item details, photos, and active QR code.
- `tavara://codes/{code}`: Resolved target for a QR code.

## Docker & CI/CD

- **Container (`Dockerfile`):** Multi-stage `node:24-slim` build that builds `client/dist`, installs production server dependencies (`npm ci --omit=dev`), runs as non-root `node` user on port `3000`, and defines a `HEALTHCHECK` against `/health`.
- **CI (`.github/workflows/ci.yml`):** Runs on `push` to `main` and `pull_request` on `ubuntu-latest` with Node 24 (`typecheck`, `lint`, `test:server`, `test:client`, `build`) plus a `docker build -t tavaranpaikka:ci .` verification job.
- **Image Publish (`.github/workflows/publish-image.yml`):** Runs on `v*` tags or `workflow_dispatch` (optional `tag` input, defaulting to `edge`), pushing to `ghcr.io/<github.repository>` with semver / `sha-` / manual tags, provenance, and SBOM.
