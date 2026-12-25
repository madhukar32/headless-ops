import { resolve } from "node:path";
import { DATA_DIR } from "../env.ts";
import { readJson, writeJson } from "../persist.ts";
import { companyDomainOf, normalizeDomain, sameCompany } from "./domain.ts";
import type { Crm, CrmSnapshot, Rules, Target, Verdict } from "./types.ts";

const DAY = 86_400_000;
const MIRROR = resolve(DATA_DIR, "outbound", "crm-mirror.json");

export function loadMirror(): CrmSnapshot | null {
  return readJson<CrmSnapshot | null>(MIRROR, null);
}

export function saveMirror(snapshot: CrmSnapshot): void {
  writeJson(MIRROR, snapshot);
}

export function quietSince(rules: Rules, now = new Date()): Date {
  return new Date(now.getTime() - rules.quietDays * DAY);
}

/**
 * Is this person's company already somebody's? Plain code, no model.
 * Matches on contact email and company domain only. Any doubt is a no.
 */
export function judge(target: Target, crm: CrmSnapshot, rules: Rules, now = new Date()): Verdict {
  const reasons = new Set<string>();
  const email = target.email?.trim().toLowerCase();
  const domain = normalizeDomain(target.domain) ?? companyDomainOf(email);
  const quiet = now.getTime() - rules.quietDays * DAY;
  const lost = now.getTime() - rules.lostDays * DAY;
  const since = (iso?: string) => (iso ? Date.parse(iso) : NaN);

  if (!domain) reasons.add("no company domain to check");
  const age = now.getTime() - Date.parse(crm.takenAt);
  if (!(age <= rules.mirrorMaxAgeHours * 3_600_000)) reasons.add("CRM data is missing or too old");

  for (const c of crm.companies) {
    if (!domain || !sameCompany(c.domain, domain)) continue;
    if (c.customer) reasons.add("customer");
    if (since(c.lastContactedAt) >= quiet) reasons.add(`company contacted in the last ${rules.quietDays} days`);
    for (const d of c.deals) {
      if (d.open) reasons.add("open deal");
      else if (d.won) reasons.add("customer");
      // A lost deal with no date counts as lost today.
      else if (!(since(d.closedAt) < lost)) reasons.add(`deal lost in the last ${rules.lostDays} days`);
    }
  }

  for (const c of crm.contacts) {
    const theirs = c.email.trim().toLowerCase();
    const exact = !!email && theirs === email;
    const colleague = !!domain && !!companyDomainOf(theirs) && sameCompany(companyDomainOf(theirs)!, domain);
    if (exact && c.optedOut) reasons.add("opted out of email");
    if ((exact || colleague) && since(c.lastContactedAt) >= quiet) reasons.add(`a contact there was reached in the last ${rules.quietDays} days`);
  }

  return { ok: reasons.size === 0, reasons: [...reasons], checkedAt: now.toISOString() };
}

/**
 * The check that runs seconds before a send: the nightly mirror, which catches look-alike domains,
 * and a live read, which catches what changed today. Both must pass. An error is a no.
 */
export async function gate(target: Target, crm: Crm, rules: Rules, now = new Date()): Promise<Verdict> {
  const mirror = loadMirror();
  if (!mirror) return { ok: false, reasons: ["no CRM mirror yet. Run: pnpm gtm outbound mirror"], checkedAt: now.toISOString() };
  const fromMirror = judge(target, mirror, rules, now);
  const domain = normalizeDomain(target.domain) ?? companyDomainOf(target.email);
  if (!domain) return fromMirror;
  try {
    const live = judge(target, await crm.lookup(domain, target.email?.trim().toLowerCase(), quietSince(rules, now)), rules, now);
    const reasons = [...new Set([...fromMirror.reasons, ...live.reasons])];
    return { ok: reasons.length === 0, reasons, checkedAt: now.toISOString() };
  } catch (err) {
    return { ok: false, reasons: [...fromMirror.reasons, `CRM unreachable: ${err instanceof Error ? err.message : String(err)}`], checkedAt: now.toISOString() };
  }
}
