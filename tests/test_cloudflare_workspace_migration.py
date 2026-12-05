from pathlib import Path
import sqlite3


ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "cloudflare" / "worker" / "migrations"


def test_workspace_ownership_migration_preserves_legacy_tenants():
    connection = sqlite3.connect(":memory:")
    connection.execute("PRAGMA foreign_keys = ON")

    connection.executescript((MIGRATIONS / "0001_initial.sql").read_text(encoding="utf-8"))
    connection.execute(
        "INSERT INTO tenants (tenant_id, created_at) VALUES (?, ?)",
        ("tn_legacy", "2026-12-05T00:00:00.000Z"),
    )
    connection.execute(
        "INSERT INTO devices (device_id, tenant_id, token_hash, label, created_at) VALUES (?, ?, ?, ?, ?)",
        ("dv_legacy", "tn_legacy", "a" * 64, "Legacy host", "2026-12-05T00:00:00.000Z"),
    )

    connection.executescript(
        (MIGRATIONS / "0002_workspace_ownership.sql").read_text(encoding="utf-8")
    )

    columns = {
        row[1]
        for row in connection.execute("PRAGMA table_info(tenants)").fetchall()
    }
    assert "owner_token_hash" in columns
    assert connection.execute(
        "SELECT tenant_id, owner_token_hash FROM tenants WHERE tenant_id = ?",
        ("tn_legacy",),
    ).fetchone() == ("tn_legacy", None)
    assert connection.execute(
        "SELECT device_id, tenant_id FROM devices WHERE device_id = ?",
        ("dv_legacy",),
    ).fetchone() == ("dv_legacy", "tn_legacy")

    connection.execute(
        "INSERT INTO tenants (tenant_id, created_at, owner_token_hash) VALUES (?, ?, ?)",
        ("tn_new", "2026-12-05T00:00:00.000Z", "b" * 64),
    )
    assert connection.execute(
        "SELECT owner_token_hash FROM tenants WHERE tenant_id = ?",
        ("tn_new",),
    ).fetchone() == ("b" * 64,)
    assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
    connection.close()
