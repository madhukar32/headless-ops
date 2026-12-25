import { getIntegration, loadIntegrations, notEnabledReason } from "../integrations.ts";
import { loadOutboundConfig, loadSenders } from "./config.ts";
import { gate, loadMirror, quietSince, saveMirror } from "./gatekeeper.ts";
import { dryRunLog, sentLog } from "./send.ts";
import { listStops, resume, stop, type StopLevel } from "./stops.ts";
import type { Crm } from "./types.ts";

export const OUTBOUND_USAGE = `  gtm outbound status                      dry-run flag, CRM mirror age, stops, today's sends
  gtm outbound mirror                      copy what the gatekeeper needs from the CRM (run nightly)
  gtm outbound check <domain|email>        would the gatekeeper let us contact them, and why not
  gtm outbound stop global|company|contact [domain|email] [reason]
  gtm outbound resume global|company|contact [domain|email]`;

async function crmFor(name: string): Promise<Crm> {
  await loadIntegrations([name]);
  const crm = getIntegration(name)?.crm;
  if (!crm) throw new Error(`${notEnabledReason(name)}, or it is not a CRM`);
  return crm;
}

function level(v?: string): StopLevel {
  if (v === "global" || v === "company" || v === "contact") return v;
  throw new Error("say global, company or contact");
}

export async function outbound(args: string[]): Promise<void> {
  const [cmd, ...rest] = args;
  const cfg = loadOutboundConfig();
  switch (cmd) {
    case "status": {
      const mirror = loadMirror();
      const today = sentLog().filter((r) => new Date(r.at).toDateString() === new Date().toDateString());
      const stops = listStops();
      console.log(`mode:     ${cfg.dryRun ? "DRY RUN (nothing is sent)" : "LIVE"}`);
      console.log(`senders:  ${loadSenders().map((s) => s.id).join(", ") || "none"}`);
      console.log(`mirror:   ${mirror ? `${mirror.companies.length} companies, taken ${mirror.takenAt}` : "none. Run: pnpm gtm outbound mirror"}`);
      console.log(`stops:    ${stops.global ? `GLOBAL (${stops.global.reason})` : "no global stop"}, ${Object.keys(stops.companies).length} companies, ${Object.keys(stops.contacts).length} contacts`);
      console.log(`today:    ${today.length} sent, ${dryRunLog().length} dry-run messages on file`);
      break;
    }
    case "mirror": {
      const snapshot = await (await crmFor(cfg.crm)).snapshot(quietSince(cfg.rules));
      saveMirror(snapshot);
      console.log(`mirrored ${snapshot.companies.length} companies and ${snapshot.contacts.length} recent or opted-out contacts`);
      break;
    }
    case "check": {
      const who = rest[0];
      if (!who) throw new Error("give a domain or an email");
      const target = who.includes("@") ? { email: who } : { domain: who };
      const verdict = await gate(target, await crmFor(cfg.crm), cfg.rules);
      console.log(verdict.ok ? `clear: ${who} may be contacted` : `excluded: ${who}\n${verdict.reasons.map((r) => `  - ${r}`).join("\n")}`);
      break;
    }
    case "stop": {
      const lv = level(rest[0]);
      stop(lv, lv === "global" ? undefined : rest[1], rest.slice(lv === "global" ? 1 : 2).join(" "));
      console.log(`stopped: ${lv}${lv === "global" ? "" : ` ${rest[1]}`}`);
      break;
    }
    case "resume": {
      const lv = level(rest[0]);
      resume(lv, rest[1]);
      console.log(`resumed: ${lv}${lv === "global" ? "" : ` ${rest[1]}`}`);
      break;
    }
    default:
      throw new Error(`usage:\n${OUTBOUND_USAGE}`);
  }
}
