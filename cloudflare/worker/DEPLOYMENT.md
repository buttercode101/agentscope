# Cloudflare Worker deployment and recovery

This document records the production state for the AgentScope evidence Worker and the safe release sequence for workspace ownership.

## Current production state

- Worker: `agentscope-evidence-api`
- D1 database: `agentscope-evidence` (`046f5da5-9010-4987-b469-483da8833faa`)
- R2 bucket: `agentscope-proof-bundles`
- Active production version before the ownership release: `efc5a354-9ae6-4b07-9206-d1e3496bb8c0` (version 16)
- Earlier ownership candidate (superseded, not deployed): `78e90043-6ab7-4d79-861a-dfeb8b2212bf` (version 17)
- Earlier ownership + owner-rotation candidate (superseded, not deployed): `952c251d-621c-4ab0-b648-054aa56bd2cd` (version 18)
- Current ownership + owner-rotation candidate uploaded but **not deployed**: `b738f402-3826-4f80-afbb-3918aa40a8f2` (version 19)
- Current source revision used for version 19: `04b7e61a7f5ef722a950f7f552093a6599aeccf2`
- Worker preview URLs are disabled. Uploading a version does not route production traffic to it.

Version 19 was uploaded with the existing D1 and R2 bindings, the `ALLOWED_ORIGINS` setting, and the existing `ENROLLMENT_SECRET` binding preserved. Its binding metadata confirms the secret binding exists; no secret value is read or stored in this repository. Versions 17 and 18 are superseded.

## Production D1 migration history

The production database was inspected before changing it. Its tables and indexes matched `0001_initial.sql`, but the Wrangler `d1_migrations` tracking table did not exist because the initial schema had been created before migration tracking was introduced. The database had zero workspaces, devices, events, and proofs.

To reconcile that pre-existing baseline safely:

1. Create the standard Wrangler `d1_migrations` table.
2. Record `0001_initial.sql` as already applied after verifying its schema and indexes.
3. Apply `0002_workspace_ownership.sql`.
4. Verify the `tenants.owner_token_hash` column and the two migration records.

The production database currently records `0001_initial.sql` and `0002_workspace_ownership.sql`. It remains empty. Do not delete or recreate the migration history.

## Latest code validation

The current branch revision `04b7e61a7f5ef722a950f7f552093a6599aeccf2` passed both GitHub Actions workflows. The Worker workflow passed dependency audit (0 vulnerabilities), syntax/type checks, 26 unit tests, and Playwright acceptance for owner device management, credential rotation, one-time credential display, storage non-persistence, disconnect cleanup, mobile navigation, theme switching, and 320/375/768/1120px layouts. The repository workflow passed **173 Python tests** and responsive browser acceptance (5 pages × 5 widths).

A temporary acceptance Worker was created with a test-only bootstrap secret, then disabled and deleted because this environment could not invoke the public Workers URL. It used the production D1/R2 bindings but no request reached it; the production D1 remains empty. No temporary Worker remains.

## Isolated acceptance environment constraint

The Cloudflare account currently has 10 D1 databases, at the account limit, and there is no dedicated AgentScope staging database. A separate D1 could not be provisioned. Cloudflare Version URLs execute an uploaded Worker version against that version's production bindings; they are not isolated test environments. Version URLs therefore remain disabled rather than using production D1/R2 for write tests. Use a Cloudflare Worker Preview with dedicated test bindings when an isolated D1 slot is available.

## Release gate

Do **not** deploy version 19 until a real authenticated production round-trip can be executed and verified. The release check must cover:

- Create a temporary workspace and device through the real enrollment endpoint.
- Submit an authenticated event and retrieve it from the workspace timeline.
- Upload a proof bundle, retrieve it, and verify the returned digest.
- Exercise owner-authenticated device listing and revocation.
- Rotate the workspace owner credential, verify the old credential is rejected, and verify the one-time replacement works.
- Exercise legacy claim only against a deliberately unowned test workspace, using both an active device credential and the operator secret.
- Remove temporary test rows and proof objects, then verify cleanup.

The Worker unit tests and mocked-API browser tests are necessary but are not substitutes for this production check. Do not expose the operator secret in the browser UI, logs, URLs, or this repository.

## Deployment and rollback

Before deployment, verify the exact version ID and its bindings through the Cloudflare API. Deploy version 19 to 100% only after the release gate above is complete. Immediately verify `/healthz` and the authenticated workflow.

If verification fails, route 100% back to version 16 (`efc5a354-9ae6-4b07-9206-d1e3496bb8c0`) using a new Worker deployment. Keep the additive nullable owner column and migration history in place during rollback; the old Worker is compatible with that additive schema change.
