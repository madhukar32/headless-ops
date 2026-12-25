import { domainOf } from "../signals.ts";

/** Two-part endings that are registries, not companies. A match on one of these would block a whole country. */
const SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "com.au", "net.au", "co.jp", "ne.jp", "or.jp", "ad.jp", "com.br", "co.in", "co.nz",
  "com.mx", "com.sg", "co.kr", "com.cn", "com.tw", "co.za", "com.tr", "com.ar", "co.il", "com.hk",
]);

/** `HTTPS://www.Acme.com/about` -> `acme.com`. Undefined when it is not a domain. */
export function normalizeDomain(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const d = raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#:].*$/, "")
    .replace(/^www\./, "")
    .replace(/\.$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d) ? d : undefined;
}

/** The company domain behind an email. Undefined for free mail, which names no company. */
export function companyDomainOf(email: unknown): string | undefined {
  return typeof email === "string" ? normalizeDomain(domainOf(email.trim())) : undefined;
}

function isRegistry(d: string): boolean {
  return !d.includes(".") || SUFFIXES.has(d);
}

/** Equal, or one is a subdomain of the other: `mail.acme.com` and `acme.com` are one company. */
export function sameCompany(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return long.endsWith(`.${short}`) && !isRegistry(short);
}

/** `a.b.acme.com` -> [`a.b.acme.com`, `b.acme.com`, `acme.com`]. */
export function withParents(domain: string): string[] {
  const out = [domain];
  let d = domain;
  while (d.split(".").length > 2) {
    d = d.slice(d.indexOf(".") + 1);
    if (isRegistry(d)) break;
    out.push(d);
  }
  return out;
}
