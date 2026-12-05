# Cloudflare hosted evidence service

See [DEPLOYMENT.md](./DEPLOYMENT.md) for the current production migration state, staged Worker version, release gate, and rollback procedure.

This is the hosted companion to AgentScope's local-first CLI. It accepts explicitly submitted agent events and portable Habitat proof bundles. It does not execute agents, access local files, or claim that a recorded event is externally true.

## Boundaries

- Each enrolled device receives a one-time random bearer token. Device tokens are stored as SHA-256 hashes in D1.
- A new workspace also receives a separate one-time owner credential; only its SHA-256 hash is stored in D1. The owner credential is not a device token.
- Every read and write is scoped to the authenticated device and tenant.
- `ENROLLMENT_SECRET` bootstraps new workspaces only. Adding a device to an existing workspace requires its workspace owner credential (`X-Workspace-Owner`). Keep both credentials out of source control.
- Workspace owners can list devices with `GET /v1/workspaces/<workspace_id>/devices`, revoke a device with `POST /v1/workspaces/<workspace_id>/devices/<device_id>/revoke`, and rotate their owner credential with `POST /v1/workspaces/<workspace_id>/owner/rotate`. All three require `X-Workspace-Owner`; rotation invalidates the previous credential and returns a one-time replacement.
- Events are append-only and idempotent by device/event ID. Supported event types are allow-listed.
- Proof bundles are content-addressed, stored in R2, and checked against their recorded SHA-256 digest when downloaded.
- Browser origins are denied unless listed in `ALLOWED_ORIGINS`. Native/local clients do not need CORS.
- The service has no UI login, team invitations, billing, retention controls, or hosted agent execution. Workspace owners can rotate the owner credential; rotation invalidates the previous credential and returns the replacement once. Legacy workspaces can be claimed only through the operator recovery endpoint when an active device credential and the operator secret are both present.

## Provision

1. Create a dedicated D1 database named `agentscope-evidence`.
2. Create a dedicated R2 bucket named `agentscope-proof-bundles`.
3. Replace the D1 placeholder in `wrangler.toml` with the new database ID.
4. Run `npx wrangler d1 migrations apply agentscope-evidence --remote` (this applies the numbered schema migrations, including workspace ownership).
5. Set the operator-only secret: `npx wrangler secret put ENROLLMENT_SECRET`.
6. Set `ALLOWED_ORIGINS` to the exact HTTPS origin(s) of the product UI; leave empty until a UI is deployed.
7. Deploy with `npx wrangler deploy`.

Never reuse another project's D1 database or R2 bucket. Never commit a real enrollment secret.

## API

- `GET /healthz` — service liveness only; does not imply dependencies are healthy.
- `POST /v1/devices/enroll` — operator enrollment using `X-Enrollment-Secret`; body: optional `{"label":"My agent host"}`. Returns a one-time device bearer token and, for a newly created workspace, a one-time workspace owner credential.
- `POST /v1/events` — authenticated event ingest; max 64 KiB.
- `GET /v1/events?limit=50&before=<ISO timestamp>` — authenticated device-scoped event history.
- `POST /v1/proofs` — authenticated JSON proof upload; max 2 MiB.
- `GET /v1/proofs` — authenticated device-scoped proof metadata list.
- `GET /v1/proofs/<proof_id>` — authenticated proof download with digest verification.

The workspace is served at `/`. It supports same-origin device-token connection, event filtering, proof upload, verified proof download, and owner-managed device access. New workspace enrollment returns a one-time owner credential in addition to the device token; the UI offers a separate copy action and keeps the owner credential in tab memory only. Existing workspace enrollment requires the owner credential and workspace ID; the global operator secret cannot add devices to an already-owned workspace. The **Workspace devices** panel lists devices, allows owner-authorized revocation, and supports one-time owner credential rotation. A rotated credential replaces the old one immediately and is held in tab memory only. The legacy recovery operation is `POST /v1/workspaces/<workspace_id>/claim` with both `Authorization: Bearer <active-device-token>` and `X-Enrollment-Secret`; it must be performed only by a trusted operator through a secure client, never by embedding the operator secret in the customer-facing browser UI. It returns a one-time owner credential only if the conditional database update confirms exactly one row was claimed.

All API responses are JSON except proof downloads. Errors are structured and never include internal exception details.
