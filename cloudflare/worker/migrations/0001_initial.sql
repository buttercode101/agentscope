PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS tenants (
  tenant_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id),
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_devices_tenant ON devices(tenant_id);

CREATE TABLE IF NOT EXISTS events (
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id),
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  event_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (device_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_events_tenant_received ON events(tenant_id, device_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_tenant_source ON events(tenant_id, source_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS proofs (
  proof_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(tenant_id),
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  object_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proofs_tenant_device ON proofs(tenant_id, device_id, created_at DESC);
