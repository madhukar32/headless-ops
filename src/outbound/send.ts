import { resolve } from "node:path";
import { DATA_DIR } from "../env.ts";
import { appendJsonl, readJsonl } from "../persist.ts";
import { companyDomainOf, normalizeDomain, sameCompany } from "./domain.ts";
import { stoppedBy } from "./stops.ts";
import type { Channel, OutboundConfig, SenderProfile, Verdict } from "./types.ts";

const SENT = resolve(DATA_DIR, "outbound", "sent.jsonl");
const DRY = resolve(DATA_DIR, "outbound", "dry-run.jsonl");

export interface Outgoing {
  channel: Channel;
  /** The mailbox for email, the account for LinkedIn and X. Must belong to the sender profile. */
  from: string;
  /** The prospect's email. Every channel needs it, because the CRM check runs on it. */
  email: string;
  companyDomain?: string;
  /** Where the message goes when that is not the email: a LinkedIn profile, an X handle. */
  address?: string;
  subject?: string;
  body: string;
  /** The approved template this was filled from, or the approval of a reply to a lead. */
  approval: { templateId: string } | { replyApprovalId: string };
  /** Ask for a dry run of this one message. The config can force it for all. */
  dryRun?: boolean;
}

export interface SendRecord {
  at: string;
  sender: string;
  channel: Channel;
  from: string;
  email: string;
  companyDomain: string;
  approval: Outgoing["approval"];
  subject?: string;
  body?: string;
  id?: string;
}

export interface SendDeps {
  cfg: OutboundConfig;
  profile: SenderProfile;
  /** The CRM check. It runs here, right before the send, never earlier. */
  gate: (target: { email: string; domain?: string }) => Promise<Verdict>;
  /** Did a person approve this exact template or reply? */
  approved: (message: Outgoing) => boolean;
  /** One function per channel that can really send. A channel without one cannot send. */
  channels: Partial<Record<Channel, (message: Outgoing) => Promise<{ id: string }>>>;
  now?: () => Date;
}

export type SendResult = { status: "sent"; id: string } | { status: "dry-run" } | { status: "refused"; reasons: string[] };

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

export function sentLog(): SendRecord[] {
  return readJsonl<SendRecord>(SENT);
}

export function dryRunLog(): SendRecord[] {
  return readJsonl<SendRecord>(DRY);
}

function fromProblem(m: Outgoing, profile: SenderProfile): string | null {
  const from = m.from.trim().toLowerCase();
  if (m.channel === "email") return profile.mailboxes.some((b) => b.address === from) ? null : `${from} is not a mailbox of sender ${profile.id}`;
  if (m.channel === "linkedin") return profile.linkedin?.account === m.from ? null : `${m.from} is not the LinkedIn account of sender ${profile.id}`;
  return profile.x?.handle === m.from ? null : `${m.from} is not the X account of sender ${profile.id}`;
}

/** Daily limits per mailbox, per sending domain and per LinkedIn account, and people per company. */
function capProblem(m: Outgoing, companyDomain: string, deps: SendDeps, now: Date): string | null {
  const log = sentLog();
  const today = log.filter((r) => sameDay(new Date(r.at), now));
  const from = m.from.trim().toLowerCase();
  if (m.channel === "email") {
    const box = deps.profile.mailboxes.find((b) => b.address === from)!;
    if (today.filter((r) => r.channel === "email" && r.from === from).length >= box.dailyCap) return `${from} reached its daily cap of ${box.dailyCap}`;
    const sendingDomain = from.slice(from.indexOf("@") + 1);
    const cap = deps.cfg.domainCaps[sendingDomain];
    // Across every sender: the cap protects the domain, not a person.
    if (cap !== undefined && today.filter((r) => r.channel === "email" && r.from.endsWith(`@${sendingDomain}`)).length >= cap) {
      return `${sendingDomain} reached its hard cap of ${cap} emails a day`;
    }
  }
  if (m.channel === "linkedin") {
    const cap = deps.profile.linkedin!.dailyCap;
    if (today.filter((r) => r.channel === "linkedin" && r.from === m.from).length >= cap) return `LinkedIn account reached its daily cap of ${cap}`;
  }
  const month = now.getTime() - 30 * 86_400_000;
  const people = new Set(log.filter((r) => Date.parse(r.at) >= month && sameCompany(r.companyDomain, companyDomain)).map((r) => r.email));
  if (!people.has(m.email.trim().toLowerCase()) && people.size >= deps.cfg.maxPeoplePerCompany) {
    return `already contacting ${people.size} people at ${companyDomain}`;
  }
  return null;
}

/**
 * The only way a message leaves. Code, not a model: it cannot be talked into anything.
 * Every check runs on a dry run too, so a dry run shows what a real one would do.
 */
export async function send(message: Outgoing, deps: SendDeps): Promise<SendResult> {
  const now = deps.now?.() ?? new Date();
  const email = message.email.trim().toLowerCase();
  const companyDomain = normalizeDomain(message.companyDomain) ?? companyDomainOf(email);
  const target = { email, domain: companyDomain };
  const reasons: string[] = [];

  const from = fromProblem(message, deps.profile);
  if (from) reasons.push(from);
  if (!companyDomain) reasons.push("no company domain to check");
  if (!message.body.trim()) reasons.push("empty message");
  const stopped = stoppedBy(target);
  if (stopped) reasons.push(stopped);
  if (!deps.approved(message)) reasons.push("no recorded approval for this message");
  if (reasons.length) return { status: "refused", reasons };

  const verdict = await deps.gate(target);
  if (!verdict.ok) return { status: "refused", reasons: verdict.reasons };
  const cap = capProblem(message, companyDomain!, deps, now);
  if (cap) return { status: "refused", reasons: [cap] };

  const record: SendRecord = {
    at: now.toISOString(),
    sender: deps.profile.id,
    channel: message.channel,
    from: message.from.trim().toLowerCase(),
    email,
    companyDomain: companyDomain!,
    approval: message.approval,
  };
  if (deps.cfg.dryRun || message.dryRun) {
    appendJsonl(DRY, { ...record, subject: message.subject, body: message.body });
    return { status: "dry-run" };
  }
  const channel = deps.channels[message.channel];
  if (!channel) return { status: "refused", reasons: [`no way to send on ${message.channel} is set up`] };
  const { id } = await channel(message);
  appendJsonl(SENT, { ...record, id });
  return { status: "sent", id };
}
