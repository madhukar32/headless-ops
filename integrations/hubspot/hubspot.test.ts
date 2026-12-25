import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { crm } from "./index.ts";

const companies = readFileSync(resolve(import.meta.dirname, "fixtures/companies.json"), "utf8");
const since = new Date("2026-09-26T00:00:00Z");
const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];

function reply(url: string): string {
  if (url.includes("/objects/companies/101/associations/deals")) return '{"results":[{"id":"900"}]}';
  if (url.includes("/objects/deals/batch/read")) return '{"results":[{"id":"900","properties":{"hs_is_closed":"false","hs_is_closed_won":"false","closedate":null}}]}';
  if (url.includes("/objects/deals?")) return '{"results":[{"id":"900","properties":{"hs_is_closed":"true","hs_is_closed_won":"false","closedate":"2026-06-01T00:00:00Z"},"associations":{"companies":{"results":[{"id":"101"}]}}}]}';
  if (url.includes("/objects/contacts/search")) return '{"total":1,"results":[{"id":"7","properties":{"email":"Sam@Example-Health.com","notes_last_contacted":"2026-12-01T10:00:00Z","hs_email_optout":"true"}}]}';
  return companies;
}

beforeEach(() => {
  process.env.HUBSPOT_TOKEN = "hubspot-test-token";
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(reply(url), { status: 200 });
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe("hubspot", () => {
  it("mirrors companies with their deals, and contacts reached or opted out", async () => {
    const snap = await crm.snapshot(since);
    expect(snap.companies).toEqual([
      { domain: "example-health.com", customer: false, lastContactedAt: "2026-12-01T10:00:00Z", deals: [{ open: false, won: false, closedAt: "2026-06-01T00:00:00Z" }] },
    ]);
    expect(snap.contacts).toEqual([{ email: "sam@example-health.com", lastContactedAt: "2026-12-01T10:00:00Z", optedOut: true }]);
    const search = calls.find((c) => c.url.endsWith("/contacts/search"))!.body as { filterGroups: Array<{ filters: Array<{ value: string }> }> };
    expect(search.filterGroups[0]!.filters[0]!.value).toBe(String(since.getTime()));
  });

  it("looks one company up live under every spelling of its domain", async () => {
    const snap = await crm.lookup("mail.example-health.com", "sam@example-health.com", since);
    expect(snap.companies[0]).toMatchObject({ domain: "example-health.com", deals: [{ open: true }] });
    const search = calls.find((c) => c.url.endsWith("/companies/search"))!.body as { filterGroups: Array<{ filters: Array<{ values: string[] }> }> };
    const spellings = search.filterGroups[0]!.filters[0]!.values;
    for (const s of ["mail.example-health.com", "example-health.com", "www.example-health.com", "https://example-health.com/"]) expect(spellings).toContain(s);
  });

  it("refuses to judge on part of the CRM", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(url.includes("/search") ? '{"total":10001,"results":[]}' : '{"results":[]}', { status: 200 })));
    await expect(crm.snapshot(since)).rejects.toThrow(/10001/);
  });
});
