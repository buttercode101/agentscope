import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import worker from "../src/index.js";
import { APP_HTML } from "../src/ui.js";

function env() {
  const statements = [];
  const db = {
    prepare(sql) {
      const values = [];
      const statement = {
        bind(...args) { values.push(...args); return statement; },
        async first() {
          if (sql.includes("FROM devices")) return globalThis.__device || null;
          if (sql.includes("FROM proofs")) return globalThis.__proof || null;
          return null;
        },
        async run() { statements.push({ sql, values }); return { success: true }; },
        async all() { return { results: [] }; }
      };
      return statement;
    },
    async batch(items) { return Promise.all(items.map(x => x.run())); }
  };
  const objects = new Map();
  const bucket = {
    async put(key, value, options) { objects.set(key, { value: value.slice ? value.slice(0) : value, options }); },
    async get(key) { const x = objects.get(key); return x ? { arrayBuffer: async () => x.value.slice(0) } : null; }
  };
  return { DB: db, PROOFS: bucket, ENROLLMENT_SECRET: "test-secret", ALLOWED_ORIGINS: "https://app.example.test", objects, statements };
}
const request = (path, init = {}) => new Request("https://api.example.test" + path, init);

function authenticatedEnv() {
  const value = env();
  const token = "b".repeat(64);
  let proofRecord = null;
  let revokedAt = null;
  value.DB.prepare = sql => {
    let args = [];
    return {
      bind(...values) { args = values; return this; },
      async first() {
        if (sql.includes("FROM devices")) return { device_id: "dv_fixture", tenant_id: "tn_fixture", revoked_at: revokedAt };
        if (sql.includes("FROM proofs")) return proofRecord;
        return null;
      },
      async run() {
        value.statements.push({ sql, values: args });
        if (sql.includes("UPDATE devices SET revoked_at")) revokedAt = args[0];
        if (sql.includes("INSERT OR IGNORE INTO proofs")) {
          proofRecord = { object_key: args[3], sha256: args[4], byte_length: args[5], created_at: args[6] };
        }
        return { success: true };
      },
      async all() { value.statements.push({ sql, values: args }); return { results: [] }; }
    };
  };
  return { value, token };
}


describe("AgentScope hosted evidence API", () => {
  it("exposes liveness without leaking configuration", async () => {
    const res = await worker.fetch(request("/healthz"), env());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", service: "agentscope-evidence" });
  });
  it("rejects unapproved browser origins", async () => {
    const res = await worker.fetch(request("/healthz", { headers: { Origin: "https://evil.test" } }), env());
    expect(res.status).toBe(403);
  });
  it("enrolls a device only with the operator secret and returns a one-time token", async () => {
    const fixture = env();
    const res = await worker.fetch(request("/v1/devices/enroll", {
      method: "POST",
      headers: { "x-enrollment-secret": "test-secret", "content-type": "application/json" },
      body: JSON.stringify({ label: "Test device" })
    }), fixture);
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.access_token).toMatch(/^[a-f0-9]{64}$/);
    expect(body.owner_token).toMatch(/^[a-f0-9]{64}$/);
    expect(body.device_id).toMatch(/^dv_/);
    expect(body.tenant_id).toMatch(/^tn_/);
    expect(body.warning).toContain("shown only once");
    expect(fixture.statements.some(x => x.sql.includes("INSERT INTO tenants"))).toBe(true);
  });
  it("enrolls an additional device using its owner credential even without the operator secret", async () => {
    const fixture = env();
    fixture.ENROLLMENT_SECRET = undefined;
    const workspaceId = "tn_" + "a".repeat(32);
    fixture.DB.prepare = sql => {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return sql.includes("FROM tenants") ? { tenant_id: args[0], owner_token_hash: await crypto.subtle.digest("SHA-256", new TextEncoder().encode("c".repeat(64))).then(x => Array.from(new Uint8Array(x), b => b.toString(16).padStart(2, "0")).join("")) } : null; },
        async run() { fixture.statements.push({ sql, values: args }); return { success: true }; },
        async all() { return { results: [] }; }
      };
    };
    const res = await worker.fetch(request("/v1/devices/enroll", {
      method: "POST",
      headers: { "x-workspace-owner": "c".repeat(64), "content-type": "application/json" },
      body: JSON.stringify({ workspace_id: workspaceId, label: "Second device" })
    }), fixture);
    const body = await res.json();
    expect(res.status).toBe(201);
    expect(body.tenant_id).toBe(workspaceId);
    expect(fixture.statements.some(x => x.sql.includes("INSERT INTO devices") && x.values[1] === workspaceId)).toBe(true);
    expect(fixture.statements.some(x => x.sql.includes("INSERT INTO tenants"))).toBe(false);
    expect(body.owner_token).toBeUndefined();
  });
  it("does not allow the global bootstrap secret to enroll into an existing workspace", async () => {
    const fixture = env();
    const workspaceId = "tn_" + "a".repeat(32);
    fixture.DB.prepare = sql => ({ bind() { return this; }, async first() { return sql.includes("FROM tenants") ? { tenant_id: workspaceId, owner_token_hash: "0".repeat(64) } : null; }, async run() { return { success: true }; }, async all() { return { results: [] }; } });
    const res = await worker.fetch(request("/v1/devices/enroll", {
      method: "POST",
      headers: { "x-enrollment-secret": "test-secret", "content-type": "application/json" },
      body: JSON.stringify({ workspace_id: workspaceId })
    }), fixture);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("WORKSPACE_OWNER_REQUIRED");
  });
  it("rejects enrollment into a nonexistent workspace", async () => {
    const fixture = env();
    fixture.DB.prepare = sql => ({ bind() { return this; }, async first() { return null; }, async run() { return { success: true }; }, async all() { return { results: [] }; } });
    const res = await worker.fetch(request("/v1/devices/enroll", {
      method: "POST",
      headers: { "x-enrollment-secret": "test-secret", "content-type": "application/json" },
      body: JSON.stringify({ workspace_id: "tn_" + "f".repeat(32) })
    }), fixture);
    expect(res.status).toBe(404);
    expect((await res.json()).error.code).toBe("WORKSPACE_NOT_FOUND");
  });
  it("rejects invalid operator enrollment secrets", async () => {
    const res = await worker.fetch(request("/v1/devices/enroll", {
      method: "POST",
      headers: { "x-enrollment-secret": "wrong-secret", "content-type": "application/json" },
      body: "{}"
    }), env());
    expect(res.status).toBe(401);
  });
  it("rejects missing device credentials", async () => {
    const res = await worker.fetch(request("/v1/events", { method: "POST", body: "{}" }), env());
    expect(res.status).toBe(401);
  });
  it("allows a device to revoke its own credential and scopes the update", async () => {
    const fixture = authenticatedEnv();
    const res = await worker.fetch(request("/v1/devices/revoke", {
      method: "POST",
      headers: { Authorization: "Bearer " + fixture.token }
    }), fixture.value);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.revoked).toBe(true);
    expect(body.device_id).toBe("dv_fixture");
    expect(fixture.value.statements.some(x =>
      x.sql.includes("UPDATE devices SET revoked_at") &&
      x.values[1] === "dv_fixture" && x.values[2] === "tn_fixture"
    )).toBe(true);
    const afterRevoke = await worker.fetch(request("/v1/events", {
      headers: { Authorization: "Bearer " + fixture.token }
    }), fixture.value);
    expect(afterRevoke.status).toBe(401);
  });
  it("lists events and proofs across devices within the authenticated workspace only", async () => {
    const fixture = authenticatedEnv();
    const headers = { Authorization: "Bearer " + fixture.token };
    const events = await worker.fetch(request("/v1/events", { headers }), fixture.value);
    const proofs = await worker.fetch(request("/v1/proofs", { headers }), fixture.value);
    expect(events.status).toBe(200);
    expect(proofs.status).toBe(200);
    const eventQuery = fixture.value.statements.find(x => x.sql.includes("FROM events"));
    const proofQuery = fixture.value.statements.find(x => x.sql.includes("FROM proofs"));
    expect(eventQuery.sql).not.toContain("device_id = ?");
    expect(eventQuery.values[0]).toBe("tn_fixture");
    expect(proofQuery.sql).not.toContain("device_id = ?");
    expect(proofQuery.values).toEqual(["tn_fixture"]);
  });
  it("requires both operator authorization and an active same-workspace device to claim a legacy workspace", async () => {
    const fixture = env();
    const workspaceId = "tn_" + "a".repeat(32);
    const deviceToken = "d".repeat(64);
    const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), b => b.toString(16).padStart(2, "0")).join("");
    fixture.DB.prepare = sql => {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() {
          if (sql.includes("FROM devices")) return { device_id: "dv_legacy", tenant_id: workspaceId, revoked_at: null };
          if (sql.includes("FROM tenants")) return { tenant_id: workspaceId, owner_token_hash: null };
          return null;
        },
        async run() { fixture.statements.push({ sql, values: args }); return { success: true, meta: { changes: 1 } }; },
        async all() { return { results: [] }; }
      };
    };
    const denied = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/claim", {
      method: "POST", headers: { Authorization: "Bearer " + deviceToken }
    }), fixture);
    expect(denied.status).toBe(401);
    const claimed = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/claim", {
      method: "POST", headers: { Authorization: "Bearer " + deviceToken, "x-enrollment-secret": "test-secret" }
    }), fixture);
    const body = await claimed.json();
    expect(claimed.status).toBe(200);
    expect(body.owner_token).toMatch(/^[a-f0-9]{64}$/);
    const update = fixture.statements.find(x => x.sql.includes("UPDATE tenants SET owner_token_hash"));
    expect(update.values[0]).toBe(await digest(body.owner_token));
    expect(update.values[1]).toBe(workspaceId);
  });
  it("fails closed if the legacy owner claim update does not confirm exactly one row", async () => {
    const fixture = env();
    const workspaceId = "tn_" + "a".repeat(32);
    fixture.DB.prepare = sql => ({
      bind() { return this; },
      async first() {
        if (sql.includes("FROM devices")) return { device_id: "dv_legacy", tenant_id: workspaceId, revoked_at: null };
        if (sql.includes("FROM tenants")) return { tenant_id: workspaceId, owner_token_hash: null };
        return null;
      },
      async run() { return { success: true, meta: { changes: 0 } }; },
      async all() { return { results: [] }; }
    });
    const res = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/claim", {
      method: "POST", headers: { Authorization: "Bearer " + "d".repeat(64), "x-enrollment-secret": "test-secret" }
    }), fixture);
    expect(res.status).toBe(409);
    expect((await res.json()).owner_token).toBeUndefined();
  });
  it("rotates a workspace owner credential and invalidates the previous hash", async () => {
    const fixture = env();
    const workspaceId = "tn_" + "a".repeat(32);
    const owner = "c".repeat(64);
    const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), b => b.toString(16).padStart(2, "0")).join("");
    let storedHash = await digest(owner);
    let update;
    fixture.DB.prepare = sql => {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return sql.includes("FROM tenants") ? { owner_token_hash: storedHash } : null; },
        async run() {
          if (sql.includes("UPDATE tenants SET owner_token_hash")) {
            update = { sql, args };
            storedHash = args[0];
          }
          return { success: true, meta: { changes: 1 } };
        },
        async all() { return { results: [{ device_id: "dv_fixture", label: "Host", revoked_at: null }] }; }
      };
    };
    const denied = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/owner/rotate", {
      method: "POST", headers: { "x-workspace-owner": "d".repeat(64) }
    }), fixture);
    expect(denied.status).toBe(401);
    expect(update).toBeUndefined();

    const rotated = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/owner/rotate", {
      method: "POST", headers: { "x-workspace-owner": owner }
    }), fixture);
    const body = await rotated.json();
    expect(rotated.status).toBe(200);
    expect(body.owner_token).toMatch(/^[a-f0-9]{64}$/);
    expect(body.owner_token).not.toBe(owner);
    expect(body.warning).toContain("previous owner credential is now invalid");
    expect(update.sql).toContain("WHERE tenant_id = ? AND owner_token_hash = ?");
    expect(update.args).toEqual([await digest(body.owner_token), workspaceId, await digest(owner)]);
    const oldCredential = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/devices", {
      headers: { "x-workspace-owner": owner }
    }), fixture);
    const replacementCredential = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/devices", {
      headers: { "x-workspace-owner": body.owner_token }
    }), fixture);
    expect(oldCredential.status).toBe(401);
    expect(replacementCredential.status).toBe(200);
  });
  it("does not issue a replacement owner credential when rotation loses a race", async () => {
    const fixture = env();
    const workspaceId = "tn_" + "a".repeat(32);
    const owner = "c".repeat(64);
    const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), b => b.toString(16).padStart(2, "0")).join("");
    fixture.DB.prepare = sql => ({
      bind() { return this; },
      async first() { return sql.includes("FROM tenants") ? { owner_token_hash: await digest(owner) } : null; },
      async run() { return { success: true, meta: { changes: 0 } }; },
      async all() { return { results: [] }; }
    });
    const res = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/owner/rotate", {
      method: "POST", headers: { "x-workspace-owner": owner }
    }), fixture);
    expect(res.status).toBe(409);
    expect((await res.json()).owner_token).toBeUndefined();
  });
  it("requires the workspace owner credential to list devices", async () => {
    const fixture = env();
    const workspaceId = "tn_" + "a".repeat(32);
    const owner = "c".repeat(64);
    const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), b => b.toString(16).padStart(2, "0")).join("");
    fixture.DB.prepare = sql => ({
      bind() { return this; },
      async first() { return { owner_token_hash: await digest(owner) }; },
      async run() { return { success: true, meta: { changes: 1 } }; },
      async all() { return { results: [{ device_id: "dv_1", label: "Host", revoked_at: null }] }; }
    });
    const denied = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/devices"), fixture);
    expect(denied.status).toBe(401);
    const allowed = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/devices", {
      headers: { "x-workspace-owner": owner }
    }), fixture);
    expect(allowed.status).toBe(200);
    expect((await allowed.json()).devices).toHaveLength(1);
  });
  it("does not let an owner revoke a device outside the addressed workspace", async () => {
    const fixture = env();
    const workspaceId = "tn_" + "a".repeat(32);
    const otherDeviceId = "dv_" + "b".repeat(32);
    const owner = "c".repeat(64);
    const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), b => b.toString(16).padStart(2, "0")).join("");
    let scopedLookup;
    fixture.DB.prepare = sql => ({
      bind(...args) { if (sql.includes("FROM tenants")) this.tenant = args[0]; if (sql.includes("FROM devices")) scopedLookup = args; return this; },
      async first() {
        if (sql.includes("FROM tenants")) return { owner_token_hash: await digest(owner) };
        if (sql.includes("FROM devices")) return null;
        return null;
      },
      async run() { return { success: true, meta: { changes: 1 } }; },
      async all() { return { results: [] }; }
    });
    const deviceCredentialAttempt = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/devices/" + otherDeviceId + "/revoke", {
      method: "POST", headers: { Authorization: "Bearer " + "d".repeat(64) }
    }), fixture);
    expect(deviceCredentialAttempt.status).toBe(401);
    const res = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/devices/" + otherDeviceId + "/revoke", {
      method: "POST", headers: { "x-workspace-owner": owner }
    }), fixture);
    expect(res.status).toBe(404);
    expect(scopedLookup).toEqual([otherDeviceId, workspaceId]);
    expect(fixture.statements.some(x => x.sql.includes("UPDATE devices SET revoked_at"))).toBe(false);
  });
  it("lets the authenticated owner revoke an active device within the same workspace", async () => {
    const fixture = env();
    const workspaceId = "tn_" + "a".repeat(32);
    const deviceId = "dv_" + "b".repeat(32);
    const owner = "c".repeat(64);
    const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))), b => b.toString(16).padStart(2, "0")).join("");
    const statements = [];
    fixture.DB.prepare = sql => {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() {
          if (sql.includes("FROM tenants")) return { owner_token_hash: await digest(owner) };
          if (sql.includes("FROM devices")) return { device_id: deviceId, revoked_at: null };
          return null;
        },
        async run() { statements.push({ sql, args }); return { success: true, meta: { changes: 1 } }; },
        async all() { return { results: [] }; }
      };
    };
    const res = await worker.fetch(request("/v1/workspaces/" + workspaceId + "/devices/" + deviceId + "/revoke", {
      method: "POST", headers: { "x-workspace-owner": owner }
    }), fixture);
    expect(res.status).toBe(200);
    expect((await res.json()).revoked).toBe(true);
    expect(statements.some(x => x.sql.includes("UPDATE devices SET revoked_at") && x.args[1] === deviceId && x.args[2] === workspaceId)).toBe(true);
  });
  it("rejects an incorrect workspace owner credential", async () => {
    const fixture = env();
    fixture.DB.prepare = sql => ({
      bind() { return this; },
      async first() { return { owner_token_hash: "f".repeat(64) }; },
      async all() { return { results: [] }; }
    });
    const res = await worker.fetch(request("/v1/workspaces/" + "tn_" + "a".repeat(32) + "/devices", {
      headers: { "x-workspace-owner": "c".repeat(64) }
    }), fixture);
    expect(res.status).toBe(401);
  });
  it("renders owner credential capture and workspace device management without persisting owner secrets", () => {
    expect(APP_HTML).toContain('id="ownerCredential"');
    expect(APP_HTML).toContain('id="issuedOwnerToken"');
    expect(APP_HTML).toContain('id="manageDevices"');
    expect(APP_HTML).toContain('id="ownerSection"');
    expect(APP_HTML).toContain('id="rotateOwner"');
    expect(APP_HTML).toContain('/owner/rotate');
    expect(APP_HTML).toContain('id="rotatedOwnerToken"');
    expect(APP_HTML).toContain('X-Workspace-Owner');
    expect(APP_HTML).not.toContain('sessionStorage.setItem("agentscope_owner_token"');
    expect(APP_HTML).not.toContain('localStorage.setItem("agentscope_owner_token"');
  });
  it("keeps the browser acceptance HTML byte-for-byte synchronized with the hosted UI", async () => {
    const publicHtml = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
    expect(publicHtml).toBe(APP_HTML);
  });
  it("rejects unsupported methods", async () => {
    const res = await worker.fetch(request("/v1/events", { method: "DELETE" }), env());
    expect(res.status).toBe(405);
  });
  it("accepts an authenticated event with a stable event identifier", async () => {
    const fixture = authenticatedEnv();
    const res = await worker.fetch(request("/v1/events", {
      method: "POST",
      headers: { Authorization: "Bearer " + fixture.token, "content-type": "application/json" },
      body: JSON.stringify({ event_id: "run:abc123", source_id: "job-7", type: "agent.run.failed", occurred_at: "2026-12-05T08:00:00Z", payload: { reason: "timeout" } })
    }), fixture.value);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ accepted: true, event_id: "run:abc123" });
    expect(fixture.value.statements.some(x => x.sql.includes("INSERT INTO events"))).toBe(true);
  });
  it("rejects oversized event bodies before parsing", async () => {
    const fixture = authenticatedEnv();
    const res = await worker.fetch(request("/v1/events", {
      method: "POST",
      headers: { Authorization: "Bearer " + fixture.token, "content-type": "application/json", "content-length": "65537" },
      body: "{}"
    }), fixture.value);
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("EVENT_TOO_LARGE");
  });
  it("rejects oversized proof bodies before buffering", async () => {
    const fixture = authenticatedEnv();
    const res = await worker.fetch(request("/v1/proofs", {
      method: "POST",
      headers: { Authorization: "Bearer " + fixture.token, "content-type": "application/json", "content-length": "2097153" },
      body: "{}"
    }), fixture.value);
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("PROOF_TOO_LARGE");
  });
  it("stores and verifies a proof bundle end to end", async () => {
    const fixture = authenticatedEnv();
    const proof = JSON.stringify({ schema: "habitat-proof-v1", claim: "sample only", evidence: [] });
    const uploaded = await worker.fetch(request("/v1/proofs", {
      method: "POST",
      headers: { Authorization: "Bearer " + fixture.token, "content-type": "application/json" },
      body: proof
    }), fixture.value);
    expect(uploaded.status).toBe(201);
    const metadata = await uploaded.json();
    const downloaded = await worker.fetch(request("/v1/proofs/" + metadata.proof_id, {
      headers: { Authorization: "Bearer " + fixture.token }
    }), fixture.value);
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe(proof);
    expect(downloaded.headers.get("x-content-sha256")).toBe(metadata.sha256);
  });
  it("does not expose stack traces on unexpected failures", async () => {
    const broken = { ...env(), DB: { prepare() { throw new Error("private sql detail"); } } };
    const res = await worker.fetch(request("/v1/events", { headers: { Authorization: "Bearer " + "a".repeat(64) } }), broken);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("private sql detail");
  });
});
