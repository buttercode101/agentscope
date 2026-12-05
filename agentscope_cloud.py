"""Optional, explicit uploader for AgentScope event snapshots and Habitat proofs."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sqlite3
import sys
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote


DEFAULT_ENDPOINT = "https://agentscope-evidence-api.buttercoder-dev.workers.dev"


class CloudError(RuntimeError):
    pass


def _credentials(endpoint: str | None, token: str | None) -> tuple[str, str]:
    base = (endpoint or os.environ.get("AGENTSCOPE_CLOUD_URL") or DEFAULT_ENDPOINT).rstrip("/")
    access = token or os.environ.get("AGENTSCOPE_DEVICE_TOKEN", "")
    if not base.startswith("https://"):
        raise CloudError("Cloud endpoint must use HTTPS.")
    if len(access) != 64 or any(c not in "0123456789abcdef" for c in access):
        raise CloudError("Set AGENTSCOPE_DEVICE_TOKEN to the 64-character device token from your AgentScope workspace.")
    return base, access


def _request(base: str, token: str, path: str, body: bytes, content_type: str = "application/json") -> dict:
    request = urllib.request.Request(
        base + path,
        data=body,
        headers={"Authorization": "Bearer " + token, "Content-Type": content_type},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            payload = response.read(2 * 1024 * 1024 + 1)
            if len(payload) > 2 * 1024 * 1024:
                raise CloudError("Cloud response exceeded the 2 MiB safety limit.")
            try:
                return json.loads(payload.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise CloudError("Cloud service returned an invalid response.") from exc
    except urllib.error.HTTPError as exc:
        try:
            detail = json.loads(exc.read(8192).decode("utf-8"))
            message = detail.get("error", {}).get("message", "Request rejected.")
        except Exception:
            message = "Request rejected with HTTP " + str(exc.code) + "."
        raise CloudError(message) from exc
    except urllib.error.URLError as exc:
        raise CloudError("Could not reach the AgentScope cloud service: " + str(exc.reason)) from exc


def load_execution_events(database_path: str | Path, limit: int = 100) -> list[dict]:
    path = Path(database_path).expanduser()
    if not path.is_file():
        raise CloudError("Execution database does not exist: " + str(path))
    if not 1 <= limit <= 100:
        raise CloudError("Limit must be between 1 and 100.")
    uri = "file:" + quote(str(path.resolve()), safe="/") + "?mode=ro"
    try:
        connection = sqlite3.connect(uri, uri=True, timeout=2)
        connection.row_factory = sqlite3.Row
        try:
            tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if "executions" not in tables:
                raise CloudError("Execution database has no executions table.")
            columns = {row[1] for row in connection.execute("PRAGMA table_info(executions)")}
            required = {"job_id", "status", "started_at"}
            if not required.issubset(columns):
                raise CloudError("Execution database is missing required columns: " + ", ".join(sorted(required - columns)))
            error_expr = "error" if "error" in columns else "NULL AS error"
            rows = connection.execute(
                "SELECT job_id, status, started_at, " + error_expr +
                " FROM executions ORDER BY started_at DESC LIMIT ?", (limit,)
            ).fetchall()
        finally:
            connection.close()
    except sqlite3.Error as exc:
        raise CloudError("Could not read execution database: " + str(exc)) from exc

    events = []
    for row in reversed(rows):
        job_id = str(row["job_id"] or "unknown")
        status = str(row["status"] or "unknown").lower()
        started = str(row["started_at"] or "")
        if status in {"failed", "failure", "error"}:
            event_type = "agent.run.failed"
        elif status in {"completed", "complete", "success", "succeeded", "ok"}:
            event_type = "agent.run.completed"
        else:
            event_type = "agent.run.started"
        identity = "\0".join((job_id, status, started))
        event_id = "run:" + hashlib.sha256(identity.encode("utf-8")).hexdigest()[:48]
        payload = {"job_id": job_id, "status": status}
        if row["error"]:
            payload["error"] = str(row["error"])[:2000]
        events.append({
            "event_id": event_id,
            "source_id": job_id[:128],
            "type": event_type,
            "occurred_at": started,
            "payload": payload,
        })
    return events


def sync_events(config_path: str | Path, endpoint: str | None = None, token: str | None = None,
                limit: int = 100, dry_run: bool = False) -> dict:
    config = json.loads(Path(config_path).expanduser().read_text(encoding="utf-8"))
    database = config.get("sources", {}).get("executions_db")
    if not database:
        raise CloudError("config sources.executions_db is not configured.")
    events = load_execution_events(database, limit)
    if dry_run:
        return {"prepared": len(events), "events": events}
    base, access = _credentials(endpoint, token)
    accepted = duplicates = 0
    for event in events:
        result = _request(base, access, "/v1/events", json.dumps(event, separators=(",", ":")).encode("utf-8"))
        if result.get("duplicate"):
            duplicates += 1
        elif result.get("accepted"):
            accepted += 1
        else:
            raise CloudError("Cloud service did not confirm event acceptance.")
    return {"accepted": accepted, "duplicates": duplicates, "submitted": len(events)}


def upload_proof(proof_path: str | Path, endpoint: str | None = None, token: str | None = None) -> dict:
    path = Path(proof_path).expanduser()
    data = path.read_bytes()
    if len(data) > 2 * 1024 * 1024:
        raise CloudError("Proof bundle exceeds the 2 MiB cloud upload limit.")
    try:
        parsed = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise CloudError("Proof file must be valid UTF-8 JSON.") from exc
    if not isinstance(parsed, dict):
        raise CloudError("Proof bundle must be a JSON object.")
    base, access = _credentials(endpoint, token)
    return _request(base, access, "/v1/proofs", data)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="agentscope-cloud", description="Explicitly publish local AgentScope events and Habitat proof bundles.")
    sub = parser.add_subparsers(dest="command", required=True)
    sync = sub.add_parser("sync", help="publish recent executions from a local AgentScope config")
    sync.add_argument("--config", required=True)
    sync.add_argument("--limit", type=int, default=100)
    sync.add_argument("--endpoint")
    sync.add_argument("--token")
    sync.add_argument("--dry-run", action="store_true")
    proof = sub.add_parser("upload-proof", help="upload one portable Habitat proof JSON bundle")
    proof.add_argument("file")
    proof.add_argument("--endpoint")
    proof.add_argument("--token")
    args = parser.parse_args(argv)
    try:
        if args.command == "sync":
            result = sync_events(args.config, args.endpoint, args.token, args.limit, args.dry_run)
            if args.dry_run:
                print(json.dumps({"prepared": result["prepared"], "events": result["events"]}, indent=2))
            else:
                print("Submitted {submitted} events: {accepted} accepted, {duplicates} already present.".format(**result))
        else:
            result = upload_proof(args.file, args.endpoint, args.token)
            print("Proof stored: {proof_id} · SHA-256 {sha256}".format(**result))
        return 0
    except (CloudError, OSError, json.JSONDecodeError, KeyError) as exc:
        print("AgentScope Cloud: " + str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
