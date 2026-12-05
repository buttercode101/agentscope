import { describe, it, expect } from "vitest";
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
  it("rejects missing device credentials", async () => {
    const res = await worker.fetch(request("/v1/events", { method: "POST", body: "{}" }), env());
    expect(res.status).toBe(401);
  });
  it("rejects unsupported methods", async () => {
    const res = await worker.fetch(request("/v1/events", { method: "DELETE" }), env());
    expect(res.status).toBe(405);
  });
  it("does not expose stack traces on unexpected failures", async () => {
    const broken = { ...env(), DB: { prepare() { throw new Error("private sql detail"); } } };
    const res = await worker.fetch(request("/v1/events", { headers: { Authorization: "Bearer " + "a".repeat(64) } }), broken);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("private sql detail");
  });
});
