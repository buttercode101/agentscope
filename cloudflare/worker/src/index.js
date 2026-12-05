import { APP_HTML } from "./ui.js";
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY" };
const MAX_EVENT_BYTES = 64 * 1024;
const MAX_PROOF_BYTES = 2 * 1024 * 1024;
const EVENT_TYPES = new Set(["agent.run.started", "agent.run.completed", "agent.run.failed", "agent.tool.called", "agent.signal.raised", "agent.signal.resolved", "habitat.claim.recorded", "habitat.proof.created"]);

function response(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });
}
function fail(status, code, message) {
  return response({ error: { code, message } }, status);
}
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(x => x.trim()).filter(Boolean);
  if (!origin || origin === new URL(request.url).origin || allowed.includes(origin)) return origin ? { "access-control-allow-origin": origin, "vary": "Origin", "access-control-allow-headers": "authorization,content-type,x-enrollment-secret,x-workspace-owner", "access-control-allow-methods": "GET,POST,OPTIONS" } : {};
  return null;
}
async function sha256(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
function randomId(prefix) {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return prefix + Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}
function equalSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}
async function readBody(request, limit) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > limit) throw new Error("BODY_TOO_LARGE");
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let total = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error("BODY_TOO_LARGE");
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
async function readJson(request, limit) {
  const bytes = await readBody(request, limit);
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error("INVALID_JSON"); }
}
async function authenticateOwner(request, env, tenantId) {
  const match = /^([a-f0-9]{64})$/.exec(request.headers.get("X-Workspace-Owner") || "");
  if (!match) return false;
  const row = await env.DB.prepare("SELECT owner_token_hash FROM tenants WHERE tenant_id = ?").bind(tenantId).first();
  return Boolean(row?.owner_token_hash && equalSecret(await sha256(match[1]), row.owner_token_hash));
}
async function authenticate(request, env) {
  const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get("Authorization") || "");
  if (!match) return null;
  const tokenHash = await sha256(match[1]);
  return env.DB.prepare("SELECT device_id, tenant_id, revoked_at FROM devices WHERE token_hash = ?").bind(tokenHash).first();
}
async function revokeDevice(env, device) {
  const now = new Date().toISOString();
  await env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE device_id = ? AND tenant_id = ? AND revoked_at IS NULL").bind(now, device.device_id, device.tenant_id).run();
  return response({ revoked: true, device_id: device.device_id, revoked_at: now, note: "This token can no longer access events or proofs. Workspace owner approval is required for replacement enrollment." });
}
async function enroll(request, env) {
  const bootstrapAuthorized = Boolean(env.ENROLLMENT_SECRET) && equalSecret(request.headers.get("X-Enrollment-Secret"), env.ENROLLMENT_SECRET);
  let body;
  try { body = await readJson(request, 4096); }
  catch (error) {
    if (error.message === "BODY_TOO_LARGE") return fail(413, "ENROLLMENT_TOO_LARGE", "Enrollment request is too large.");
    return fail(400, "INVALID_ENROLLMENT", "Provide a valid JSON body and an optional device label of at most 80 characters.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || (body.label !== undefined && (typeof body.label !== "string" || body.label.length > 80)) || (body.workspace_id !== undefined && (typeof body.workspace_id !== "string" || !/^tn_[a-f0-9]{32}$/.test(body.workspace_id)))) return fail(400, "INVALID_ENROLLMENT", "Provide an optional device label and a valid existing workspace ID.");
  let tenantId = body.workspace_id || "";
  let createWorkspace = false;
  let ownerToken = "";
  if (tenantId) {
    const workspace = await env.DB.prepare("SELECT tenant_id, owner_token_hash FROM tenants WHERE tenant_id = ?").bind(tenantId).first();
    if (!workspace) return fail(404, "WORKSPACE_NOT_FOUND", "The requested workspace does not exist.");
    if (!workspace.owner_token_hash || !await authenticateOwner(request, env, tenantId)) return fail(403, "WORKSPACE_OWNER_REQUIRED", "A valid workspace owner credential is required to enroll another device.");
  } else {
    if (!bootstrapAuthorized) return fail(401, "INVALID_ENROLLMENT_SECRET", "Enrollment credentials were not accepted.");
    tenantId = randomId("tn_");
    createWorkspace = true;
    ownerToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
  }
  const deviceId = randomId("dv_");
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
  const now = new Date().toISOString();
  const deviceInsert = env.DB.prepare("INSERT INTO devices (device_id, tenant_id, token_hash, label, created_at) VALUES (?, ?, ?, ?, ?)").bind(deviceId, tenantId, await sha256(token), body.label || "New device", now);
  if (createWorkspace) {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tenants (tenant_id, created_at, owner_token_hash) VALUES (?, ?, ?)").bind(tenantId, now, await sha256(ownerToken)),
      deviceInsert
    ]);
  } else {
    await deviceInsert.run();
  }
  return response({ tenant_id: tenantId, device_id: deviceId, access_token: token, ...(ownerToken ? { owner_token: ownerToken } : {}), created_at: now, warning: "Store these credentials securely. They are shown only once." }, 201);
}
async function claimLegacyWorkspace(request, env, tenantId) {
  if (!env.ENROLLMENT_SECRET || !equalSecret(request.headers.get("X-Enrollment-Secret"), env.ENROLLMENT_SECRET)) return fail(401, "INVALID_ENROLLMENT_SECRET", "Operator recovery authorization was not accepted.");
  const device = await authenticate(request, env);
  if (!device || device.revoked_at || device.tenant_id !== tenantId) return fail(401, "WORKSPACE_DEVICE_REQUIRED", "An active device from this workspace is required.");
  const current = await env.DB.prepare("SELECT owner_token_hash FROM tenants WHERE tenant_id = ?").bind(tenantId).first();
  if (!current) return fail(404, "WORKSPACE_NOT_FOUND", "The requested workspace does not exist.");
  if (current.owner_token_hash) return fail(409, "WORKSPACE_ALREADY_CLAIMED", "This workspace already has an owner credential.");
  const ownerToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
  const result = await env.DB.prepare("UPDATE tenants SET owner_token_hash = ? WHERE tenant_id = ? AND owner_token_hash IS NULL").bind(await sha256(ownerToken), tenantId).run();
  if (!result.success || result.meta?.changes !== 1) return fail(409, "WORKSPACE_ALREADY_CLAIMED", "The workspace could not be claimed; it may already have an owner. No credential was issued.");
  return response({ tenant_id: tenantId, owner_token: ownerToken, warning: "This owner credential is shown once. Store it securely; it cannot be retrieved." });
}
async function rotateOwnerCredential(request, env, tenantId) {
  const match = /^([a-f0-9]{64})$/.exec(request.headers.get("X-Workspace-Owner") || "");
  if (!match) return fail(401, "WORKSPACE_OWNER_UNAUTHORIZED", "A valid workspace owner credential is required.");
  const currentHash = await sha256(match[1]);
  const workspace = await env.DB.prepare("SELECT owner_token_hash FROM tenants WHERE tenant_id = ?").bind(tenantId).first();
  if (!workspace?.owner_token_hash || !equalSecret(currentHash, workspace.owner_token_hash)) {
    return fail(401, "WORKSPACE_OWNER_UNAUTHORIZED", "A valid workspace owner credential is required.");
  }
  const nextToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
  const result = await env.DB.prepare("UPDATE tenants SET owner_token_hash = ? WHERE tenant_id = ? AND owner_token_hash = ?")
    .bind(await sha256(nextToken), tenantId, currentHash).run();
  if (!result.success || result.meta?.changes !== 1) {
    return fail(409, "OWNER_CREDENTIAL_ROTATION_CONFLICT", "The owner credential changed before rotation completed. No new credential was issued.");
  }
  return response({ tenant_id: tenantId, owner_token: nextToken, warning: "The previous owner credential is now invalid. This replacement is shown only once." });
}
async function ownerDevices(request, env, tenantId) {
  if (!await authenticateOwner(request, env, tenantId)) return fail(401, "WORKSPACE_OWNER_UNAUTHORIZED", "A valid workspace owner credential is required.");
  const rows = await env.DB.prepare("SELECT device_id, label, created_at, revoked_at FROM devices WHERE tenant_id = ? ORDER BY created_at DESC").bind(tenantId).all();
  return response({ devices: rows.results || [] });
}
async function ownerRevokeDevice(request, env, tenantId, deviceId) {
  if (!await authenticateOwner(request, env, tenantId)) return fail(401, "WORKSPACE_OWNER_UNAUTHORIZED", "A valid workspace owner credential is required.");
  const device = await env.DB.prepare("SELECT device_id, revoked_at FROM devices WHERE device_id = ? AND tenant_id = ?").bind(deviceId, tenantId).first();
  if (!device) return fail(404, "DEVICE_NOT_FOUND", "No device exists in this workspace.");
  if (device.revoked_at) return response({ revoked: true, device_id: deviceId, already_revoked: true });
  const now = new Date().toISOString();
  await env.DB.prepare("UPDATE devices SET revoked_at = ? WHERE device_id = ? AND tenant_id = ? AND revoked_at IS NULL").bind(now, deviceId, tenantId).run();
  return response({ revoked: true, device_id: deviceId, revoked_at: now });
}
async function ingestEvent(request, env, device) {
  let body;
  try { body = await readJson(request, MAX_EVENT_BYTES); }
  catch (error) {
    if (error.message === "BODY_TOO_LARGE") return fail(413, "EVENT_TOO_LARGE", "Events are limited to 64 KiB.");
    return fail(400, "INVALID_EVENT", "Expected a valid JSON event object within 64 KiB.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "INVALID_EVENT", "Expected a JSON event object within 64 KiB.");
  if (typeof body.event_id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(body.event_id)) return fail(400, "INVALID_EVENT_ID", "event_id must be 1–128 safe characters.");
  if (!EVENT_TYPES.has(body.type)) return fail(400, "UNSUPPORTED_EVENT_TYPE", "This event type is not supported.");
  if (typeof body.source_id !== "string" || body.source_id.length < 1 || body.source_id.length > 128) return fail(400, "INVALID_SOURCE_ID", "source_id is required and must be at most 128 characters.");
  const occurredAt = body.occurred_at || new Date().toISOString();
  if (typeof occurredAt !== "string" || !Number.isFinite(Date.parse(occurredAt))) return fail(400, "INVALID_TIMESTAMP", "occurred_at must be a valid ISO date.");
  const payload = body.payload === undefined ? {} : body.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return fail(400, "INVALID_PAYLOAD", "payload must be a JSON object.");
  const encoded = JSON.stringify(payload);
  const now = new Date().toISOString();
  try {
    await env.DB.prepare("INSERT INTO events (tenant_id, device_id, event_id, source_id, event_type, occurred_at, received_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(device.tenant_id, device.device_id, body.event_id, body.source_id, body.type, new Date(occurredAt).toISOString(), now, encoded).run();
    return response({ accepted: true, event_id: body.event_id, received_at: now }, 202);
  } catch (e) {
    if (String(e).toLowerCase().includes("unique")) return response({ accepted: true, duplicate: true, event_id: body.event_id }, 200);
    throw e;
  }
}
async function listEvents(request, env, device) {
  const url = new URL(request.url);
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 50)));
  const before = url.searchParams.get("before");
  const rows = await env.DB.prepare("SELECT event_id, source_id, event_type, occurred_at, received_at, payload_json FROM events WHERE tenant_id = ? AND (? IS NULL OR received_at < ?) ORDER BY received_at DESC LIMIT ?").bind(device.tenant_id, before, before, limit).all();
  return response({ events: (rows.results || []).map(row => ({ ...row, payload: JSON.parse(row.payload_json), payload_json: undefined })), limit });
}
async function createProof(request, env, device) {
  let bytes;
  try { bytes = await readBody(request, MAX_PROOF_BYTES); }
  catch (error) {
    if (error.message === "BODY_TOO_LARGE") return fail(413, "PROOF_TOO_LARGE", "Proof bundles are limited to 2 MiB.");
    throw error;
  }
  let proof;
  try { proof = JSON.parse(new TextDecoder().decode(bytes)); } catch { return fail(400, "INVALID_PROOF", "Proof bundle must be valid JSON."); }
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return fail(400, "INVALID_PROOF", "Proof bundle must be a JSON object.");
  const digest = await sha256(bytes);
  const proofScope = device.tenant_id + ":" + device.device_id + ":" + digest;
  const proofId = "pf_" + (await sha256(proofScope)).slice(0, 32);
  const key = device.tenant_id + "/" + device.device_id + "/" + proofId + ".json";
  const now = new Date().toISOString();
  await env.PROOFS.put(key, bytes, { httpMetadata: { contentType: "application/json" }, customMetadata: { sha256: digest, tenant_id: device.tenant_id, device_id: device.device_id } });
  await env.DB.prepare("INSERT OR IGNORE INTO proofs (proof_id, tenant_id, device_id, object_key, sha256, byte_length, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(proofId, device.tenant_id, device.device_id, key, digest, bytes.byteLength, now).run();
  return response({ proof_id: proofId, sha256: digest, byte_length: bytes.byteLength, created_at: now, integrity: "content-addressed" }, 201);
}
async function listProofs(env, device) {
  const rows = await env.DB.prepare("SELECT proof_id, sha256, byte_length, created_at FROM proofs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 100").bind(device.tenant_id).all();
  return response({ proofs: rows.results || [] });
}
async function getProof(request, env, device, proofId) {
  const record = await env.DB.prepare("SELECT object_key, sha256, byte_length, created_at FROM proofs WHERE proof_id = ? AND tenant_id = ?").bind(proofId, device.tenant_id).first();
  if (!record) return fail(404, "PROOF_NOT_FOUND", "No proof exists for this device.");
  const object = await env.PROOFS.get(record.object_key);
  if (!object) return fail(503, "PROOF_OBJECT_MISSING", "Proof metadata exists but its stored object is unavailable.");
  const bytes = await object.arrayBuffer();
  const actual = await sha256(bytes);
  if (actual !== record.sha256) return fail(409, "PROOF_INTEGRITY_FAILED", "Stored proof bytes do not match the recorded digest.");
  return new Response(bytes, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-sha256": actual, "x-proof-created-at": record.created_at } });
}
export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (cors === null) return fail(403, "ORIGIN_NOT_ALLOWED", "This browser origin is not allowed.");
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors || {} });
    const url = new URL(request.url);
    try {
      let result;
      if (request.method === "GET" && url.pathname === "/") result = new Response(APP_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" } });
      else if (request.method === "GET" && url.pathname === "/healthz") result = response({ status: "ok", service: "agentscope-evidence", version: "v1" });
      else if (request.method === "POST" && url.pathname === "/v1/devices/enroll") result = await enroll(request, env);
      else if (request.method === "POST" && /^\/v1\/workspaces\/[A-Za-z0-9_-]+\/claim$/.test(url.pathname)) {
        result = await claimLegacyWorkspace(request, env, url.pathname.split("/")[3]);
      }
      else if (request.method === "POST" && /^\\/v1\\/workspaces\\/[A-Za-z0-9_-]+\\/owner\\/rotate$/.test(url.pathname)) {
        result = await rotateOwnerCredential(request, env, url.pathname.split("/")[3]);
      }
      else if ((request.method === "GET" || request.method === "POST") && /^\/v1\/workspaces\/[A-Za-z0-9_-]+\/devices(?:\/[A-Za-z0-9_-]+\/revoke)?$/.test(url.pathname)) {
        const parts = url.pathname.split("/");
        const tenantId = parts[3];
        const deviceId = parts[5];
        result = request.method === "GET" && !deviceId ? await ownerDevices(request, env, tenantId) : request.method === "POST" && deviceId ? await ownerRevokeDevice(request, env, tenantId, deviceId) : fail(405, "METHOD_NOT_ALLOWED", "Method not allowed.");
      }
      else if (url.pathname.startsWith("/v1/")) {
        if (!["GET", "POST"].includes(request.method)) result = fail(405, "METHOD_NOT_ALLOWED", "Method not allowed.");
        else {
          const device = await authenticate(request, env);
          if (!device || device.revoked_at) result = fail(401, "UNAUTHORIZED", "A valid device token is required.");
          else if (request.method === "POST" && url.pathname === "/v1/devices/revoke") result = await revokeDevice(env, device);
          else if (request.method === "POST" && url.pathname === "/v1/events") result = await ingestEvent(request, env, device);
          else if (request.method === "GET" && url.pathname === "/v1/events") result = await listEvents(request, env, device);
          else if (request.method === "POST" && url.pathname === "/v1/proofs") result = await createProof(request, env, device);
          else if (request.method === "GET" && url.pathname === "/v1/proofs") result = await listProofs(env, device);
          else if (request.method === "GET" && /^\/v1\/proofs\/[A-Za-z0-9_-]+$/.test(url.pathname)) result = await getProof(request, env, device, url.pathname.split("/").pop());
          else result = fail(404, "NOT_FOUND", "No endpoint matches this request.");
        }
      } else result = fail(404, "NOT_FOUND", "No endpoint matches this request.");
      if (cors && result instanceof Response) {
        const headers = new Headers(result.headers);
        for (const [key, value] of Object.entries(cors)) headers.set(key, value);
        return new Response(result.body, { status: result.status, headers });
      }
      return result;
    } catch (error) {
      console.error("request_failed", { path: url.pathname, message: String(error).slice(0, 160) });
      return fail(500, "INTERNAL_ERROR", "The request could not be completed.");
    }
  }
};
