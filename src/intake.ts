import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DATA_DIR } from "./env.ts";
import { readJson, writeJson } from "./persist.ts";

const FILE = resolve(DATA_DIR, "state", "webhooks-seen.json");
const HOUR = 3_600_000;
const REMEMBER = 7 * 24 * HOUR;

let seen: Record<string, number> | undefined;
const accepted = new Map<string, number[]>();

function key(source: string, rawBody: string): string {
  return createHash("sha256").update(`${source}\n${rawBody}`).digest("hex");
}

/** A verified delivery: new, a replay of one from the last week, or over the hourly cap. Only a new one is counted. */
export function admit(source: string, rawBody: string, maxPerHour: number, now = Date.now()): "new" | "duplicate" | "limited" {
  seen ??= readJson<Record<string, number>>(FILE, {});
  const k = key(source, rawBody);
  if (now - (seen[k] ?? -Infinity) < REMEMBER) return "duplicate";
  const recent = (accepted.get(source) ?? []).filter((t) => now - t < HOUR);
  if (recent.length >= maxPerHour) return "limited";
  accepted.set(source, [...recent, now]);
  seen[k] = now;
  for (const [id, t] of Object.entries(seen)) if (now - t >= REMEMBER) delete seen[id];
  writeJson(FILE, seen);
  return "new";
}

/** Tests only. */
export function resetIntake(): void {
  seen = {};
  accepted.clear();
}
