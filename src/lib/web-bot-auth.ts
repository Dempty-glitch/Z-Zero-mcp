// web-bot-auth.ts — sign this agent's requests to the shop (Web Bot Auth, RFC 9421).
//
// Why: a shop's CDN (Cloudflare and others) can then tell "a Z-ZERO agent, verified by
// signature" apart from an anonymous bot, instead of guessing from the User-Agent.
//
// How: the signing key is Z-ZERO's operator key and it stays on the Z-ZERO server. For a
// shop host, POST /api/agent-signature (Passport Key) returns a batch of signatures, each
// with its own nonce, valid ~5 minutes. One signature is spent per request, so no nonce is
// ever sent twice (a verifier may count a repeated nonce as a replay).
//
// What gets signed: page loads and the page's own XHR/fetch calls to the checkout's host
// (and its subdomains) — not images, scripts, fonts, third parties or the Z-ZERO API.
// The scope is the store the card is locked to (lib/domain-lock.ts), plus the host of the
// link the agent opened: a UCP continue_url on x.myshopify.com redirects to the store's own
// checkout (checkout.shop.com), and both must be signed. On shared platforms
// (x.myshopify.com, x.vercel.app) only that one store is in scope, never the platform.
//
// Never in the way of a purchase: any failure (server switched off, network, timeout,
// batch used up) means the request goes out unsigned, exactly as before. A "switched off"
// answer is remembered for 5 minutes only, so turning signing on reaches running agents.
// Off switch for this machine: Z_ZERO_WEB_BOT_AUTH=off.
// Uses route.fallback, so other route handlers (and tests) still see the request.

import type { BrowserContext } from "playwright";
import { resolveApiBaseUrl } from "./api-base.js";
import { getPassportKey } from "./key-store.js";
import { CURRENT_MCP_VERSION } from "../version.js";

export interface AgentSignature {
    signature_agent: string;
    signature_input: string;
    signature: string;
}

interface Batch {
    signature_agent: string;
    expires: number;
    left: { signature_input: string; signature: string }[];
}

const FETCH_TIMEOUT_MS = 3_000;
const REUSE_MARGIN_S = 30;
const OFF_RETRY_S = 300;
const SIGNED_TYPES = new Set(["document", "xhr", "fetch"]);

/** The store the checkout belongs to: its host without "www.". Subdomains count; parents do not. */
export function scopeOf(hostname: string): string {
    return hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
}

export function inScope(hostname: string, scope: string): boolean {
    const h = hostname.toLowerCase().replace(/\.$/, "");
    return h === scope || h.endsWith(`.${scope}`);
}

export function disabledByEnv(): boolean {
    return /^(off|0|false|no)$/i.test(process.env.Z_ZERO_WEB_BOT_AUTH ?? "");
}

const batches = new Map<string, Batch>();
const inflight = new Map<string, Promise<Batch | null>>();
let offUntil = 0;

/** Test hook. */
export function _resetWebBotAuth() { batches.clear(); inflight.clear(); offUntil = 0; }

type FetchFn = typeof fetch;
type Clock = () => number;
const nowSeconds: Clock = () => Math.floor(Date.now() / 1000);

async function fetchBatch(authority: string, fetchFn: FetchFn, now: Clock): Promise<Batch | null> {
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
        if (res.status === 404) { offUntil = now() + OFF_RETRY_S; return null; }
        if (!res.ok) return null;
        const b = await res.json() as { signature_agent?: unknown; expires?: unknown; signatures?: unknown };
        if (typeof b.signature_agent !== "string" || typeof b.expires !== "number" || !Array.isArray(b.signatures)) return null;
        const left = b.signatures.filter((s): s is { signature_input: string; signature: string } =>
            !!s && typeof s.signature_input === "string" && typeof s.signature === "string");
        if (left.length === 0) return null;
        return { signature_agent: b.signature_agent, expires: b.expires, left };
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/** One unused signature for a request to `authority` (host[:port]), or null — never throws. */
export async function nextSignature(authority: string, fetchFn: FetchFn = fetch, now: Clock = nowSeconds): Promise<AgentSignature | null> {
    if (disabledByEnv() || now() < offUntil) return null;
    // Up to two fetches: the batch we waited for may be used up by other requests first.
    for (let attempt = 0; attempt < 3; attempt++) {
        const b = batches.get(authority);
        if (b && b.expires - REUSE_MARGIN_S > now()) {
            const s = b.left.shift();
            if (s) return { signature_agent: b.signature_agent, ...s };
        }
        batches.delete(authority);
        if (attempt === 2) return null;
        let p = inflight.get(authority);
        if (!p) {
            p = fetchBatch(authority, fetchFn, now).finally(() => inflight.delete(authority));
            inflight.set(authority, p);
        }
        const fresh = await p;
        if (!fresh) return null;
        if (!batches.has(authority)) batches.set(authority, fresh);
    }
    return null;
}

/** Host of a merchant given as a domain ("shop.com") or a URL; null when unusable. */
function hostOfMerchant(merchant: string | null | undefined): string | null {
    if (!merchant) return null;
    try {
        const h = merchant.includes("://") ? new URL(merchant).hostname : merchant.split(/[/?#:]/)[0];
        return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(h) ? h : null;
    } catch {
        return null;
    }
}

/** The hosts this context signs for: the card's store and the opened link's host. */
export function scopesFor(checkoutUrl: string, merchantDomain?: string | null): string[] {
    const scopes = new Set<string>();
    try {
        const u = new URL(checkoutUrl);
        if (u.protocol === "https:") scopes.add(scopeOf(u.hostname));
    } catch { /* ignore */ }
    const m = hostOfMerchant(merchantDomain);
    if (m) scopes.add(scopeOf(m));
    return [...scopes];
}

const logged = new Set<string>();

/** Sign this context's page loads and XHR/fetch to the card's store. Never throws. */
export async function attachWebBotAuth(context: BrowserContext, checkoutUrl: string, merchantDomain?: string | null): Promise<void> {
    if (disabledByEnv()) return;
    const scopes = scopesFor(checkoutUrl, merchantDomain);
    if (scopes.length === 0) return;
    let apiHost = "";
    try { apiHost = new URL(resolveApiBaseUrl()).hostname; } catch { /* ignore */ }
    try {
        await context.route(
            (url) => url.protocol === "https:" && url.hostname !== apiHost && scopes.some((s) => inScope(url.hostname, s)),
            async (route) => {
                const req = route.request();
                let sig: AgentSignature | null = null;
                if (SIGNED_TYPES.has(req.resourceType())) {
                    try { sig = await nextSignature(new URL(req.url()).host); } catch { sig = null; }
                }
                if (!sig) return route.fallback().catch(() => {});
                const host = new URL(req.url()).host;
                if (!logged.has(host)) {
                    logged.add(host);
                    // stderr = the MCP log in the client; host only, no signature, no key.
                    console.error(`[WEB-BOT-AUTH] signing requests to ${host}`);
                }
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
