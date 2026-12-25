export interface CrmDeal {
  open: boolean;
  won: boolean;
  /** When a closed deal closed. A lost deal without one counts as lost today. */
  closedAt?: string;
}

export interface CrmCompany {
  domain: string;
  customer: boolean;
  lastContactedAt?: string;
  deals: CrmDeal[];
}

export interface CrmContact {
  email: string;
  lastContactedAt?: string;
  optedOut: boolean;
}

/** What the gatekeeper judges against: the whole CRM for the nightly mirror, or one company for a live check. */
export interface CrmSnapshot {
  takenAt: string;
  companies: CrmCompany[];
  /** Only contacts reached since the quiet cutoff, or opted out. */
  contacts: CrmContact[];
}

/** What a CRM integration exports as `crm`. */
export interface Crm {
  snapshot(quietSince: Date): Promise<CrmSnapshot>;
  lookup(domain: string, email: string | undefined, quietSince: Date): Promise<CrmSnapshot>;
}

export interface Rules {
  /** A company someone reached within this many days is off limits. */
  quietDays: number;
  /** A company that lost a deal within this many days is off limits. */
  lostDays: number;
  /** Refuse to judge against a mirror older than this. */
  mirrorMaxAgeHours: number;
}

export interface Target {
  email?: string;
  domain?: string;
}

export interface Verdict {
  ok: boolean;
  reasons: string[];
  checkedAt: string;
}

export type Channel = "email" | "linkedin" | "x";

export interface Mailbox {
  address: string;
  dailyCap: number;
}

/** One leader the engine sends as. Nothing about a sender lives in code. */
export interface SenderProfile {
  id: string;
  name: string;
  title: string;
  company: string;
  signature: string;
  mailboxes: Mailbox[];
  linkedin?: { account: string; dailyCap: number };
  x?: { handle: string };
  icp: string[];
  notify?: { slackChannel?: string };
}

export interface OutboundConfig {
  /** True until you turn it off: every check runs, nothing is sent. */
  dryRun: boolean;
  crm: string;
  rules: Rules;
  /** Hard daily email limit per sending domain, across every sender. */
  domainCaps: Record<string, number>;
  maxPeoplePerCompany: number;
}
