import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseOutboundConfig, parseSender } from "../src/outbound/config.ts";
import { normalizeDomain, sameCompany } from "../src/outbound/domain.ts";
import { DATA_DIR } from "../src/env.ts";
import { gate, judge, saveMirror } from "../src/outbound/gatekeeper.ts";
import { addProspect, advance } from "../src/outbound/ledger.ts";
import { dryRunLog, send, sentLog, type Outgoing, type SendDeps } from "../src/outbound/send.ts";
import { resume, stop } from "../src/outbound/stops.ts";
import type { Crm, CrmSnapshot } from "../src/outbound/types.ts";

const NOW = new Date("2026-12-25T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const cfg = parseOutboundConfig("dry_run: false\ndomain_caps: { yourco.com: 40 }");
const rules = cfg.rules;
const profile = parseSender(`
id: dana
name: Dana Lee
title: Head of Solutions Engineering
company: YourCo
signature: Dana
mailboxes:
  - { address: dana@yourco.com, daily_cap: 100 }
  - { address: dana@yourco-mail.com, daily_cap: 3 }
linkedin: { account: dana-lee, daily_cap: 2 }
`);

/** A CRM with one company for every way of being off limits, plus two that were released. */
const snapshot: CrmSnapshot = {
  takenAt: NOW.toISOString(),
  companies: [
    { domain: "recent.com", customer: false, lastContactedAt: daysAgo(10), deals: [] },
    { domain: "customer.com", customer: true, deals: [] },
    { domain: "won.com", customer: false, deals: [{ open: false, won: true, closedAt: daysAgo(500) }] },
    { domain: "opendeal.com", customer: false, lastContactedAt: daysAgo(200), deals: [{ open: true, won: false }] },
    { domain: "lost.co.uk", customer: false, deals: [{ open: false, won: false, closedAt: daysAgo(300) }] },
    { domain: "lostnodate.com", customer: false, deals: [{ open: false, won: false }] },
    { domain: "quiet.com", customer: false, lastContactedAt: daysAgo(91), deals: [] },
    { domain: "lostlongago.com", customer: false, deals: [{ open: false, won: false, closedAt: daysAgo(366) }] },
  ],
  contacts: [
    { email: "cio@norecord.com", lastContactedAt: daysAgo(5), optedOut: false },
    { email: "pat@quiet.com", optedOut: true },
    { email: "someone@gmail.com", lastContactedAt: daysAgo(1), optedOut: false },
  ],
};

const blocked = [
  { email: "new.person@recent.com" },
  { domain: "recent.com" },
  { domain: "Recent.COM" },
  { domain: "www.recent.com" },
  { domain: "https://www.recent.com/about" },
  { email: "x@mail.recent.com" },
  { domain: "eu.recent.com" },
  { email: "a@customer.com" },
  { domain: "customer.com" },
  { email: "b@app.customer.com" },
  { email: "c@won.com" },
  { domain: "WON.com" },
  { email: "d@opendeal.com" },
  { domain: "opendeal.com." },
  { email: "e@lost.co.uk" },
  { domain: "www.lost.co.uk" },
  { email: "f@lostnodate.com" },
  { domain: "lostnodate.com" },
  { email: "cio@norecord.com" },
  { email: "other@norecord.com" },
  { domain: "norecord.com" },
  { email: "PAT@quiet.com" },
  { email: "nobody@gmail.com" },
  { domain: "not a domain" },
  {},
];
const clear = Array.from({ length: 23 }, (_, i) => ({ email: `lead${i}@fresh${i}.com` })).concat([{ email: "new@quiet.com" }, { email: "g@lostlongago.com" }]);

beforeEach(() => {
  rmSync(resolve(DATA_DIR, "outbound"), { recursive: true, force: true });
});

describe("gatekeeper", () => {
  it("blocks all 25 prospects hidden in the CRM and clears the other 25", () => {
    expect(blocked).toHaveLength(25);
    expect(clear).toHaveLength(25);
    expect(blocked.filter((p) => judge(p, snapshot, rules, NOW).ok)).toEqual([]);
    expect(clear.filter((p) => !judge(p, snapshot, rules, NOW).ok)).toEqual([]);
  });

  it("says why", () => {
    expect(judge({ email: "d@opendeal.com" }, snapshot, rules, NOW).reasons).toEqual(["open deal"]);
    expect(judge({ email: "e@lost.co.uk" }, snapshot, rules, NOW).reasons).toEqual(["deal lost in the last 365 days"]);
    expect(judge({ email: "pat@quiet.com" }, snapshot, rules, NOW).reasons).toEqual(["opted out of email"]);
  });

  it("does not treat a registry or a free-mail domain as one company", () => {
    expect(sameCompany("lost.co.uk", "other.co.uk")).toBe(false);
    expect(sameCompany("co.uk", "other.co.uk")).toBe(false);
    expect(normalizeDomain("HTTPS://www.Acme.com/x?y")).toBe("acme.com");
    expect(judge({ email: "lead@fresh.co.uk" }, snapshot, rules, NOW).ok).toBe(true);
  });

  it("refuses on an old mirror, a missing mirror or an unreachable CRM", async () => {
    expect(judge(clear[0]!, { ...snapshot, takenAt: daysAgo(2) }, rules, NOW).ok).toBe(false);
    const crm: Crm = { snapshot: async () => snapshot, lookup: async () => ({ takenAt: NOW.toISOString(), companies: [], contacts: [] }) };
    expect((await gate(clear[0]!, crm, rules, NOW)).reasons[0]).toMatch(/no CRM mirror/);
    saveMirror(snapshot);
    expect((await gate(clear[0]!, crm, rules, NOW)).ok).toBe(true);
    const down: Crm = { ...crm, lookup: async () => { throw new Error("503"); } };
    expect((await gate(clear[0]!, down, rules, NOW)).reasons).toEqual(["CRM unreachable: 503"]);
  });

  it("lets today's CRM change beat last night's mirror", async () => {
    saveMirror(snapshot);
    const changed: Crm = { snapshot: async () => snapshot, lookup: async () => ({ takenAt: NOW.toISOString(), companies: [{ domain: "fresh0.com", customer: false, deals: [{ open: true, won: false }] }], contacts: [] }) };
    expect((await gate(clear[0]!, changed, rules, NOW)).reasons).toEqual(["open deal"]);
  });
});

describe("sender", () => {
  const channel = vi.fn(async () => ({ id: "msg-1" }));
  const deps = (over: Partial<SendDeps> = {}): SendDeps => ({
    cfg,
    profile,
    gate: async (t) => judge(t, snapshot, rules, NOW),
    approved: () => true,
    channels: { email: channel, linkedin: channel },
    now: () => NOW,
    ...over,
  });
  const message = (over: Partial<Outgoing> = {}): Outgoing => ({
    channel: "email",
    from: "dana@yourco.com",
    email: "lead@fresh.com",
    body: "hello",
    approval: { templateId: "t1" },
    ...over,
  });
  const refusal = async (m: Outgoing, d = deps()) => {
    const r = await send(m, d);
    return r.status === "refused" ? r.reasons.join("; ") : r.status;
  };
  beforeEach(() => channel.mockClear());

  it("sends a cleared, approved message and records it", async () => {
    expect(await send(message(), deps())).toEqual({ status: "sent", id: "msg-1" });
    expect(sentLog()).toHaveLength(1);
  });

  it("never sends the 41st email of the day from a capped domain, whoever asks", async () => {
    for (let i = 0; i < 40; i++) expect((await send(message({ email: `p${i}@co${i}.com` }), deps())).status).toBe("sent");
    expect(await refusal(message({ email: "p40@co40.com" }))).toMatch(/hard cap of 40/);
    const other = { ...profile, id: "lee" };
    expect(await refusal(message({ email: "p41@co41.com" }), deps({ profile: other }))).toMatch(/hard cap of 40/);
    expect(channel).toHaveBeenCalledTimes(40);
    // Other domains and tomorrow are unaffected.
    expect((await send(message({ from: "dana@yourco-mail.com", email: "p42@co42.com" }), deps())).status).toBe("sent");
    expect((await send(message({ email: "p43@co43.com" }), deps({ now: () => new Date(NOW.getTime() + 86_400_000) }))).status).toBe("sent");
  });

  it("caps each mailbox, each LinkedIn account and the people per company", async () => {
    for (let i = 0; i < 3; i++) await send(message({ from: "dana@yourco-mail.com", email: `m${i}@box${i}.com` }), deps());
    expect(await refusal(message({ from: "dana@yourco-mail.com", email: "m3@box3.com" }))).toMatch(/daily cap of 3/);
    for (let i = 0; i < 2; i++) await send(message({ channel: "linkedin", from: "dana-lee", email: `l${i}@li${i}.com` }), deps());
    expect(await refusal(message({ channel: "linkedin", from: "dana-lee", email: "l2@li2.com" }))).toMatch(/LinkedIn account/);
    await send(message({ email: "a@bigco.com" }), deps());
    await send(message({ email: "b@eu.bigco.com" }), deps());
    expect(await refusal(message({ email: "c@bigco.com" }))).toMatch(/already contacting 2 people/);
    expect((await send(message({ email: "a@bigco.com" }), deps())).status).toBe("sent");
  });

  it("refuses without approval, from a foreign address, to a CRM company, or with no way to send", async () => {
    expect(await refusal(message(), deps({ approved: () => false }))).toMatch(/no recorded approval/);
    expect(await refusal(message({ from: "ceo@yourco.com" }))).toMatch(/not a mailbox of sender dana/);
    expect(await refusal(message({ email: "x@customer.com" }))).toBe("customer");
    expect(await refusal(message({ email: "x@gmail.com" }))).toMatch(/no company domain/);
    expect(await refusal(message({ channel: "x", from: "nobody" }))).toMatch(/not the X account/);
    expect(await refusal(message(), deps({ channels: {} }))).toMatch(/no way to send on email/);
    expect(channel).not.toHaveBeenCalled();
  });

  it("cannot send on a dry run, and writes down what it would have sent", async () => {
    const dry = deps({ cfg: { ...cfg, dryRun: true } });
    expect(await send(message(), dry)).toEqual({ status: "dry-run" });
    expect(await send(message({ dryRun: true, email: "two@fresh2.com" }), deps())).toEqual({ status: "dry-run" });
    expect(channel).not.toHaveBeenCalled();
    expect(sentLog()).toHaveLength(0);
    expect(dryRunLog().map((r) => [r.from, r.email, r.body])).toEqual([["dana@yourco.com", "lead@fresh.com", "hello"], ["dana@yourco.com", "two@fresh2.com", "hello"]]);
    // A dry run still shows a refusal.
    expect(await refusal(message({ email: "x@customer.com" }), dry)).toBe("customer");
  });

  it("is dry unless the config says dry_run: false", () => {
    expect(parseOutboundConfig("").dryRun).toBe(true);
    expect(parseOutboundConfig("dry_run: no thanks").dryRun).toBe(true);
    expect(parseOutboundConfig("dry_run: false").dryRun).toBe(false);
  });

  it("honours kill switches at global, company and contact level", async () => {
    stop("contact", "Lead@Fresh.com", "asked to stop");
    expect(await refusal(message())).toMatch(/contact stop: asked to stop/);
    expect((await send(message({ email: "colleague@fresh.com" }), deps())).status).toBe("sent");
    stop("company", "https://www.fresh.com", "partner");
    expect(await refusal(message({ email: "later.hire@eu.fresh.com" }))).toMatch(/company stop \(fresh.com\): partner/);
    stop("global", undefined, "bounce spike");
    expect(await refusal(message({ email: "z@elsewhere.com" }))).toMatch(/global stop: bounce spike/);
    resume("global");
    expect((await send(message({ email: "z@elsewhere.com" }), deps())).status).toBe("sent");
    resume("company", "fresh.com");
    resume("contact", "lead@fresh.com");
    expect((await send(message(), deps())).status).toBe("sent");
  });
});

describe("ledger", () => {
  const base = { sender: "dana", name: "Sam Rivera", company: "Fresh", source: "list-scout" };

  it("keeps one row per person and one sender per company", () => {
    const p = addProspect({ ...base, email: "Sam@Fresh.com" }, "list-scout")!;
    expect(p).toMatchObject({ status: "found", domain: "fresh.com", email: "sam@fresh.com" });
    expect(addProspect({ ...base, email: "sam@fresh.com" }, "list-scout")).toBeNull();
    expect(addProspect({ ...base, sender: "lee", name: "Ada", email: "ada@eu.fresh.com" }, "list-scout")).toBeNull();
    expect(addProspect({ ...base, name: "Ada", email: "ada@eu.fresh.com" }, "list-scout")).not.toBeNull();
    expect(() => addProspect({ ...base, email: "x@gmail.com" }, "list-scout")).toThrow(/company domain/);
  });

  it("only moves a prospect along the line", () => {
    const p = addProspect({ ...base, email: "sam@fresh.com" }, "list-scout")!;
    expect(() => advance(p.id, "sent", "sender")).toThrow(/cannot go from found to sent/);
    expect(advance(p.id, "cleared", "gatekeeper").history).toHaveLength(2);
    advance(p.id, "excluded", "gatekeeper", "open deal");
    expect(() => advance(p.id, "enriched", "enricher")).toThrow();
  });
});
