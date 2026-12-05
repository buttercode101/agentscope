![CI](https://github.com/buttercode101/agentscope/actions/workflows/test.yml/badge.svg)

<div align="center">

# agentscope

**One clean screen for your AI agent crew.**
*Your agents worked all night. Is anything off?*

[Live demo](https://agent-supervision.vercel.app) · [Get started](#quick-start) · [MIT licensed](LICENSE)

> **Deployment note:** local dashboards are generated on-device. The optional Cloudflare workspace receives only events and proof bundles that you explicitly submit; it is not a hosted agent runtime or remote control plane.

> **Latest acceptance:** [current product verification and remaining boundaries](PRODUCT_ACCEPTANCE.md).

</div>

---

A scan-first, supervision-only dashboard for people running multi-tool agent crews (Hermes Agent, cron-driven jobs, scheduled workflows). It renders one self-contained HTML page that answers a single question every morning:

> **"Is anything off?"**

Not an orchestrator. Not distributed tracing. A supervision layer.

## Why

Agent observability platforms (LangSmith, Langfuse, Braintrust) are built for ML engineers reading traces. When your *agent crew* is doing the work — scheduled jobs, campaigns, tool calls around the clock — the human need is different:

- Are my scheduled jobs **actually running**? (Silent config-drift skips and accidentally-disabled jobs are the #1 failure mode in practice.)
- What did my agents **already do**?
- Is anything off?

The interface inverts: fewer buttons, more signal. agentscope has zero controls. It's read-only by design.

## What it caught on day one

Two production jobs had been silently skipping every run for days: their inference config had drifted from the global environment, and the scheduler skipped them "to prevent unintended spend" — with no error surfacing anywhere. The dashboard's first render flagged both as FAIL with the exact fix hint. Fixed in two minutes.

That's the whole thesis: supervision surfaces what logs hide.

## Panels

| Panel | Answers |
|---|---|
| KPI row | Jobs on/total, failed runs 24h, OK runs 24h, active items |
| ⚠ Needs attention | Anomalies ONLY — quiet when healthy. Config-drift skips, auth failures (401/403), repeat failures, disabled jobs |
| Scheduled jobs | Every job with ON/OFF pill and cadence |
| Recent agent actions | Status feed with truncated error reasons |
| Sessions sparkline | Activity per day |

## Quick start

```bash
# auto-detects Hermes Agent layout (~/.hermes/)
python3 generate.py -o dashboard.html

# or point it at your own stack
python3 generate.py --config myconfig.json -o dashboard.html
```

Open `dashboard.html` in any browser. Done.

Requirements: Python 3.11+. The default runtime has no third-party dependencies. Optional Ed25519 proof signing is installed with `pip install 'agentscope[signing]'`.

### Daily digest (optional)

Wire `generate.py` into any scheduler and have its printed summary sent to yourself (WhatsApp/Telegram/email). Example Hermes prompt: *"Run generate.py, turn the output into a <200-word morning digest."*

## Configuration

Copy `config.example.json`:

| Key | Purpose |
|---|---|
| `title`, `footer`, `theme` | Branding; `"dark"` or `"light"` |
| `sources.cron_jobs_glob` | Glob for job-definition JSON files (`name`, `schedule.display`, `enabled`) |
| `sources.executions_db` | SQLite with an `executions` table (`job_id`, `status`, `started_at`, `error`) |
| `sources.sessions_dir` | Directory of session files (activity counted by mtime) |
| `sources.leads_db` + `leads_query` | Optional generic counter: `[total_sql, active_sql]` |
| `session_days`, `max_actions` | Display tuning |
| `group_by` | `"none"` or `"group"` — group jobs by their group/project field |
| `compact` | `true` for compact density |
| `never_run_grace_hours` | Grace period before an explicitly dated, enabled job with no runs is flagged |
| `ack_db` | Optional legacy acknowledgement source, read-only; browser acknowledgements persist in localStorage |
| `sources.mcp_jsonl` | Optional JSONL of MCP/tool calls (`tool`, `ts`, `ok`) → per-tool success panel |

Any source may be `null` to skip it; if a core supervision source is disconnected, its state is shown as **UNKNOWN**, never healthy by default. Job definitions can optionally provide `required: false` for intentionally disabled jobs and `created_at` for reliable never-run detection. Timestamp parsing accepts timezone-aware ISO-8601 values and normalizes them before comparisons. The anomaly logic lives in `anomalies()` — extend the signature list for your own stack's failure modes.

## Habitat evidence runtime (optional)

AgentScope can read an existing local [Habitat](https://github.com/buttercode101/Habitat) database and include its operational evidence summary in the generated dashboard. Habitat supplies the local action ledger, claims, policy gates, and portable proof workflow; AgentScope remains the read-only supervision surface.

Set `sources.habitat_db` in your config to the initialized Habitat SQLite database path. Leave it `null` to keep the existing AgentScope-only mode. The bridge opens the database read-only. Missing or unreadable evidence is shown as **UNKNOWN**, and a failed action-ledger integrity check is surfaced as a failure. Stored claim verdicts are displayed as stored records, not freshly re-verified claims.

See [the integration boundary and validation checklist](docs/INTEGRATION-HABITAT.md).

## Habitat runtime and portable proofs

The integrated Habitat runtime is available through the same installation. It records agent actions, correlates claims to runs, checks the action-ledger hash chain, applies evidence policies, and exports portable proof bundles.

```bash
pip install -e .

# Initialize a local Habitat database
habitat init --config examples/simple.yaml

# Record explicitly labelled sample data
habitat demo

# Create and verify a portable proof for the sample run
habitat prove --run-id run-42 --claim "sample run completed" -o proof.json --card
python tools/verify_proof.py proof.json
```

The demo run is sample data, not a live verification of an external system. A valid proof establishes properties of the recorded evidence bundle; it does not establish external truth by itself. See [the integration architecture and trust boundaries](docs/INTEGRATION-HABITAT.md).

## Hosted evidence workspace (optional)

AgentScope now has an optional Cloudflare-hosted evidence workspace: [Open AgentScope Cloud](https://agentscope-evidence-api.buttercoder-dev.workers.dev/). It accepts explicit device event submissions and Habitat proof bundles; it does not execute agents or silently upload local data.

1. Open the workspace and choose **Connect device → Enroll device**.
2. For a new workspace, enter the operator enrollment secret in the enrollment flow. The API returns a one-time device token and a separate one-time workspace owner credential; store both securely. The operator secret is not saved in browser storage.
3. Install the package and set the device token in the environment:

```bash
pip install -e .
export AGENTSCOPE_CLOUD_URL="https://agentscope-evidence-api.buttercoder-dev.workers.dev"
export AGENTSCOPE_DEVICE_TOKEN="<your-device-token>"

# Preview the latest executions before sending anything
agentscope-cloud sync --config config.example.json --dry-run

# Explicitly publish up to 100 recent execution records
agentscope-cloud sync --config config.example.json --limit 100

# Upload a portable Habitat proof bundle
agentscope-cloud upload-proof proof.json
```

The execution adapter opens SQLite in read-only mode and uses stable event IDs so repeated syncs are idempotent. Proof uploads are limited to 2 MiB and are checked against their SHA-256 digest when downloaded. The client sends a descriptive User-Agent because Cloudflare's [workers.dev Browser Integrity Check](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/#browser-integrity-check-on-workersdev) can reject default Python urllib user agents before a request reaches the Worker. Every device token is tenant-scoped, and events/proofs are visible to devices in that workspace. Adding a device to an existing workspace requires its owner credential (`X-Workspace-Owner`), not the global operator secret. Workspace owners can list devices, revoke devices, and rotate the owner credential; rotation invalidates the previous credential and returns a one-time replacement. A connected device can also revoke itself with `POST /v1/devices/revoke`.

For CLI owner administration, keep the owner credential in an environment variable rather than a command-line argument:

```bash
export AGENTSCOPE_OWNER_TOKEN="<your-workspace-owner-credential>"
agentscope-cloud list-devices --workspace "<workspace-id>"
agentscope-cloud revoke-device --workspace "<workspace-id>" --device "<device-id>"
agentscope-cloud rotate-owner --workspace "<workspace-id>"
```

Legacy workspaces created before owner credentials were introduced require a one-time, operator-assisted claim using both an active device token and the operator secret. For that operation, set `AGENTSCOPE_ENROLLMENT_SECRET` in the trusted operator environment and run `agentscope-cloud claim-workspace --workspace "<workspace-id>"`; the device token is read from `AGENTSCOPE_DEVICE_TOKEN`. Store the returned owner credential securely. Do not place owner or operator credentials in shell history, source control, URLs, or logs.

The service still does not provide end-user accounts, invitations, billing, retention settings, or remote agent execution. Keep the local CLI usable without the hosted service.

## Scope

**In:** supervision of scheduled agent work, anomaly surfacing, one-page scanning.
**Out:** orchestration, deep tracing, multi-user permissions, automatic fixing. This is a supervision layer, not a control plane.

## Product direction

AgentScope stays deliberately focused on supervision rather than becoming an orchestration or tracing platform. The current source model is intentionally file/database based so a generated dashboard can remain self-contained and local.

The next expansion points are additive: more source adapters, richer cost/usage signals, and framework-specific anomaly rule packs. Hosted multi-source operation is deliberately not required for the core product.

## Changelog

### v0.6 — Product surface & reliability pass

- Rebuilt the landing page around the supervision thesis and added a clearly labelled interactive demo.
- Added responsive demo states for desktop and mobile, including 24h/7d activity filtering.
- Fixed the deployed landing screenshot asset path so the preview is served from the Vercel output.
- Hardened SQLite execution parsing when optional columns are absent.
- Corrected success-rate sampling to use the most recent execution rows.
- Corrected failure-streak detection so older failures do not remain flagged after a successful run.
- Added regression tests for core generator behavior.


### v0.5 — Success indicators, sharing, MCP awareness

- **Agent-success indicators**: jobs with 3+ recorded runs show a health chip (e.g. `92% of 12`) — green ≥80%, amber ≥50%, red below
- **Copy status summary**: one click copies a clean text summary (KPIs + anomalies) for pasting into chat/email — a share action, not an operational control
- **MCP / tool-call panel**: point `sources.mcp_jsonl` at a JSONL of tool calls (`{"tool","ts","ok"}`) and get per-tool success rates for the top 8 tools by volume; panel stays hidden when no data

### v0.4 — Multi-source & usability

- **Acknowledge anomalies**: "Got it" button marks an item as seen — it dims locally and stays hidden until it changes (localStorage-persisted view state; the `acks` SQLite table remains authoritative for programmatic use)
- **Job grouping**: set `"group_by": "group"` in config to group jobs by their `group`/`project` field with per-group ON counts
- **Compact density**: set `"compact": true` for tighter rows and panels
- **Group capture**: job definitions may carry `group` or `project` fields

### v0.3 — Core supervision upgrade

- **Smarter Needs Attention**: drift detection via `drift_skip` marker + skip phrasing; per-job failure streaks ("failed 3x in a row — likely broken"); auth failures called out explicitly
- **Human-readable outcomes**: raw errors replaced with short reasons — "Skipped – inference config drifted", "Failed – rate limited", "Failed – credentials rejected", "Completed". Graceful fallback to first sentence when no pattern matches
- **Visual hierarchy**: Needs Attention panel gets accent border + tint when problems exist; slim/quiet "all clear" state when healthy. Better mobile spacing and row padding
- **Relative timestamps**: "2h ago", "yesterday", "3d ago" throughout
- **Time filtering**: Last 24h / Last 7 days view-only chips (client-side, zero operational control)

### v0.2
- Dark + light themes; landing page; README rewrite; marketing screenshot

### v0.1
- Initial release: auto-detect Hermes layout, config-driven sources, anomaly panel

## Development and verification

Check configured inputs before generating a dashboard. This is a read-only diagnostic: it never creates or modifies source databases.

```bash
python3 generate.py --check
# use a custom source map
python3 generate.py --config config.example.json --check
```

A missing configured source is reported as `ERROR` and returns exit code 1; optional sources that are not configured are labelled `NOT SET`. This prevents an incomplete local setup from being mistaken for a healthy supervision scan.

```bash
python3 -m unittest -v test_generate.py
python3 -m http.server 3000 --directory site
```

The HTTP server previews the public product/demo at http://localhost:3000; generated operational dashboards remain local files. Never publish an operational dashboard containing private agent data as a demo asset.

[Fresh repository verification](REPOSITORY-VERIFICATION.md) · [Contributing](CONTRIBUTING.md) · [Security reporting](SECURITY.md)

## License

MIT

### Verification gate

Core generator changes are covered by the repository regression suite in `.github/workflows/test.yml`.
