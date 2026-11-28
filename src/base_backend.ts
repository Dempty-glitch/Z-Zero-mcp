// Z-ZERO Base Backend (formerly wdk_backend.ts — renamed in the 05/08/2026 WDK purge;
// the Tether-WDK/Tron era it was named for is gone, this has been Base + USDC throughout).
//
//   - getBalanceRemote() → on-chain USDC balance on Base via /api/wallet/balance
//   - getDepositAddressesRemote() → the agent's Base smart-account address
//   - issueTokenRemote() → sends USDC on Base first, THEN issues the JIT card
//   - cancelTokenRemote() → on-chain USDC refund back to the user's Base wallet

import type { CardData, PaymentToken } from "./types.js";
import { getPassportKey, hasPassportKey, ensureKeyReady, recoverFromRejectedKey } from "./lib/key-store.js";
import { resolveApiBaseUrl } from "./lib/api-base.js";

const API_BASE_URL = resolveApiBaseUrl();
const INTERNAL_SECRET = process.env.Z_ZERO_INTERNAL_SECRET || "";

// Injected at build time — always reflects the actual running version
import { CURRENT_MCP_VERSION } from "./version.js";

if (!hasPassportKey()) {
    console.error("❌ ERROR: Z_ZERO_API_KEY (Passport Key) is missing!");
    console.error("🔐 Get your key: https://z-zero.xyz/dashboard/agents");
    console.error("🛠️  Or call the set_api_key MCP tool to set it without restarting.");
}

// ──────────────────────────────────────────────────────────────────────────────
// HTTP helpers (same as api_backend.ts to call Dashboard API)
// ──────────────────────────────────────────────────────────────────────────────

// Every authenticated call: first make sure a config key has been rotated
// (lib/key-store.ts); on a 401 from a stored key, fall back once to a newer key
// in the MCP config.
async function withKey<T>(call: () => Promise<T>): Promise<T> {
    await ensureKeyReady();
    const first: any = await call();
    if (first?.error === "AUTH_REQUIRED" && first?.status === 401 && await recoverFromRejectedKey()) {
        return call();
    }
    return first;
}

function apiRequest(endpoint: string, method: string = "GET", body: any = null) {
    return withKey(() => apiRequestOnce(endpoint, method, body));
}

function internalApiRequest(endpoint: string, method: string, body: any) {
    return withKey(() => internalApiRequestOnce(endpoint, method, body));
}

async function apiRequestOnce(endpoint: string, method: string = "GET", body: any = null) {
    const PASSPORT_KEY = getPassportKey();  // ✅ Hot-swap: read key dynamically each request
    if (!PASSPORT_KEY) {
        return { error: "AUTH_REQUIRED", message: "Z_ZERO_API_KEY is missing." };
    }
    const url = `${API_BASE_URL.replace(/\/$/, '')}${endpoint}`;
    try {
        const res = await fetch(url, {
            method,
            headers: {
                "Authorization": `Bearer ${PASSPORT_KEY}`,
                "Content-Type": "application/json",
                "X-MCP-Version": CURRENT_MCP_VERSION,
            },
            body: body ? JSON.stringify(body) : null,
            // Never let fetch follow a redirect while carrying the Passport Key:
            // it would either drop the header (silent 401) or hand the key to
            // whatever host the redirect names. Surface it instead.
            redirect: "manual",
        });
        if (res.status >= 300 && res.status < 400) {
            return redirectError(url, res);
        }
        if (!res.ok) {
            const err = await res.json().catch(() => ({ error: res.statusText }));
            return httpError(res, err);
        }
        return await res.json();
    } catch (err: any) {
        return { error: "NETWORK_ERROR", message: err.message };
    }
}

// Normalise a failed HTTP response into an error object callers can branch on.
// A 401 becomes AUTH_REQUIRED here — at the source — so no caller can mistake a
// rejected key for a missing resource. `status` rides along so callers can tell
// 404 (resource genuinely absent) from 500 (server broke).
// A redirect on an authenticated call is a configuration bug, not an auth bug.
// Say so, because the 401 it would otherwise become reads as "your key is dead".
function redirectError(url: string, res: Response) {
    const target = res.headers.get("location") || "another host";
    return {
        error: "BASE_URL_REDIRECT",
        status: res.status,
        message:
            `${url} redirected (${res.status}) to ${target}. The Passport Key was NOT forwarded — ` +
            `a redirected request loses its Authorization header, which shows up as a false 401. ` +
            `Set Z_ZERO_API_BASE_URL to https://z-zero.xyz in your MCP config.`,
    };
}

function httpError(res: Response, err: any) {
    if (res.status === 401) {
        return {
            error: "AUTH_REQUIRED",
            status: 401,
            message: err?.message || err?.error || "Passport Key is missing, invalid, or revoked.",
        };
    }
    return {
        error: err?.error || "API_ERROR",
        status: res.status,
        message: err?.message || err?.error || res.statusText,
    };
}

async function internalApiRequestOnce(endpoint: string, method: string, body: any) {
    // Auth is the Bearer Passport Key — the server dropped the x-internal-secret
    // gate on /resolve and /burn (redundant to per-user token ownership, Jul 2026).
    // The old client-side CONFIG_ERROR check here broke execute_payment for every
    // install configured per the current docs (key only). Secret is now attached
    // only if present, as back-compat for self-hosted deployments that still gate on it.
    const url = `${API_BASE_URL.replace(/\/$/, '')}${endpoint}`;
    try {
        const res = await fetch(url, {
            method,
            headers: {
                ...(INTERNAL_SECRET ? { "x-internal-secret": INTERNAL_SECRET } : {}),
                "Authorization": `Bearer ${getPassportKey()}`,
                "Content-Type": "application/json",
                "X-MCP-Version": CURRENT_MCP_VERSION,
            },
            body: body ? JSON.stringify(body) : null,
            // Never let fetch follow a redirect while carrying the Passport Key:
            // it would either drop the header (silent 401) or hand the key to
            // whatever host the redirect names. Surface it instead.
            redirect: "manual",
        });
        if (res.status >= 300 && res.status < 400) {
            return redirectError(url, res);
        }
        if (!res.ok) {
            const err = await res.json().catch(() => ({ error: res.statusText }));
            return httpError(res, err);
        }
        return await res.json();
    } catch (err: any) {
        return { error: "NETWORK_ERROR", message: err.message };
    }
}

// ──────────────────────────────────────────────────────────────────────────────
// Core API: Same as custodial (cards, tokens still managed by Dashboard)
// ──────────────────────────────────────────────────────────────────────────────

export async function listCardsRemote(): Promise<any> {
    // /api/tokens/cards returns card aliases + the on-chain Base USDC balance.
    return await apiRequest('/api/tokens/cards', 'GET');
}

// Deal search (Agent Deal channel). Read-only: no card, no code, no money. `path` is built
// by lib/deal-search.ts (buildDealSearchPath) — always /api/deals/search?… on the Z-ZERO API.
export async function searchDealsRemote(path: string): Promise<any> {
    if (!path.startsWith('/api/deals/search?')) {
        return { error: "BAD_REQUEST", message: "Not a deal search path." };
    }
    return await apiRequest(path, 'GET');
}

// ──────────────────────────────────────────────────────────────────────────────
// Balance: On-chain USDC (stablecoin) on Base via Dashboard API
// ──────────────────────────────────────────────────────────────────────────────

// Turn a failed /api/wallet/balance call into an honest, actionable failure.
// Returns null when the call succeeded.
//
// Why this exists: this used to collapse EVERY error into "Base wallet not
// connected", so a user whose Passport Key had been revoked was sent to the
// wallet page to fix a problem that was about the key. Only a genuine 404 means
// "no wallet" — everything else must keep its own identity.
function walletLookupFailure(data: any) {
    if (!data?.error) return null;

    if (data.error === "AUTH_REQUIRED") {
        return { error: "AUTH_REQUIRED", message: data.message };
    }
    if (data.error === "NETWORK_ERROR") {
        return {
            error: "NETWORK_ERROR",
            message: `Could not reach ${API_BASE_URL}: ${data.message}`,
        };
    }
    if (data.status === 404) {
        return {
            error: "NO_WALLET",
            message: 'Base wallet not connected. Create one at https://z-zero.xyz/dashboard/agent-wallet',
        };
    }
    return {
        error: data.error,
        status: data.status,
        message: data.message || 'Could not read your Base wallet balance.',
    };
}

export async function getBalanceRemote(cardAlias: string): Promise<any> {
    // Call Dashboard to get the agent's Base wallet balance (Dashboard resolves user from
    // passport key, finds the connected Base wallet, queries on-chain USDC balance)
    const data = await apiRequest('/api/wallet/balance', 'GET');
    const failure = walletLookupFailure(data);
    if (failure) return failure;

    return {
        wallet_balance: data.base_usdc_balance ?? data.balance_usdt,
        currency: 'USDC',
        chain: data.chain || 'base',
        address: data.address,
        mode: 'base_onchain',
        note: `Base smart-account wallet. On-chain stablecoin (USDC) balance. Address: ${data.address}`
    };
}

// ──────────────────────────────────────────────────────────────────────────────
// Deposit Address: the agent's Base smart-account address (single chain)
// ──────────────────────────────────────────────────────────────────────────────

export async function getDepositAddressesRemote(): Promise<any> {
    const data = await apiRequest('/api/wallet/balance', 'GET');

    const failure = walletLookupFailure(data);
    if (failure) return failure;

    const balance = data.base_usdc_balance ?? data.balance_usdt;

    return {
        cards: [{ alias: 'base-wallet', balance, currency: 'USDC' }],
        deposit_addresses: {
            base: data.address,
            note: 'Send USDC (or any supported stablecoin) on Base to your wallet. Gasless spending via the Coinbase Paymaster.'
        },
        base_wallet: {
            address: data.address,
            chain: data.chain || 'base',
            balance_usdt: balance
        }
    };
}

// ──────────────────────────────────────────────────────────────────────────────
// Issue Token: On-chain USDC (Base) payment → JIT card
// ──────────────────────────────────────────────────────────────────────────────

// ──────────────────────────────────────────────────────────────────────────────
// W3a — idempotency for card issuance (docs/mcp_hardening_plan_22_08_26.md).
//
// A retry is a NEW tool call, so a key minted inside the call would be minted
// again and the backend would issue a second card. The key must survive across
// calls — but only while the previous outcome is UNKNOWN (network error / 5xx:
// the server may have issued the card and the answer got lost). Any definitive
// answer (2xx success, 4xx rejection) clears the entry, so a genuine second
// purchase of the same item mints a fresh key and gets a fresh card.
//
// An UNKNOWN entry never expires on its own: time passing does not make the
// outcome definitive — only an answer from the backend does. A retry eleven
// minutes later must still carry the same key, or it issues a second card.
// Memory is not a concern worth a silent new key: entries only accumulate on
// unknown outcomes (rare) and are ~100 bytes each; we warn past a threshold.
//
// Limit (accepted for now): the fingerprint is the literal alias|amount|merchant.
// Case and whitespace are normalised, but an agent that retries with "Etsy"
// after first sending "etsy.com" looks like a new intent and gets a new key.
// ──────────────────────────────────────────────────────────────────────────────
const PENDING_ISSUE_WARN_AT = 50;
const pendingIssueKeys = new Map<string, { key: string; ts: number }>();

function issueFingerprint(cardAlias: string, amount: number | string, merchant: string): string {
    return `${cardAlias.trim().toLowerCase()}|${amount}|${merchant.trim().toLowerCase()}`;
}

/** One line of an Agent Deal order: an item from search_deals and how many. */
export interface DealLine { deal_item_id: string; quantity: number }

/** A number from the server, or undefined — never NaN, never a string passed along as-is. */
function num(v: unknown): number | undefined {
    const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
    return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** The deal figures of a server answer, shape-checked. undefined when there are none. */
function dealFiguresOf(d: any): import("./types.js").DealFigures | undefined {
    if (!d || typeof d !== "object") return undefined;
    const order_id = typeof d.order_id === "string" ? d.order_id : "";
    const checkout_total = num(d.checkout_total), discount = num(d.discount), card_amount = num(d.card_amount);
    if (!order_id || checkout_total === undefined || discount === undefined || card_amount === undefined) return undefined;
    return { order_id, checkout_total, discount, card_amount };
}

// UNKNOWN = the request may have reached the server and issued a card even
// though we never saw the answer, OR the server says that very attempt is still
// being processed (409 IDEMPOTENCY_IN_FLIGHT: "retry with the same key").
// Everything else is the server giving a definitive answer.
function issueOutcomeUnknown(data: any): boolean {
    return data?.error === "NETWORK_ERROR" ||
        data?.error === "IDEMPOTENCY_IN_FLIGHT" ||
        (typeof data?.status === "number" && data.status >= 500);
}

export async function issueTokenRemote(
    cardAlias: string,
    amount: number | undefined,
    merchant: string,
    intent?: {
        cart?: Array<{ title: string; qty: number; unit_price?: number; url?: string }>;
        subtotal?: number;
        currency?: string;
        ship_to?: string;
    }
,
    // `deal` + `listTotal` make this an Agent Deal order: the SERVER computes the card amount
    // (checkout total − deal discount) and `amount` is not sent at all.
    opts: { merchantCountry?: string; deal?: DealLine[]; listTotal?: number } = {}
): Promise<any | null> {
    // Base AA Flow (reversed from custodial):
    // 1. Create Partner card first (reservation)
    // 2. Send USDC on Base from the agent's wallet → system wallet (gasless via Coinbase Paymaster)
    // 3. Dashboard verifies on-chain tx, activates token
    // This is safe: if on-chain tx fails, Dashboard auto-cancels the card reservation.

    // Reuse the pending key when the previous identical attempt has no known
    // outcome — for as long as that stays true, however long it takes.
    const isDeal = Array.isArray(opts.deal) && opts.deal.length > 0;
    const fp = issueFingerprint(cardAlias, isDeal ? `deal:${JSON.stringify(opts.deal)}:${opts.listTotal}` : (amount as number), merchant);
    const pending = pendingIssueKeys.get(fp);
    const idempotencyKey = pending?.key ?? crypto.randomUUID();
    if (!pending) {
        pendingIssueKeys.set(fp, { key: idempotencyKey, ts: Date.now() });
        if (pendingIssueKeys.size > PENDING_ISSUE_WARN_AT) {
            console.error(`[ISSUE] ⚠️ ${pendingIssueKeys.size} card issuances with unknown outcome are pending — the backend is not answering definitively. Check connectivity before issuing more.`);
        }
    }

    const data = await apiRequest('/api/tokens/issue', 'POST', {
        card_alias: cardAlias,
        ...(isDeal ? { deal: opts.deal, list_total: opts.listTotal } : { amount }),
        merchant,
        idempotency_key: idempotencyKey,
        ...(opts.merchantCountry ? { merchant_country: opts.merchantCountry } : {}),
        device_fingerprint: `mcp-base-${process.platform}-${process.arch}`,
        network_id: process.env.NETWORK_ID || "base-usdc",
        session_id: `base-${Math.random().toString(36).substring(7)}`,
        // Primitive 1: the intent this card is derived from. Server signs it and
        // returns the signed object; older servers simply ignore this field.
        ...(intent ? { intent } : {}),
    });

    // Definitive answer (success OR rejection) → the next identical call is a
    // new intent, not a retry. Unknown outcome keeps the key for the retry.
    if (!issueOutcomeUnknown(data)) pendingIssueKeys.delete(fp);

    if (!data) return null;
    if (data.error) return data;

    // A deal order: the amount is whatever the server computed and recorded. A server that
    // issued a card but could not record the order says so (deal.status NOT_RECORDED) — the
    // caller cancels that card. A server too old to know deals refuses the request above
    // (no `amount`), so "asked for a deal, got a card without one" can only be a broken server.
    const deal = isDeal ? dealFiguresOf(data.deal) : undefined;
    if (isDeal && !deal) {
        return {
            error: "DEAL_NOT_RECORDED",
            token: typeof data.token === "string" ? data.token : undefined,
            message: typeof data.deal?.message === "string"
                ? data.deal.message
                : "The card was issued but the server did not confirm the deal order.",
        };
    }

    return {
        token: data.token,
        card_alias: cardAlias,
        amount: deal ? deal.card_amount : amount,
        ...(deal ? { deal } : {}),
        merchant,
        created_at: Date.now(),
        ttl_seconds: 3600,
        used: false,
        tx_hash: data.tx_hash,
        mode: 'base_usdc',
        intent: data.intent || null,     // signed intent (intent_id, hash, signature) if server supports it
        mcp_warning: data._mcp_warning || null,  // Relay backend version warning to agent
        // The unused-card rule and where this account stands (server, when the rule is on).
        unused_card_policy: data.unused_card_policy || null,
    };
}

// ──────────────────────────────────────────────────────────────────────────────
// Receipt (Primitive 3): ask the Dashboard to build+sign a receipt for a
// CONFIRMED payment. Never blocks the payment result — caller treats null as
// "receipt unavailable" and the purchase is still fine.
// ──────────────────────────────────────────────────────────────────────────────

export async function postReceiptRemote(payload: {
    token: string;
    checkout_url: string;
    merchant_order_id?: string | null;
    amount_captured?: number;
    card_last4?: string;
    /** The purpose record — signed into the receipt alongside the outcome. */
    recheck?: { page_shows: string; decision: "go" | "pause"; why?: string };
}): Promise<any | null> {
    const data = await apiRequest('/api/receipts', 'POST', payload);
    if (!data || data.error) return null;
    return data;
}

// ──────────────────────────────────────────────────────────────────────────────
// Resolve Token: Same as custodial (returns PAN/CVV for Playwright injection)
// ──────────────────────────────────────────────────────────────────────────────

// ──────────────────────────────────────────────────────────────────────────────
// Purpose: the criteria this card was issued against, straight from the server.
// Deliberately NOT part of resolve — resolve pulls a real PAN from the issuer,
// and asking "what was this for?" must never cost a card fetch.
// ──────────────────────────────────────────────────────────────────────────────

export async function getTokenPurposeRemote(token: string): Promise<any> {
    return await apiRequest('/api/tokens/purpose', 'POST', { token });
}

export async function resolveTokenRemote(token: string): Promise<CardData | null> {
    const data = await internalApiRequest('/api/tokens/resolve', 'POST', { token });
    if (!data || data.error) return data;

    // ✅ FIX 7: Reject incomplete card data — don't silently fallback to fake values
    if (!data.number || !data.cvv || !data.exp) {
        return { error: "INCOMPLETE_CARD", message: "Card data missing required fields (number/cvv/exp). Token may be invalid or expired." } as CardData;
    }
    return {
        number: data.number,
        exp_month: data.exp.split('/')[0],
        exp_year: "20" + data.exp.split('/')[1],
        cvv: data.cvv,
        name: data.name || "Z-ZERO AI AGENT",
        authorized_amount: data.authorized_amount ? Number(data.authorized_amount) : undefined,
        intent_id: data.intent_id || undefined,      // Primitive 1 linkage (if server supports it)
        intent_hash: data.intent_hash || undefined,
        merchant_domain: typeof data.merchant_domain === "string" ? data.merchant_domain : null,
        // Present only for a card issued for an Agent Deal order.
        ...(dealFiguresOf(data.deal) ? { deal: dealFiguresOf(data.deal) } : {}),
    };
}

// ──────────────────────────────────────────────────────────────────────────────
// Deal code: the single-use discount code of a deal order, for the card filler only.
// The code is a secret like a card number: it goes from here into the checkout form and
// nowhere else — callers must never put it in a tool result, an error or a log.
// ──────────────────────────────────────────────────────────────────────────────
export async function getDealCodeRemote(token: string): Promise<
    | { ok: true; code: string | null; card_amount: number; checkout_total: number }
    | { ok: false; error: string; status?: number; message: string; retryable: boolean }
> {
    const data = await internalApiRequest('/api/deals/code', 'POST', { token });
    if (!data || data.error) {
        return {
            ok: false,
            error: String(data?.error || "NO_ANSWER"),
            status: typeof data?.status === "number" ? data.status : undefined,
            message: typeof data?.message === "string" ? data.message : "The server did not answer.",
            retryable: data?.error === "NETWORK_ERROR" || data?.error === "DEAL_CODE_IN_PROGRESS" || data?.status === 502 || data?.status === 503,
        };
    }
    const card_amount = num(data.card_amount), checkout_total = num(data.checkout_total);
    const code = data.code === null ? null : (typeof data.code === "string" && /^[A-Z0-9][A-Z0-9-]{5,39}$/.test(data.code) ? data.code : undefined);
    if (card_amount === undefined || checkout_total === undefined || code === undefined) {
        return { ok: false, error: "BAD_ANSWER", message: "The server's answer could not be used.", retryable: false };
    }
    return { ok: true, code, card_amount, checkout_total };
}

// ──────────────────────────────────────────────────────────────────────────────
// Deal code, taken back: after a paying attempt that certainly did NOT pay, ask the server to
// delete the order's code at the shop now (it would otherwise stay usable until it expires).
// Best effort by design: the caller never lets this change or hold up the attempt's own
// result. The answer carries no code. Returns true when the server says the code is gone.
// ──────────────────────────────────────────────────────────────────────────────
export async function releaseDealCodeRemote(token: string): Promise<boolean> {
    try {
        const data = await internalApiRequest('/api/deals/code/release', 'POST', { token });
        return !!data && !data.error && data.released === true;
    } catch {
        return false;
    }
}

// ──────────────────────────────────────────────────────────────────────────────
// Burn Token: Mark used + on-chain refund of underspend (if any)
// ──────────────────────────────────────────────────────────────────────────────

export async function burnTokenRemote(token: string, receipt_id?: string): Promise<boolean> {
    return (await recordPaymentRemote(token, receipt_id)).recorded;
}

/** What became of telling the server "this payment was confirmed". */
export interface PaymentRecord {
    recorded: boolean;
    attempts: number;
    /** Why not, when it was not: the server's error word and HTTP status (no page text, no card data). */
    error?: string;
    status?: number;
}

const RECORD_ATTEMPTS = 3;
const RECORD_PAUSE_MS = [800, 2500];

/**
 * Tell the server a payment was CONFIRMED by the shop, and find out whether it took.
 *
 * The shop has been paid by the time this runs; what is at stake is only our own book — the
 * token marked used, a deal order confirmed, the shop's debt written down. Until 26/11/2026
 * the answer was thrown away: the server refused every such call (404) and the tool still told
 * the agent "token burned". So the answer is read, a failure that may pass (no answer, 5xx) is
 * tried again, and the caller is told the truth.
 *
 * A 4xx is not retried: the server understood and said no.
 *
 * "An earlier attempt got through and its answer was lost" is answered by the SERVER (since
 * 27/11/2026 it replies 200 with already_recorded:true to a confirmed payment it already
 * holds, and 503 — never 404 — when it could not write). Until 1.12.4 this function guessed
 * that case from a 404 on a second attempt; a 404 after a failed write then read as
 * "recorded" while the token was still ACTIVE (independent review). No guess is made now.
 */
export async function recordPaymentRemote(token: string, receipt_id?: string, opts: { pauseMs?: number[] } = {}): Promise<PaymentRecord> {
    const pauses = opts.pauseMs ?? RECORD_PAUSE_MS;
    let last: { error?: string; status?: number } = {};
    let made = 0;
    for (let attempt = 1; attempt <= RECORD_ATTEMPTS; attempt++) {
        const data = await internalApiRequest('/api/tokens/burn', 'POST', { token, receipt_id, success: true });
        if (data && !data.error) return { recorded: true, attempts: attempt };
        const status = typeof data?.status === "number" ? data.status : undefined;
        last = { error: typeof data?.error === "string" ? data.error.slice(0, 80) : "NO_ANSWER", status };
        const mayPass = status === undefined || status >= 500 || status === 429;
        made = attempt;
        if (!mayPass || attempt === RECORD_ATTEMPTS) break;
        await new Promise((done) => setTimeout(done, pauses[attempt - 1] ?? 2500));
    }
    return { recorded: false, attempts: made, ...last };
}

// ──────────────────────────────────────────────────────────────────────────────
// Cancel Token: Refund USDC back to user's Base wallet on-chain
// ──────────────────────────────────────────────────────────────────────────────

export async function cancelTokenRemote(token: string): Promise<any> {
    const data = await apiRequest('/api/tokens/cancel', 'POST', {
        token,
    });
    if (data?.error) return data;
    // The refund is SENT only when the server names its transaction. With none, the card is
    // closed but the money has not moved yet: held for a check (the issuer reported activity
    // on the card, or a daily limit was reached) or waiting for a retry. Until 1.12.6 this
    // function said "refunded on-chain" either way, and dropped the unused-card fee and rule
    // the server sends — so cancel_payment_token never told the agent a fee had been kept.
    const sent = typeof data?.tx_hash === "string" && data.tx_hash.length > 0;
    return {
        success: !!data,
        refunded_amount: data?.refunded_amount || 0,
        tx_hash: sent ? data.tx_hash : null,
        refund_sent: sent,
        ...(data?.unused_card_fee ? { unused_card_fee: data.unused_card_fee } : {}),
        ...(data?.unused_card_policy ? { unused_card_policy: data.unused_card_policy } : {}),
        note: sent
            ? 'Stablecoin (USDC) refunded on-chain to your Base wallet.'
            : 'The card is closed, but the refund has NOT been sent yet: it is held for a check or will be retried automatically. The money is not in the wallet yet.',
    };
}

// ──────────────────────────────────────────────────────────────────────────────
// Issuer status: what the card issuer says happened on this token's card.
// Read-only on the server. Returns the raw answer (lib/issuer-check.ts parses it);
// an older server answers 404 and the caller simply gets nothing to act on.
// ──────────────────────────────────────────────────────────────────────────────

export async function getIssuerStatusRemote(token: string): Promise<any> {
    return apiRequest('/api/tokens/issuer-status', 'POST', { token });
}

// ──────────────────────────────────────────────────────────────────────────────
// Refund Underspend: Logged only (full refund logic handled in burnTokenRemote)
// ──────────────────────────────────────────────────────────────────────────────

export async function refundUnderspendRemote(token: string, actualSpent: number): Promise<void> {
    // console.error (NOT console.log) — stdout is the MCP stdio transport; logging there corrupts the protocol.
    console.error(`[Z-ZERO MCP] Token …${token.slice(-6)} burned. Actual spent: $${actualSpent}. On-chain refund handled by Dashboard.`);
}
