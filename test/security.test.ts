import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import signup from "../integrations/signup/index.ts";
import { adminTokenProblem } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import { DATA_DIR } from "../src/env.ts";
import { admit, resetIntake } from "../src/intake.ts";
import { loadIntegrations } from "../src/integrations.ts";
import { createJob, getJob, resetJobs, updateJob } from "../src/jobs.ts";
import { redact } from "../src/redact.ts";
import { createApp } from "../src/server.ts";
import { makeSignal } from "../src/signals.ts";
import { parseCompletion } from "../src/writes.ts";

const cfg = parseConfig("integrations: [signup, attio]\nwebhooks: { max_per_hour: 2 }");
const app = createApp(cfg);
const admin = { authorization: "Bearer admin" };

beforeAll(async () => {
  process.env.SIGNUP_SECRET = "shh";
  process.env.ATTIO_API_KEY = "attio-secret-value";
  await loadIntegrations(cfg.integrations);
});
beforeEach(() => {
  process.env.ADMIN_TOKEN = "admin";
  resetJobs();
  resetIntake();
});
afterEach(() => {
  process.env.ADMIN_TOKEN = "admin";
});

describe("admin access", () => {
  it("fails closed with no token set, and names a weak one", async () => {
    process.env.ADMIN_TOKEN = "";
    expect((await app.request("/jobs")).status).toBe(401);
    expect(adminTokenProblem()).toMatch(/not set/);
    process.env.ADMIN_TOKEN = "short";
    expect(adminTokenProblem()).toMatch(/shorter/);
    process.env.ADMIN_TOKEN = "x".repeat(32);
    expect(adminTokenProblem()).toBeNull();
  });

  it("refuses cross-site requests even with valid credentials", async () => {
    const body = JSON.stringify({ skill: "x" });
    const foreign: Array<Record<string, string>> = [{ origin: "https://evil.example" }, { origin: "null" }, { "sec-fetch-site": "cross-site" }];
    for (const headers of foreign) {
      const res = await app.request("/jobs/run", { method: "POST", body, headers: { ...admin, ...headers } });
      expect(res.status, JSON.stringify(headers)).toBe(403);
    }
    const same = { ...admin, host: "localhost", origin: "http://localhost", "sec-fetch-site": "same-origin" };
    expect((await app.request("/jobs", { headers: same })).status).toBe(200);
    const link = { ...admin, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };
    expect((await app.request("/", { headers: link })).status).toBe(200);
  });

  it("listens on loopback by default", () => {
    expect(parseConfig("").host).toBe("127.0.0.1");
  });
});

describe("agent endpoint", () => {
  const rpc = async (id: string, token: string, method: string, params: unknown = {}) =>
    app.request(`/jobs/${id}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const call = async (id: string, token: string, name: string, args: unknown = {}) =>
    ((await (await rpc(id, token, "tools/call", { name, arguments: args })).json()) as { result: { isError?: boolean; content: [{ text: string }] } }).result;
  const running = (signal?: ReturnType<typeof makeSignal>) => {
    const job = createJob("x", {}, signal);
    updateJob(job.id, { status: "running" });
    return job;
  };

  it("needs the job's own token while the job runs", async () => {
    const [a, b] = [running(), running()];
    expect((await rpc(a.id, b.token, "tools/list")).status).toBe(401);
    expect((await rpc(a.id, "", "tools/list")).status).toBe(401);
    expect((await rpc(a.id, a.token, "tools/list")).status).toBe(200);
    updateJob(a.id, { status: "done" });
    expect((await rpc(a.id, a.token, "tools/list")).status).toBe(409);
  });

  it("does not show the token to the agent", async () => {
    const job = running();
    const out = await call(job.id, job.token, "get_job");
    expect(out.content[0].text).toContain(job.id);
    expect(out.content[0].text).not.toContain(job.token);
  });

  it("refuses a write through lookup", async () => {
    const job = running();
    const out = await call(job.id, job.token, "lookup", { integration: "attio", action: "upsert-company", input: { domain: "x.com" } });
    expect(out.isError).toBe(true);
    expect(out.content[0].text).toMatch(/not a read action/);
  });

  it("keeps other prospects from a job an outsider started", async () => {
    const job = running(makeSignal("signup", "signup.created", { email: "a@example.com" }));
    expect((await call(job.id, job.token, "recent_signals")).isError).toBe(true);
    const manual = running();
    expect((await call(manual.id, manual.token, "recent_signals")).isError).toBeUndefined();
  });

  it("caps calls but still lets the job complete", async () => {
    const job = running();
    for (let i = 0; i < 60; i++) await call(job.id, job.token, "get_job");
    expect((await call(job.id, job.token, "get_job")).isError).toBe(true);
    expect((await call(job.id, job.token, "complete", { summary: "done" })).isError).toBeUndefined();
    expect(getJob(job.id)!.status).toBe("done");
  });

  it("caps writes in a completion", () => {
    const write = { integration: "slack", action: "post", input: {} };
    expect(() => parseCompletion({ summary: "x", writes: Array(11).fill(write) })).toThrow(/at most/);
  });
});

describe("webhook intake", () => {
  const send = (body: string) => app.request("/webhooks/signup", { method: "POST", body, headers: signup.sign!(body).headers });

  it("drops a replay and limits a flood", async () => {
    const body = (n: number) => JSON.stringify({ email: `p${n}@example.com` });
    expect(await (await send(body(1))).json()).toMatchObject({ signals: 1 });
    expect(await (await send(body(1))).json()).toMatchObject({ duplicate: true, jobs: 0 });
    expect((await send(body(2))).status).toBe(200);
    expect((await send(body(3))).status).toBe(429);
  });

  it("forgets the cap after an hour and a body after a week", () => {
    expect(admit("s", "a", 1, 0)).toBe("new");
    expect(admit("s", "b", 1, 1000)).toBe("limited");
    expect(admit("s", "b", 1, 3_600_001)).toBe("new");
    expect(admit("s", "a", 9, 8 * 86_400_000)).toBe("new");
  });
});

describe("state on disk", () => {
  it("is private and holds no job token", () => {
    const job = createJob("x", {});
    const file = resolve(DATA_DIR, "jobs.json");
    expect(statSync(file).mode & 0o077).toBe(0);
    expect(readFileSync(file, "utf8")).not.toContain(job.token);
  });

  it("redacts keys by value", () => {
    expect(redact("oops attio-secret-value sk-ant-oat01-abc")).toBe("oops [ATTIO_API_KEY] [token]");
  });
});
