// web-bot-auth.ts — sign this agent's browser requests to the shop (Web Bot Auth, RFC 9421).
//
// Why: a shop's CDN (Cloudflare and others) can then tell "a Z-ZERO agent, verified by
// signature" apart from an anonymous bot, instead of guessing from the User-Agent.
//
// How: the signing key is Z-ZERO's operator key and it stays on the Z-ZERO server. For each
// shop host this browser talks to, we ask POST /api/agent-signature (Passport Key) once and
// get back Signature-Agent / Signature-Input / Signature values, valid ~5 minutes. They cover
// only "@authority" and "signature-agent", so one answer serves every request to that host.
//
// Uses route.fallback, so other route handlers (and tests) still see the request.
// Never in the way of a purchase: any failure (feature off on the server, network, timeout)
// means the request simply goes out unsigned, exactly as before.
// Off switch for this machine: Z_ZERO_WEB_BOT_AUTH=off.
//
// Scope: only hosts of the checkout's own site (shop.example, checkout.shop.example) —
// not analytics, fonts or payment-iframe hosts, and never the Z-ZERO API itself.

import type { BrowserContext } from "playwright";
import { resolveApiBaseUrl } from "./api-base.js";
import { getPassportKey } from "./key-store.js";
import { CURRENT_MCP_VERSION } from "../version.js";

export interface AgentSignature {
    signature_agent: string;
    signature_input: string;
    signature: string;
    expires: number;
}

const FETCH_TIMEOUT_MS = 3_000;
const REUSE_MARGIN_S = 30;

// Common two-label public suffixes, so "shop.co.uk" is the site, not "co.uk".
const SECOND_LEVEL = new Set([
    "co.uk", "org.uk", "com.au", "net.au", "co.nz", "co.jp", "com.br", "com.mx",
    "co.za", "com.sg", "com.vn", "co.in", "com.tr", "com.hk", "com.tw", "co.kr",
]);

export function siteOf(hostname: string): string {
    const labels = hostname.toLowerCase().replace(/\.$/, "").split(".");
    if (labels.length <= 2) return labels.join(".");
    const last2 = labels.slice(-2).join(".");
    return SECOND_LEVEL.has(last2) ? labels.slice(-3).join(".") : last2;
}

export function inScope(hostname: string, site: string): boolean {
    const h = hostname.toLowerCase();
    return h === site || h.endsWith(`.${site}`);
}

export function disabledByEnv(): boolean {
    return /^(off|0|false|no)$/i.test(process.env.Z_ZERO_WEB_BOT_AUTH ?? "");
}

const cache = new Map<string, AgentSignature>();
const inflight = new Map<string, Promise<AgentSignature | null>>();
let serverSaysOff = false;

/** Test hook. */
export function _resetWebBotAuth() { cache.clear(); inflight.clear(); serverSaysOff = false; }

type FetchFn = typeof fetch;

/** A signature for requests to `authority` (host[:port]), or null — never throws. */
export async function signatureFor(authority: string, fetchFn: FetchFn = fetch, nowS = () => Math.floor(Date.now() / 1000)): Promise<AgentSignature | null> {
    if (serverSaysOff || disabledByEnv()) return null;
    const hit = cache.get(authority);
    if (hit && hit.expires - REUSE_MARGIN_S > nowS()) return hit;
    const pending = inflight.get(authority);
    if (pending) return pending;

    const p = (async (): Promise<AgentSignature | null> => {
        const key = getPassportKey();
        if (!key) return null;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
        try {
            const res = await fetchFn(`${resolveApiBaseUrl().replace(/\/$/, "")}/api/agent-signature`, {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${key}`,
                    "Content-Type": "application/json",
                    "X-MCP-Version": CURRENT_MCP_VERSION,
                },
                body: JSON.stringify({ authority }),
                redirect: "manual",
                signal: ctrl.signal,
            });
            if (res.status === 404) { serverSaysOff = true; return null; }
            if (!res.ok) return null;
            const s = await res.json() as Partial<AgentSignature>;
            if (typeof s.signature_agent !== "string" || typeof s.signature_input !== "string"
                || typeof s.signature !== "string" || typeof s.expires !== "number") return null;
            const sig = s as AgentSignature;
            cache.set(authority, sig);
            return sig;
        } catch {
            return null;
        } finally {
            clearTimeout(timer);
            inflight.delete(authority);
        }
    })();
    inflight.set(authority, p);
    return p;
}

/** Sign requests from this browser context to the checkout's own site. Never throws. */
export async function attachWebBotAuth(context: BrowserContext, checkoutUrl: string): Promise<void> {
    if (disabledByEnv()) return;
    let site: string;
    try {
        const u = new URL(checkoutUrl);
        if (u.protocol !== "https:") return;
        site = siteOf(u.hostname);
    } catch {
        return;
    }
    let apiHost = "";
    try { apiHost = new URL(resolveApiBaseUrl()).hostname; } catch { /* ignore */ }
    try {
        await context.route(
            (url) => url.protocol === "https:" && url.hostname !== apiHost && inScope(url.hostname, site),
            async (route) => {
                const req = route.request();
                let sig: AgentSignature | null = null;
                try { sig = await signatureFor(new URL(req.url()).host); } catch { sig = null; }
                if (!sig) return route.fallback().catch(() => {});
                return route.fallback({
                    headers: {
                        ...req.headers(),
                        "signature-agent": sig.signature_agent,
                        "signature-input": sig.signature_input,
                        "signature": sig.signature,
                    },
                }).catch(() => {});
            },
        );
    } catch {
        // Routing unavailable: carry on unsigned.
    }
}
