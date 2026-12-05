# Product acceptance — 5 December 2026

This report records verified local and hosted product boundaries. A successful deployment is not treated as proof of end-to-end functionality.

## Product boundary

AgentScope remains local-first. Its CLI reads configured agent sources and generates a standalone dashboard. Habitat is the local evidence and proof runtime. The optional Cloudflare workspace receives only explicit event and proof submissions; it does not execute agents or automatically access local files.

## Verified local workflows

| Check | Result |
|---|---|
| Full Python suite | 167 passed on the latest main commit |
| Existing local browser acceptance | 5 pages × 5 viewport widths; navigation, filters, acknowledgement, clipboard, keyboard and proof-bundle checks passed |
| Live AgentScope Vercel browser acceptance | 3 routes × 8 viewport widths; all HTTP 200, no horizontal overflow |
| Clean local install | Editable install, CLI help and dashboard generation passed on the previous accepted baseline |
| Habitat bridge | Read-only local SQLite fixture verified; source DB SHA-256 unchanged |

## Cloudflare hosted workspace

| Component | Deployed resource |
|---|---|
| Workspace and API | [agentscope-evidence-api.buttercoder-dev.workers.dev](https://agentscope-evidence-api.buttercoder-dev.workers.dev/) |
| Worker deployment | `efc5a3549ae64b079206d1e3496bb8c0` |
| D1 | `agentscope-evidence` — four application tables created |
| R2 | `agentscope-proof-bundles` |
| Enrollment | Operator-only secret stored as a Cloudflare Worker secret |
| Runtime observability | Enabled with 10% head sampling; query strings redacted |

### Hosted acceptance evidence

- Cloudflare Worker source and UI module passed Node syntax checks and **11 Worker tests** in GitHub Actions, including operator-gated enrollment, authenticated event ingestion, proof upload/download digest verification, and streaming body-size rejection.
- The full Python suite, including the new cloud publisher tests and CLI entry-point checks, passed **167 tests** on main.
- Cloudflare worker dependency audit passed with **zero moderate-or-higher advisories** after upgrading and pinning Vitest.
- Existing AgentScope responsive browser acceptance also passed on the same main revision.
- The live production smoke suite passed against the deployed workers.dev URL, including responsive layouts, theme switching, enrollment dialog open/dismiss, mobile navigation, connected-device revocation flow, and zero uncaught browser page errors. The latest enrollment-dialog syntax fix is deployed as `efc5a3549ae64b079206d1e3496bb8c0`; the live production browser acceptance run passed against that deployment.
- Live smoke covered `/healthz`, unauthenticated API rejection, disallowed-origin rejection, page delivery, responsive widths 320, 360, 375, 390, 430, 640, 768, 1024, 1280 and 1440 px, enrollment dialog visibility, light/dark theme switching, mobile dropdown navigation, and zero uncaught browser page errors.
- D1 schema was queried after migration and confirmed to contain `tenants`, `devices`, `events`, and `proofs` plus their indexes.
- The Worker is configured to serve the workspace on its workers.dev subdomain; preview URLs are disabled.

## Security and trust boundaries

- Device bearer tokens are random 256-bit values; only SHA-256 token hashes are stored in D1.
- Event reads/writes and proof reads are scoped to the authenticated device and tenant.
- Events are allow-listed, size-limited and idempotent by device/event ID.
- Proof bundles are content-addressed in R2 and their SHA-256 digest is recomputed before download.
- The local execution publisher opens SQLite in read-only mode and generates stable event IDs.
- A digest establishes byte integrity, not publisher identity or external truth.
- A stored claim verdict is not a fresh independent verification.
- No real autonomous agent run has been represented as live evidence by this release.

## Remaining limitations — do not market as implemented

- The hosted release supports a shared evidence workspace across enrolled devices; it is not yet a full account-based collaboration product. It does not yet include end-user account login, shared workspaces/teams, invitations, billing, usage quotas, retention controls, or owner-managed device administration. A connected device can revoke its own token from the workspace UI or authenticated `POST /v1/devices/revoke`; this is not a substitute for an owner-managed device console.
- There is no remote agent execution or control plane. The hosted UI is a restrained warm-neutral/forest palette with system-aware light/dark modes, responsive navigation, explicit empty states, and no third-party fonts or UI scripts.
- Local execution sync and proof upload are explicit CLI operations; there is no background scheduler or automatic event streaming.
- Live smoke verified public UI, health and security boundaries. Full authenticated live event/proof round-trip acceptance is still pending.
- No Android wrapper/PWA or physical-device acceptance has been delivered.
- The existing public Vercel product/demo surface remains separate from the Cloudflare hosted workspace.

