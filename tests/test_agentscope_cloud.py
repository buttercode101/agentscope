import json
import sqlite3
from pathlib import Path

from agentscope_cloud import CloudError, load_execution_events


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
