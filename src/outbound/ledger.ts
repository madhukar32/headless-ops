import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DATA_DIR } from "../env.ts";
import { readJson, writeJson } from "../persist.ts";
import { companyDomainOf, normalizeDomain, sameCompany } from "./domain.ts";

const FILE = resolve(DATA_DIR, "outbound", "ledger.json");

/** Each bot takes prospects in one status and moves them to the next. Any bot can end the line. */
const NEXT = {
  found: ["cleared", "excluded"],
  cleared: ["enriched", "excluded", "dropped"],
  enriched: ["scored", "excluded", "dropped"],
  scored: ["filled", "excluded", "dropped"],
  filled: ["checked", "rejected", "excluded"],
  rejected: ["filled", "dropped"],
  checked: ["sent", "excluded", "stopped"],
  sent: ["sent", "replied", "done", "stopped", "excluded"],
  replied: ["meeting", "done", "stopped"],
  meeting: ["done"],
  excluded: [],
  dropped: [],
  stopped: [],
  done: [],
} as const;

export type Status = keyof typeof NEXT;
const ENDED: Status[] = ["excluded", "dropped", "stopped", "done"];

export interface Prospect {
  id: string;
  /** The sender profile working this prospect. */
  sender: string;
  name: string;
  title?: string;
  email?: string;
  linkedin?: string;
  company: string;
  domain: string;
  /** Which scout found them and why now, with a link. */
  source: string;
  signal?: { text: string; url: string };
  status: Status;
  history: Array<{ at: string; status: Status; by: string; note?: string }>;
}

function load(): Prospect[] {
  return readJson<Prospect[]>(FILE, []);
}

export function listProspects(filter: Partial<Pick<Prospect, "status" | "sender">> = {}): Prospect[] {
  return load().filter((p) => (!filter.status || p.status === filter.status) && (!filter.sender || p.sender === filter.sender));
}

/** Add a prospect. Returns null for a duplicate, or when another sender is working that company. */
export function addProspect(p: Omit<Prospect, "id" | "status" | "history" | "domain"> & { domain?: string }, by: string): Prospect | null {
  const domain = normalizeDomain(p.domain) ?? companyDomainOf(p.email);
  if (!domain) throw new Error("a prospect needs a company domain");
  const email = p.email?.trim().toLowerCase();
  const all = load();
  const live = all.filter((x) => !ENDED.includes(x.status));
  if (live.some((x) => sameCompany(x.domain, domain) && x.sender !== p.sender)) return null;
  const same = (x: Prospect) => (email ? x.email === email : sameCompany(x.domain, domain) && x.name.toLowerCase() === p.name.trim().toLowerCase());
  if (all.some(same)) return null;
  const now = new Date().toISOString();
  const prospect: Prospect = { ...p, name: p.name.trim(), email, domain, id: randomUUID(), status: "found", history: [{ at: now, status: "found", by }] };
  writeJson(FILE, [...all, prospect]);
  return prospect;
}

export function advance(id: string, status: Status, by: string, note?: string): Prospect {
  const all = load();
  const p = all.find((x) => x.id === id);
  if (!p) throw new Error(`no prospect ${id}`);
  if (!(NEXT[p.status] as readonly Status[]).includes(status)) throw new Error(`a prospect cannot go from ${p.status} to ${status}`);
  p.status = status;
  p.history.push({ at: new Date().toISOString(), status, by, note });
  writeJson(FILE, all);
  return p;
}
