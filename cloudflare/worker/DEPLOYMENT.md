# Cloudflare Worker deployment and recovery

This document records the production state for the AgentScope evidence Worker and the safe release sequence for workspace ownership.

## Current production state

- Worker: `agentscope-evidence-api`
- D1 database: `agentscope-evidence` (`046f5da5-9010-4987-b469-483da8833faa`)
- R2 bucket: `agentscope-proof-bundles`
- Active production version before the ownership release: `efc5a354-9ae6-4b07-9206-d1e3496bb8c0` (version 16)
- Ownership candidate uploaded but **not deployed**: `78e90043-6ab7-4d79-861a-dfeb8b2212bf` (version 17)
- Ownership source revision used for the upload: `da01ea305c0e3eaabdf132ecd9d2c84c38219ebd`
- Worker preview URLs are disabled. Uploading a version does not route production traffic to it.

Version 17 was uploaded with the existing D1 and R2 bindings, the `ALLOWED_ORIGINS` setting, and the existing `ENROLLMENT_SECRET` binding preserved. No secret value is stored in this repository.

## Production D1 migration history

The production database was inspected before changing it. Its tables and indexes matched `0001_initial.sql`, but the Wrangler `d1_migrations` tracking table did not exist because the initial schema had been created before migration tracking was introduced. The database had zero workspaces, devices, events, and proofs.

To reconcile that pre-existing baseline safely:

1. Create the standard Wrangler `d1_migrations` table.
2. Record `0001_initial.sql` as already applied after verifying its schema and indexes.
3. Apply `0002_workspace_ownership.sql`.
4. Verify the `tenants.owner_token_hash` column and the two migration records.

The production database currently records `0001_initial.sql` and `0002_workspace_ownership.sql`. It remains empty. Do not delete or recreate the migration history.

## Release gate

Do **not** deploy version 17 until a real authenticated production round-trip can be executed and verified. The release check must cover:

- Create a temporary workspace and device through the real enrollment endpoint.
- Submit an authenticated event and retrieve it from the workspace timeline.
- Upload a proof bundle, retrieve it, and verify the returned digest.
- Exercise owner-authenticated device listing and revocation.
- Exercise legacy claim only against a deliberately unowned test workspace, using both an active device credential and the operator secret.
- Remove temporary test rows and proof objects, then verify cleanup.

The Worker unit tests and mocked-API browser tests are necessary but are not substitutes for this production check. Do not expose the operator secret in the browser UI, logs, URLs, or this repository.

## Deployment and rollback

Before deployment, verify the exact version ID and its bindings through the Cloudflare API. Deploy version 17 to 100% only after the release gate above is complete. Immediately verify `/healthz` and the authenticated workflow.

If verification fails, route 100% back to version 16 (`efc5a354-9ae6-4b07-9206-d1e3496bb8c0`) using a new Worker deployment. Keep the additive nullable owner column and migration history in place during rollback; the old Worker is compatible with that additive schema change.
