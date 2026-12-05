import json
import sqlite3
import json
from pathlib import Path

from agentscope_cloud import (
    CloudError,
    claim_legacy_workspace,
    list_devices,
    main,
    load_execution_events,
    revoke_device,
    rotate_owner_credential,
)


def test_execution_sync_is_stable_and_read_only(tmp_path: Path):
    database = tmp_path / "executions.db"
    connection = sqlite3.connect(database)
    connection.execute("CREATE TABLE executions (job_id TEXT, status TEXT, started_at TEXT, error TEXT)")
    connection.executemany(
        "INSERT INTO executions VALUES (?, ?, ?, ?)",
        [
            ("daily", "completed", "2026-12-04T08:00:00Z", None),
            ("hourly", "failed", "2026-12-04T09:00:00Z", "timeout"),
            ("active", "running", "2026-12-04T10:00:00Z", None),
        ],
    )
    connection.commit()
    connection.close()
    before = database.read_bytes()
    first = load_execution_events(database)
    second = load_execution_events(database)
    assert database.read_bytes() == before
    assert [event["event_id"] for event in first] == [event["event_id"] for event in second]
    assert [event["type"] for event in first] == [
        "agent.run.completed", "agent.run.failed", "agent.run.started"
    ]
    assert first[1]["payload"]["error"] == "timeout"


def test_execution_sync_validates_schema(tmp_path: Path):
    database = tmp_path / "broken.db"
    connection = sqlite3.connect(database)
    connection.execute("CREATE TABLE executions (id INTEGER)")
    connection.commit()
    connection.close()
    try:
        load_execution_events(database)
    except CloudError as exc:
        assert "missing required columns" in str(exc)
    else:
        raise AssertionError("invalid execution schema should be rejected")


def test_execution_sync_rejects_missing_table(tmp_path: Path):
    database = tmp_path / "empty.db"
    sqlite3.connect(database).close()
    try:
        load_execution_events(database)
    except CloudError as exc:
        assert "no executions table" in str(exc)
    else:
        raise AssertionError("missing executions table should be rejected")


class FakeResponse:
    def __init__(self, payload: dict):
        self.payload = json.dumps(payload).encode("utf-8")

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def read(self, _limit=-1):
        return self.payload


def test_owner_device_commands_use_owner_header_and_scoped_paths(monkeypatch):
    captured = []
    workspace = "tn_" + "a" * 32
    device = "dv_" + "b" * 32
    owner = "c" * 64

    def fake_urlopen(request, timeout):
        captured.append((request, timeout))
        return FakeResponse({"devices": [{"device_id": device}]})

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    result = list_devices(workspace, "https://cloud.example", owner)
    assert result["devices"][0]["device_id"] == device
    request, timeout = captured[-1]
    headers = {key.lower(): value for key, value in request.header_items()}
    assert request.get_method() == "GET"
    assert request.full_url == f"https://cloud.example/v1/workspaces/{workspace}/devices"
    assert headers["x-workspace-owner"] == owner
    assert headers["user-agent"] == "AgentScope-Cloud/0.1.0 (+https://github.com/buttercode101/agentscope)"
    assert "authorization" not in headers
    assert timeout == 20

    revoke_device(workspace, device, "https://cloud.example", owner)
    request, _ = captured[-1]
    headers = {key.lower(): value for key, value in request.header_items()}
    assert request.get_method() == "POST"
    assert request.full_url.endswith(f"/v1/workspaces/{workspace}/devices/{device}/revoke")
    assert headers["x-workspace-owner"] == owner


def test_owner_rotation_returns_one_time_replacement(monkeypatch):
    workspace = "tn_" + "a" * 32
    owner = "c" * 64
    replacement = "e" * 64
    captured = []

    def fake_urlopen(request, timeout):
        captured.append(request)
        return FakeResponse({"tenant_id": workspace, "owner_token": replacement})

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    result = rotate_owner_credential(workspace, "https://cloud.example", owner)
    assert result["owner_token"] == replacement
    headers = {key.lower(): value for key, value in captured[0].header_items()}
    assert captured[0].get_method() == "POST"
    assert captured[0].full_url.endswith(f"/v1/workspaces/{workspace}/owner/rotate")
    assert headers["x-workspace-owner"] == owner
    assert "authorization" not in headers


def test_legacy_claim_requires_device_and_operator_credentials(monkeypatch):
    workspace = "tn_" + "a" * 32
    device_token = "d" * 64
    operator_secret = "operator-secret"
    captured = []

    def fake_urlopen(request, timeout):
        captured.append(request)
        return FakeResponse({"tenant_id": workspace, "owner_token": "e" * 64})

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    result = claim_legacy_workspace(workspace, "https://cloud.example", device_token, operator_secret)
    assert result["owner_token"] == "e" * 64
    headers = {key.lower(): value for key, value in captured[0].header_items()}
    assert captured[0].get_method() == "POST"
    assert headers["authorization"] == "Bearer " + device_token
    assert headers["x-enrollment-secret"] == operator_secret


def test_owner_cli_credentials_and_ids_fail_closed():
    workspace = "tn_" + "a" * 32
    try:
        list_devices(workspace, "http://cloud.example", "c" * 64)
    except CloudError as exc:
        assert "HTTPS" in str(exc)
    else:
        raise AssertionError("non-HTTPS owner endpoint should be rejected")
    try:
        list_devices("tn_bad", "https://cloud.example", "c" * 64)
    except CloudError as exc:
        assert "Workspace ID" in str(exc)
    else:
        raise AssertionError("malformed workspace ID should be rejected")
    try:
        list_devices(workspace, "https://cloud.example", "")
    except CloudError as exc:
        assert "AGENTSCOPE_OWNER_TOKEN" in str(exc)
    else:
        raise AssertionError("missing owner credential should be rejected")


def test_cli_owner_rotation_reads_secret_from_environment(monkeypatch, capsys):
    workspace = "tn_" + "a" * 32
    owner = "c" * 64
    replacement = "e" * 64
    captured = []
    monkeypatch.setenv("AGENTSCOPE_CLOUD_URL", "https://cloud.example")
    monkeypatch.setenv("AGENTSCOPE_OWNER_TOKEN", owner)

    def fake_urlopen(request, timeout):
        captured.append(request)
        return FakeResponse({"tenant_id": workspace, "owner_token": replacement})

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    assert main(["rotate-owner", "--workspace", workspace]) == 0
    assert replacement in capsys.readouterr().out
    headers = {key.lower(): value for key, value in captured[0].header_items()}
    assert headers["x-workspace-owner"] == owner
    assert captured[0].full_url.endswith(f"/v1/workspaces/{workspace}/owner/rotate")
