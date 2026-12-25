import { resolve } from "node:path";
import { DATA_DIR } from "../env.ts";
import { readJson, writeJson } from "../persist.ts";
import { companyDomainOf, normalizeDomain, sameCompany } from "./domain.ts";
import type { Target } from "./types.ts";

const FILE = resolve(DATA_DIR, "outbound", "stops.json");

export type StopLevel = "global" | "company" | "contact";

interface Stop {
  reason: string;
  at: string;
}

interface Stops {
  global?: Stop;
  companies: Record<string, Stop>;
  contacts: Record<string, Stop>;
}

function load(): Stops {
  return readJson<Stops>(FILE, { companies: {}, contacts: {} });
}

function keyFor(level: StopLevel, key?: string): string {
  if (level === "global") return "";
  const k = level === "company" ? normalizeDomain(key) : key?.trim().toLowerCase();
  if (!k || (level === "contact" && !k.includes("@"))) throw new Error(level === "company" ? "give a company domain" : "give an email address");
  return k;
}

/** Kill switch and suppression list in one: global, a company by domain, or one person by email. Stays until lifted. */
export function stop(level: StopLevel, key: string | undefined, reason: string): void {
  const stops = load();
  const entry = { reason: reason || "stopped by hand", at: new Date().toISOString() };
  if (level === "global") stops.global = entry;
  else (level === "company" ? stops.companies : stops.contacts)[keyFor(level, key)] = entry;
  writeJson(FILE, stops);
}

export function resume(level: StopLevel, key?: string): void {
  const stops = load();
  if (level === "global") delete stops.global;
  else delete (level === "company" ? stops.companies : stops.contacts)[keyFor(level, key)];
  writeJson(FILE, stops);
}

export function listStops(): Stops {
  return load();
}

/** Why this target may not be sent to, or null. A company stop covers its subdomains and people found later. */
export function stoppedBy(target: Target): string | null {
  const stops = load();
  if (stops.global) return `global stop: ${stops.global.reason}`;
  const email = target.email?.trim().toLowerCase();
  if (email && stops.contacts[email]) return `contact stop: ${stops.contacts[email]!.reason}`;
  const domain = normalizeDomain(target.domain) ?? companyDomainOf(email);
  for (const [d, s] of Object.entries(stops.companies)) if (domain && sameCompany(d, domain)) return `company stop (${d}): ${s.reason}`;
  return null;
}
