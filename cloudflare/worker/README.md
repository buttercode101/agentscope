# Cloudflare hosted evidence service

This is the hosted companion to AgentScope's local-first CLI. It accepts explicitly submitted agent events and portable Habitat proof bundles. It does not execute agents, access local files, or claim that a recorded event is externally true.

## Boundaries

- Each enrolled device receives a tenant and a one-time random bearer token. Tokens are stored as SHA-256 hashes in D1.
- Every read and write is scoped to the authenticated device and tenant.
- Enrollment is operator-controlled by the `ENROLLMENT_SECRET` Worker secret. Keep this secret out of browser code and client repositories.
- Events are append-only and idempotent by device/event ID. Supported event types are allow-listed.
- Proof bundles are content-addressed, stored in R2, and checked against their recorded SHA-256 digest when downloaded.
- Browser origins are denied unless listed in `ALLOWED_ORIGINS`. Native/local clients do not need CORS.
- The service has no UI login, team sharing, billing, retention controls, token revocation UI, or hosted agent execution yet. Do not market those as available.

## Provision

1. Create a dedicated D1 database named `agentscope-evidence`.
2. Create a dedicated R2 bucket named `agentscope-proof-bundles`.
3. Replace the D1 placeholder in `wrangler.toml` with the new database ID.
4. Run `npx wrangler d1 migrations apply agentscope-evidence --remote`.
5. Set the operator-only secret: `npx wrangler secret put ENROLLMENT_SECRET`.
6. Set `ALLOWED_ORIGINS` to the exact HTTPS origin(s) of the product UI; leave empty until a UI is deployed.
7. Deploy with `npx wrangler deploy`.

Never reuse another project's D1 database or R2 bucket. Never commit a real enrollment secret.

## API

- `GET /healthz` — service liveness only; does not imply dependencies are healthy.
- `POST /v1/devices/enroll` — operator enrollment using `X-Enrollment-Secret`; body: optional `{"label":"My agent host"}`. Returns a one-time bearer token.
- `POST /v1/events` — authenticated event ingest; max 64 KiB.
- `GET /v1/events?limit=50&before=<ISO timestamp>` — authenticated device-scoped event history.
- `POST /v1/proofs` — authenticated JSON proof upload; max 2 MiB.
- `GET /v1/proofs` — authenticated device-scoped proof metadata list.
- `GET /v1/proofs/<proof_id>` — authenticated proof download with digest verification.

The workspace is served at `/`. It supports same-origin device enrollment, existing-token connection, event filtering, proof upload, and verified proof download. The operator enrollment secret is entered only for the enrollment request and is never stored in browser storage.

All API responses are JSON except proof downloads. Errors are structured and never include internal exception details.
