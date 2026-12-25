import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { handleMcp } from "../agent-tools.ts";
import { bearer, requireAdmin, safeEqual } from "../auth.ts";
import { getJob, listJobs } from "../jobs.ts";
import type { Job } from "../types.ts";
import { complete, enqueue, readLog } from "../queue.ts";
import { parseCompletion } from "../writes.ts";

export const MAX_BODY_BYTES = 1024 * 1024;

export function jobRoutes(): Hono {
  const app = new Hono();

  app.get("/", requireAdmin, (c) => c.json({ ok: true, jobs: listJobs(Number(c.req.query("limit") ?? 100)).map(publicJob) }));

  app.post("/run", requireAdmin, bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
    const body = (await c.req.json().catch(() => null)) as { skill?: string; input?: Record<string, unknown> } | null;
    if (!body?.skill || !/^[a-z0-9-]+$/.test(body.skill)) return c.json({ ok: false, error: "skill is required" }, 400);
    const job = enqueue(body.skill, body.input ?? {});
    return c.json({ ok: true, job: publicJob(job) });
  });

  app.get("/:id", requireAdmin, (c) => {
    const job = getJob(c.req.param("id")!);
    return job ? c.json({ ok: true, job: publicJob(job) }) : c.json({ ok: false, error: "not found" }, 404);
  });

  // Only a known id reaches the filesystem, so the path cannot leave data/jobs/.
  app.get("/:id/log", requireAdmin, (c) => {
    const job = getJob(c.req.param("id")!);
    const log = job ? readLog(job.id) : null;
    return log === null ? c.text("no log", 404) : c.text(log);
  });

  /** The agent's only way in: MCP over HTTP with the per-job token, while the job runs. */
  app.post("/:id/mcp", bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
    const job = getJob(c.req.param("id")!);
    if (!job || !ownsJob(bearer(c), job)) return c.json({ ok: false, error: "unauthorized" }, 401);
    if (job.status !== "running") return c.json({ ok: false, error: `job is ${job.status}` }, 409);
    const reply = await handleMcp(job, await c.req.json().catch(() => null));
    return reply ? c.json(reply) : c.body(null, 202);
  });

  /** The same completion as plain HTTP, for a runner that does not speak MCP. */
  app.post("/:id/complete", bodyLimit({ maxSize: MAX_BODY_BYTES }), async (c) => {
    const job = getJob(c.req.param("id")!);
    if (!job) return c.json({ ok: false, error: "not found" }, 404);
    if (!ownsJob(bearer(c), job)) return c.json({ ok: false, error: "unauthorized" }, 401);
    if (job.status !== "running") return c.json({ ok: false, error: `job is ${job.status}` }, 409);
    let body;
    try {
      body = parseCompletion(await c.req.json().catch(() => null));
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
    }
    const done = await complete(job.id, body);
    return done ? c.json({ ok: true, job: publicJob(done) }) : c.json({ ok: false, error: "already completing" }, 409);
  });

  return app;
}

function ownsJob(token: string | null, job: Job): boolean {
  return !!token && !!job.token && safeEqual(token, job.token);
}

function publicJob<T extends { token: string }>(job: T): Omit<T, "token"> {
  const { token: _token, ...rest } = job;
  return rest;
}
