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


def _endpoint(endpoint: str | None) -> str:
    base = (endpoint or os.environ.get("AGENTSCOPE_CLOUD_URL") or DEFAULT_ENDPOINT).rstrip("/")
    if not base.startswith("https://"):
        raise CloudError("Cloud endpoint must use HTTPS.")
    return base


def _credentials(endpoint: str | None, token: str | None) -> tuple[str, str]:
    base = _endpoint(endpoint)
    access = token or os.environ.get("AGENTSCOPE_DEVICE_TOKEN", "")
    if len(access) != 64 or any(c not in "0123456789abcdef" for c in access):
        raise CloudError("Set AGENTSCOPE_DEVICE_TOKEN to the 64-character device token from your AgentScope workspace.")
    return base, access


def _owner_credentials(endpoint: str | None, owner_token: str | None) -> tuple[str, str]:
    base = _endpoint(endpoint)
    owner = owner_token or os.environ.get("AGENTSCOPE_OWNER_TOKEN", "")
    if len(owner) != 64 or any(c not in "0123456789abcdef" for c in owner):
        raise CloudError("Set AGENTSCOPE_OWNER_TOKEN to the 64-character workspace owner credential.")
    return base, owner


def _workspace_id(value: str) -> str:
    if len(value) != 35 or not value.startswith("tn_") or any(c not in "0123456789abcdef" for c in value[3:]):
        raise CloudError("Workspace ID must use the tn_ prefix and 32 lowercase hexadecimal characters.")
    return value


def _request(base: str, token: str | None, path: str, body: bytes = b"", content_type: str = "application/json",
             method: str = "POST", extra_headers: dict[str, str] | None = None) -> dict:
    headers = {"Content-Type": content_type}
    if token:
        headers["Authorization"] = "Bearer " + token
    if extra_headers:
        headers.update(extra_headers)
    request = urllib.request.Request(
        base + path,
        data=body if method != "GET" else None,
        headers=headers,
        method=method,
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


def list_devices(workspace_id: str, endpoint: str | None = None, owner_token: str | None = None) -> dict:
    base, owner = _owner_credentials(endpoint, owner_token)
    workspace = _workspace_id(workspace_id)
    return _request(base, None, f"/v1/workspaces/{workspace}/devices", method="GET",
                    extra_headers={"X-Workspace-Owner": owner})


def revoke_device(workspace_id: str, device_id: str, endpoint: str | None = None,
                  owner_token: str | None = None) -> dict:
    base, owner = _owner_credentials(endpoint, owner_token)
    workspace = _workspace_id(workspace_id)
    if len(device_id) != 35 or not device_id.startswith("dv_") or any(c not in "0123456789abcdef" for c in device_id[3:]):
        raise CloudError("Device ID must use the dv_ prefix and 32 lowercase hexadecimal characters.")
    return _request(base, None, f"/v1/workspaces/{workspace}/devices/{device_id}/revoke",
                    extra_headers={"X-Workspace-Owner": owner})


def rotate_owner_credential(workspace_id: str, endpoint: str | None = None,
                            owner_token: str | None = None) -> dict:
    base, owner = _owner_credentials(endpoint, owner_token)
    workspace = _workspace_id(workspace_id)
    return _request(base, None, f"/v1/workspaces/{workspace}/owner/rotate",
                    extra_headers={"X-Workspace-Owner": owner})


def claim_legacy_workspace(workspace_id: str, endpoint: str | None = None, token: str | None = None,
                           operator_secret: str | None = None) -> dict:
    base, access = _credentials(endpoint, token)
    workspace = _workspace_id(workspace_id)
    secret = operator_secret or os.environ.get("AGENTSCOPE_ENROLLMENT_SECRET", "")
    if not secret:
        raise CloudError("Set AGENTSCOPE_ENROLLMENT_SECRET to the operator-only recovery secret.")
    return _request(base, access, f"/v1/workspaces/{workspace}/claim",
                    extra_headers={"X-Enrollment-Secret": secret})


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
    devices = sub.add_parser("list-devices", help="list devices in a workspace using its owner credential")
    devices.add_argument("--workspace", required=True)
    devices.add_argument("--endpoint")
    devices.add_argument("--owner-token")
    revoke = sub.add_parser("revoke-device", help="revoke a device using the workspace owner credential")
    revoke.add_argument("--workspace", required=True)
    revoke.add_argument("--device", required=True)
    revoke.add_argument("--endpoint")
    revoke.add_argument("--owner-token")
    rotate = sub.add_parser("rotate-owner", help="rotate a workspace owner credential; prints the replacement once")
    rotate.add_argument("--workspace", required=True)
    rotate.add_argument("--endpoint")
    rotate.add_argument("--owner-token")
    claim = sub.add_parser("claim-workspace", help="claim a legacy workspace using a device token and operator secret")
    claim.add_argument("--workspace", required=True)
    claim.add_argument("--endpoint")
    claim.add_argument("--token")
    claim.add_argument("--operator-secret")
    args = parser.parse_args(argv)
    try:
        if args.command == "sync":
            result = sync_events(args.config, args.endpoint, args.token, args.limit, args.dry_run)
            if args.dry_run:
                print(json.dumps({"prepared": result["prepared"], "events": result["events"]}, indent=2))
            else:
                print("Submitted {submitted} events: {accepted} accepted, {duplicates} already present.".format(**result))
        elif args.command == "upload-proof":
            result = upload_proof(args.file, args.endpoint, args.token)
            print("Proof stored: {proof_id} · SHA-256 {sha256}".format(**result))
        elif args.command == "list-devices":
            result = list_devices(args.workspace, args.endpoint, args.owner_token)
            print(json.dumps(result, indent=2))
        elif args.command == "revoke-device":
            result = revoke_device(args.workspace, args.device, args.endpoint, args.owner_token)
            print(json.dumps(result, indent=2))
        elif args.command == "rotate-owner":
            result = rotate_owner_credential(args.workspace, args.endpoint, args.owner_token)
            print("Owner credential rotated. Previous credential is invalid. Save this replacement securely; it is shown only once:")
            print(result.get("owner_token", ""))
        else:
            result = claim_legacy_workspace(args.workspace, args.endpoint, args.token, args.operator_secret)
            print("Legacy workspace claimed. Save this owner credential securely; it is shown only once:")
            print(result.get("owner_token", ""))
        return 0
    except (CloudError, OSError, json.JSONDecodeError, KeyError) as exc:
        print("AgentScope Cloud: " + str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
