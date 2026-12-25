import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { ROOT } from "../env.ts";
import type { OutboundConfig, SenderProfile } from "./types.ts";

export const OUTBOUND_DIR = resolve(ROOT, process.env.GTM_OUTBOUND_DIR ?? "outbound");

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});
const positive = (v: unknown, fallback: number, what: string): number => {
  const n = v === undefined || v === null ? fallback : Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${what} must be a positive number`);
  return n;
};

export function parseOutboundConfig(text: string): OutboundConfig {
  const raw = obj(parse(text));
  const rules = obj(raw.rules);
  const domainCaps: Record<string, number> = {};
  for (const [domain, cap] of Object.entries(obj(raw.domain_caps))) domainCaps[domain.toLowerCase()] = positive(cap, 0, `domain_caps.${domain}`);
  return {
    // Anything but an explicit `false` keeps the engine dry.
    dryRun: raw.dry_run !== false,
    crm: typeof raw.crm === "string" ? raw.crm : "hubspot",
    rules: {
      quietDays: positive(rules.quiet_days, 90, "rules.quiet_days"),
      lostDays: positive(rules.lost_days, 365, "rules.lost_days"),
      mirrorMaxAgeHours: positive(rules.mirror_max_age_hours, 24, "rules.mirror_max_age_hours"),
    },
    domainCaps,
    maxPeoplePerCompany: positive(raw.max_people_per_company, 2, "max_people_per_company"),
  };
}

export function loadOutboundConfig(dir = OUTBOUND_DIR): OutboundConfig {
  const path = resolve(dir, "config.yaml");
  if (!existsSync(path)) throw new Error(`no ${path}. Copy outbound/config.example.yaml to outbound/config.yaml`);
  return parseOutboundConfig(readFileSync(path, "utf8"));
}

export function parseSender(text: string): SenderProfile {
  const raw = obj(parse(text));
  const need = (key: string): string => {
    const v = raw[key];
    if (typeof v !== "string" || !v.trim()) throw new Error(`sender profile needs ${key}`);
    return v.trim();
  };
  const id = need("id");
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error("sender id must be lower-case letters, digits and dashes");
  const mailboxes = (Array.isArray(raw.mailboxes) ? raw.mailboxes : []).map((m) => {
    const address = String(obj(m).address ?? "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) throw new Error(`sender ${id}: bad mailbox address`);
    return { address, dailyCap: positive(obj(m).daily_cap, 30, `sender ${id}: daily_cap`) };
  });
  const linkedin = obj(raw.linkedin);
  const x = obj(raw.x);
  return {
    id,
    name: need("name"),
    title: need("title"),
    company: need("company"),
    signature: need("signature"),
    mailboxes,
    linkedin: typeof linkedin.account === "string" ? { account: linkedin.account, dailyCap: positive(linkedin.daily_cap, 15, `sender ${id}: linkedin.daily_cap`) } : undefined,
    x: typeof x.handle === "string" ? { handle: x.handle } : undefined,
    icp: Array.isArray(raw.icp) ? raw.icp.map(String) : [],
    notify: { slackChannel: typeof obj(raw.notify).slack_channel === "string" ? String(obj(raw.notify).slack_channel) : undefined },
  };
}

/** Every `outbound/senders/*.yaml` except the example. */
export function loadSenders(dir = OUTBOUND_DIR): SenderProfile[] {
  const folder = resolve(dir, "senders");
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((f) => f.endsWith(".yaml") && f !== "example.yaml")
    .map((f) => parseSender(readFileSync(resolve(folder, f), "utf8")));
}
