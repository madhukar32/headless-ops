import { timingSafeEqual } from "node:crypto";
import type { Context, Next } from "hono";
import { env } from "./env.ts";

export const MIN_ADMIN_TOKEN = 16;

/** Why ADMIN_TOKEN is not good enough to start with, or null when it is. */
export function adminTokenProblem(): string | null {
  const token = env("ADMIN_TOKEN");
  if (!token) return "ADMIN_TOKEN is not set. Put `openssl rand -hex 32` in .env";
  if (token.length < MIN_ADMIN_TOKEN) return `ADMIN_TOKEN is shorter than ${MIN_ADMIN_TOKEN} characters. Use \`openssl rand -hex 32\``;
  return null;
}

/**
 * Admin and read routes need ADMIN_TOKEN: `Authorization: Bearer <token>`,
 * or HTTP Basic with the token as the password, so a browser can open the dashboard.
 * With no token set, nobody gets in.
 */
export async function requireAdmin(c: Context, next: Next): Promise<Response | void> {
  const token = env("ADMIN_TOKEN");
  if (token && presented(c).some((t) => safeEqual(t, token))) return next();
  c.header("WWW-Authenticate", 'Basic realm="headless-ops"');
  return c.json({ ok: false, error: "unauthorized" }, 401);
}

/**
 * A browser attaches cached Basic credentials to requests other sites start.
 * Refuse those. A plain link to the dashboard still works. Scripts send neither header.
 */
export async function rejectCrossSite(c: Context, next: Next): Promise<Response | void> {
  const read = c.req.method === "GET" || c.req.method === "HEAD";
  const site = c.req.header("sec-fetch-site");
  const link = read && c.req.header("sec-fetch-mode") === "navigate";
  const foreignSite = site !== undefined && site !== "same-origin" && site !== "none" && !link;
  const origin = c.req.header("origin");
  const foreignOrigin = origin !== undefined && hostOf(origin) !== (c.req.header("host") ?? new URL(c.req.url).host);
  if (foreignSite || foreignOrigin) return c.json({ ok: false, error: "cross-site request refused" }, 403);
  return next();
}

export async function securityHeaders(c: Context, next: Next): Promise<void> {
  await next();
  c.header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  c.header("Cache-Control", "no-store");
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

function presented(c: Context): string[] {
  const h = c.req.header("authorization") ?? "";
  if (h.startsWith("Bearer ")) return [h.slice(7)];
  if (h.startsWith("Basic ")) {
    const [user = "", ...rest] = Buffer.from(h.slice(6), "base64").toString().split(":");
    return [user, rest.join(":")];
  }
  return [];
}

export function bearer(c: Context): string | null {
  const h = c.req.header("authorization");
  return h?.startsWith("Bearer ") ? h.slice(7) : null;
}

/** Compare two secrets in constant time. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
