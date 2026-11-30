// robots.ts — a store can turn this agent away by name, in its own robots.txt.
//
// What is honoured: a group that NAMES this agent,
//     User-agent: Z-ZERO-Agent        (or: Z-ZERO)
//     Disallow: /
// If such a group disallows the page a purchase is about to open, the purchase stops
// before the browser opens: nothing is typed, and the buyer gets the link instead.
//
// What is not: the generic "User-agent: *" rules. Nearly every shop ships
// "Disallow: /cart, /checkout" there to keep search crawlers from indexing baskets; it is
// not a statement about a purchase a person asked for. (Founder decision 30/11/2026.)
// This agent does not crawl: it opens the pages one purchase needs.
//
// Never in the way of a purchase: 2 s budget, cached per origin, and anything that is not
// a readable robots.txt (network error, 403/5xx, a CDN's HTML check page, an oversized
// file) counts as "no named rule". The request says who it is (no browser User-Agent),
// and goes through the same pinned, private-address-refusing fetch as the UCP bridge.

import { safeFetch } from "../ucp_bridge.js";
import { CURRENT_MCP_VERSION } from "../version.js";

export const ROBOTS_TOKEN = "Z-ZERO-Agent";
const NAMES = new Set(["z-zero-agent", "z-zero"]);

const FETCH_BUDGET_MS = 2_000;
const MAX_BYTES = 512 * 1024;            // RFC 9309: parse at least 500 KiB
const TTL_OK_MS = 60 * 60 * 1000;
const TTL_UNREADABLE_MS = 5 * 60 * 1000; // retry soon, but not on every call

export interface Rule { allow: boolean; pattern: string }

/** Rules of every group that names this agent; null when no group does. */
export function namedRules(robotsTxt: string): Rule[] | null {
    let named = false;
    let groupIsOurs = false;
    let collectingAgents = false;
    const rules: Rule[] = [];
    for (const raw of robotsTxt.split(/\r\n|\r|\n/)) {
        const line = raw.replace(/#.*$/, "").trim();
        const colon = line.indexOf(":");
        if (colon < 1) continue;
        const key = line.slice(0, colon).trim().toLowerCase();
        const value = line.slice(colon + 1).trim();
        if (key === "user-agent") {
            if (!collectingAgents) groupIsOurs = false;   // a new group starts
            collectingAgents = true;
            if (NAMES.has(value.toLowerCase())) { groupIsOurs = true; named = true; }
        } else if (key === "allow" || key === "disallow") {
            collectingAgents = false;
            if (groupIsOurs && value !== "") rules.push({ allow: key === "allow", pattern: value });
        }
        // Other records (sitemap, crawl-delay, content-signal…) neither open nor close a group.
    }
    return named ? rules : null;
}

function patternToRegExp(pattern: string): RegExp {
    const anchored = pattern.endsWith("$");
    const body = (anchored ? pattern.slice(0, -1) : pattern)
        .split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp(`^${body}${anchored ? "$" : ""}`);
}

/** RFC 9309: the longest matching pattern decides; on a tie, allow. No match = allowed. */
export function decide(rules: Rule[], pathAndQuery: string): { allowed: boolean; matched?: string } {
    let best: Rule | null = null;
    for (const r of rules) {
        let hit = false;
        try { hit = patternToRegExp(r.pattern).test(pathAndQuery); } catch { hit = false; }
        if (!hit) continue;
        if (!best || r.pattern.length > best.pattern.length || (r.pattern.length === best.pattern.length && r.allow)) best = r;
    }
    if (!best || best.allow) return { allowed: true };
    return { allowed: false, matched: `Disallow: ${best.pattern}` };
}

export type RobotsFetcher = (robotsUrl: string) => Promise<{ status: number; contentType: string | null; body: string }>;

const defaultFetcher: RobotsFetcher = async (robotsUrl) => {
    const res = await safeFetch(robotsUrl, {
        headers: { "User-Agent": `${ROBOTS_TOKEN}/${CURRENT_MCP_VERSION} (+https://z-zero.xyz/bot)`, "Accept": "text/plain" },
    }, "robots.txt", { deadlineMs: FETCH_BUDGET_MS, maxBodyBytes: MAX_BYTES });
    return { status: res.status, contentType: res.headers.get("content-type"), body: res.status === 200 ? await res.text() : "" };
};

interface Cached { rules: Rule[] | null; until: number }
const cache = new Map<string, Cached>();

/** Test hook. */
export function _resetRobots() { cache.clear(); }

async function rulesFor(origin: string, fetcher: RobotsFetcher, now: number): Promise<Rule[] | null> {
    const hit = cache.get(origin);
    if (hit && hit.until > now) return hit.rules;
    let rules: Rule[] | null = null;
    let readable = false;
    try {
        const res = await Promise.race([
            fetcher(`${origin}/robots.txt`),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("robots.txt: over budget")), FETCH_BUDGET_MS + 250)),
        ]);
        const looksHtml = /html/i.test(res.contentType ?? "") || /^\s*</.test(res.body);
        if (res.status === 200 && !looksHtml && res.body.length <= MAX_BYTES) {
            rules = namedRules(res.body);
            readable = true;
        }
    } catch {
        // unreadable: no named rule
    }
    cache.set(origin, { rules, until: now + (readable ? TTL_OK_MS : TTL_UNREADABLE_MS) });
    return rules;
}

function originOf(hostOrUrl: string | null | undefined): string | null {
    if (!hostOrUrl) return null;
    try {
        const u = new URL(hostOrUrl.includes("://") ? hostOrUrl : `https://${hostOrUrl}`);
        return u.protocol === "https:" ? `https://${u.host}` : null;
    } catch {
        return null;
    }
}

export interface RobotsVerdict { allowed: boolean; robots_url?: string; matched?: string }

/**
 * May this agent open `checkoutUrl`? Checks the page's own origin and, when given, the
 * store the card is locked to — a Shopify checkout lives on a host whose robots.txt the
 * shop cannot edit, so the shop's word is on its main domain. Never throws.
 */
export async function robotsVerdict(
    checkoutUrl: string,
    storeDomain?: string | null,
    fetcher: RobotsFetcher = defaultFetcher,
    now: number = Date.now(),
): Promise<RobotsVerdict> {
    let path = "/";
    try {
        const u = new URL(checkoutUrl);
        path = `${u.pathname}${u.search}`;
    } catch {
        return { allowed: true };
    }
    const origins = [...new Set([originOf(checkoutUrl), originOf(storeDomain)].filter((o): o is string => !!o))];
    for (const origin of origins) {
        try {
            const rules = await rulesFor(origin, fetcher, now);
            if (!rules) continue;
            const verdict = decide(rules, path);
            if (!verdict.allowed) return { allowed: false, robots_url: `${origin}/robots.txt`, matched: verdict.matched };
        } catch {
            // fail open
        }
    }
    return { allowed: true };
}
