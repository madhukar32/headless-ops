import { requireEnv } from "../../src/env.ts";
import { fetchJson } from "../../src/http.ts";
import { normalizeDomain, withParents } from "../../src/outbound/domain.ts";
import type { Crm, CrmCompany, CrmContact, CrmDeal, CrmSnapshot } from "../../src/outbound/types.ts";
import type { Integration } from "../../src/types.ts";

const API = "https://api.hubapi.com";
const COMPANY = ["domain", "lifecyclestage", "notes_last_contacted"];
const DEAL = ["hs_is_closed", "hs_is_closed_won", "closedate"];
const CONTACT = ["email", "notes_last_contacted", "hs_email_optout"];
/** The search API stops at 10,000 results. Past that we would judge on part of the CRM, so we refuse. */
const SEARCH_LIMIT = 10_000;

interface Row {
  id: string;
  properties: Record<string, string | null>;
  associations?: { companies?: { results: Array<{ id: string }> } };
}
interface Page {
  results: Row[];
  total?: number;
  paging?: { next?: { after: string } };
}

function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  return fetchJson<T>(`${API}${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${requireEnv("HUBSPOT_TOKEN")}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function listAll(object: string, query: string): Promise<Row[]> {
  const rows: Row[] = [];
  let after: string | undefined;
  do {
    const page = await call<Page>("GET", `/crm/v3/objects/${object}?limit=100&${query}${after ? `&after=${after}` : ""}`);
    rows.push(...page.results);
    after = page.paging?.next?.after;
  } while (after);
  return rows;
}

async function searchAll(object: string, filterGroups: unknown[], properties: string[]): Promise<Row[]> {
  const rows: Row[] = [];
  let after: string | undefined;
  do {
    const page = await call<Page>("POST", `/crm/v3/objects/${object}/search`, { filterGroups, properties, limit: 200, after });
    if ((page.total ?? 0) > SEARCH_LIMIT) throw new Error(`hubspot ${object} search matched ${page.total} records, over the ${SEARCH_LIMIT} it can return`);
    rows.push(...page.results);
    after = page.paging?.next?.after;
  } while (after);
  return rows;
}

const toDeal = (r: Row): CrmDeal => ({
  open: r.properties.hs_is_closed !== "true",
  won: r.properties.hs_is_closed_won === "true",
  closedAt: r.properties.closedate ?? undefined,
});

const toContact = (r: Row): CrmContact | null =>
  r.properties.email
    ? { email: r.properties.email.toLowerCase(), lastContactedAt: r.properties.notes_last_contacted ?? undefined, optedOut: r.properties.hs_email_optout === "true" }
    : null;

function toCompany(r: Row, deals: CrmDeal[]): CrmCompany | null {
  const domain = normalizeDomain(r.properties.domain);
  // No domain, no way to match it. The gatekeeper matches on email and domain only.
  if (!domain) return null;
  return { domain, customer: r.properties.lifecyclestage === "customer", lastContactedAt: r.properties.notes_last_contacted ?? undefined, deals };
}

const present = <T>(v: T | null): v is T => v !== null;
const reachedSince = (since: Date) => ({ propertyName: "notes_last_contacted", operator: "GTE", value: String(since.getTime()) });

export const crm: Crm = {
  async snapshot(quietSince): Promise<CrmSnapshot> {
    const takenAt = new Date().toISOString();
    const companies = await listAll("companies", `properties=${COMPANY.join(",")}`);
    const deals = await listAll("deals", `properties=${DEAL.join(",")}&associations=companies`);
    const byCompany = new Map<string, CrmDeal[]>();
    for (const d of deals) {
      for (const c of d.associations?.companies?.results ?? []) byCompany.set(c.id, [...(byCompany.get(c.id) ?? []), toDeal(d)]);
    }
    const contacts = await searchAll(
      "contacts",
      [{ filters: [reachedSince(quietSince)] }, { filters: [{ propertyName: "hs_email_optout", operator: "EQ", value: "true" }] }],
      CONTACT,
    );
    return {
      takenAt,
      companies: companies.map((c) => toCompany(c, byCompany.get(c.id) ?? [])).filter(present),
      contacts: contacts.map(toContact).filter(present),
    };
  },

  async lookup(domain, email, quietSince): Promise<CrmSnapshot> {
    const takenAt = new Date().toISOString();
    const domains = withParents(domain);
    // HubSpot holds domains as people typed them: bare, with www, or as a URL.
    const spellings = domains.flatMap((d) => [d, `www.${d}`, `https://${d}`, `https://${d}/`, `https://www.${d}`, `http://${d}`]);
    const found = await searchAll("companies", [{ filters: [{ propertyName: "domain", operator: "IN", values: spellings }] }], COMPANY);
    const companies: CrmCompany[] = [];
    for (const row of found) {
      const linked = await call<{ results: Array<{ id: string }> }>("GET", `/crm/v3/objects/companies/${row.id}/associations/deals?limit=500`);
      const deals = linked.results.length
        ? (await call<{ results: Row[] }>("POST", "/crm/v3/objects/deals/batch/read", { properties: DEAL, inputs: linked.results.slice(0, 100).map((d) => ({ id: d.id })) })).results.map(toDeal)
        : [];
      const company = toCompany(row, deals);
      if (company) companies.push(company);
    }
    const groups: unknown[] = [{ filters: [{ propertyName: "hs_email_domain", operator: "IN", values: domains }, reachedSince(quietSince)] }];
    if (email) groups.push({ filters: [{ propertyName: "email", operator: "EQ", value: email }] });
    const contacts = await searchAll("contacts", groups, CONTACT);
    return { takenAt, companies, contacts: contacts.map(toContact).filter(present) };
  },
};

const integration: Integration = {
  crm,
  actions: {
    /** { domain, email? } -> the company's records as the gatekeeper sees them. */
    async "company-status"(input) {
      const domain = normalizeDomain(input.domain);
      if (!domain) throw new Error("domain is required");
      return crm.lookup(domain, typeof input.email === "string" ? input.email.toLowerCase() : undefined, new Date(Date.now() - 90 * 86_400_000));
    },
  },
};

export default integration;
