// Playwright Bridge - The "Invisible Hand"
// Securely injects card data into checkout forms without exposing it to AI

import type { CardData, PaymentResult, CheckoutHints, DealPayment } from "./types.js";
import { withTimeout, TimeoutError } from "./lib/with-timeout.js";
import { launchBrowser } from "./lib/browser.js";
import { attachWebBotAuth } from "./lib/web-bot-auth.js";
import { checkPaymentPage, checkDealCodePage, isTrustedCardFrame, isCardProviderFrame, type LockCheck } from "./lib/domain-lock.js";
import { scrubCardValues } from "./failure_taxonomy.js";
import { extractCheckoutTotalStrict } from "./lib/extract-total-price.js";

const CHECKOUT_HARD_TIMEOUT_MS = 60_000; // 60s absolute cap — prevents slow-loris attacks
const PAGE_DETAIL_MAX = 300;

type Page = import("playwright").Page;
type Frame = import("playwright").Frame;
type ElementHandle = import("playwright").ElementHandle;

/**
 * Detects and fills credit card form fields on a checkout page.
 * Card data exists ONLY in RAM and is wiped after injection.
 * Hard timeout of 60s prevents merchant page from hanging indefinitely.
 *
 * Nothing this function returns may carry the card (audit T12 F3, M.1): a
 * Playwright error quotes the value it was filling (`fill("4242…")`), and a page
 * can echo the number back as its "order number". Every string leaving here goes
 * through finish(), which strips this card's own number and CVV, then every
 * other card-shaped number.
 *
 * `deal` (Agent Deal orders): before any card field is touched, in this same isolated
 * browser, the order's single-use discount code is typed into the store's discount field
 * and the page total is checked against the card amount. No field, a refused code, or a
 * total above the card amount → the card is NOT typed (status 'deal_not_applied'). The
 * code is a secret like the card number and is stripped from everything returned too.
 */
export async function fillCheckoutForm(
    checkoutUrl: string,
    cardData: CardData,
    existingPage?: Page,
    hints?: CheckoutHints,
    deal?: DealPayment
): Promise<PaymentResult> {
    // Kept only to scrub output; the bridge wipes cardData itself.
    const secrets: Secrets = { number: cardData.number, cvv: cardData.cvv, code: deal?.code ?? undefined, expMonth: cardData.exp_month, expYear: cardData.exp_year };
    const dealState: DealState = {};
    let browser: import("playwright").Browser | null = null;
    let page: Page | undefined;
    const lockedDomain = cardData.merchant_domain;
    /**
     * What becomes of the deal code after an attempt that was NOT confirmed (founder decision
     * 17/11/2026 — a code must not stay usable after a payment that did not happen):
     *
     *   'release'  nothing was submitted, or the shop said no outright. No order can exist, so
     *              the code is taken back at once: off the checkout if the page has a control
     *              for it (below, best effort), and the caller asks the server to delete it at
     *              the shop.
     *   'hold'     Pay was pressed (or may have been) and the shop did not say "declined":
     *              status 'unconfirmed', or a browser error / timeout after the press. An order
     *              MAY exist at the shop with this code on it. Taking the code off the page or
     *              deleting it now would destroy the one thing that tells the two cases apart —
     *              so it is left exactly as it is until the order's fate is known (the server's
     *              REVIEW road: the order sweep and the close hooks ask the shop whether the
     *              code was used).
     */
    const settleDealCode = async (r: PaymentResult): Promise<PaymentResult> => {
        if (!deal || deal.code === null || (r.success && r.status === 'confirmed')) return r;
        const orderMayExist = dealState.payPressed === true && r.status !== 'declined';
        if (orderMayExist) return { ...r, deal_code_next: 'hold' };
        if (dealState.codeEntered && page) {
            // Never lets a failure here replace or delay the real result by more than a moment.
            await withTimeout(removeDealCodeFromPage(page, lockedDomain, deal.code), DEAL_REMOVE_TIMEOUT_MS, 'removeDealCode').catch(() => {});
        }
        return { ...r, deal_code_next: 'release' };
    };

    try {
        if (existingPage) {
            page = existingPage;
        } else {
            browser = await launchBrowser();
            const context = await browser.newContext();
            await attachWebBotAuth(context, checkoutUrl, cardData.merchant_domain);
            page = await context.newPage();
        }
        const result = await withTimeout(
            _fillCheckoutFormInner(page, checkoutUrl, cardData, hints, deal, dealState),
            CHECKOUT_HARD_TIMEOUT_MS,
            'fillCheckoutForm',
            async () => {
                console.error('[PLAYWRIGHT] ⚠️ Hard timeout hit — force-closing browser');
                if (browser) await browser.close().catch(() => {});
            }
        );
        // Deal orders: the total read off the page after the code was applied.
        return finish(await settleDealCode(mayHavePaid(dealState.total !== undefined ? { ...result, amount: dealState.total } : result, dealState.payPressed === true)), secrets);
    } catch (err: unknown) {
        if (err instanceof TimeoutError) {
            // Pay was pressed (or may have been) before the time ran out: an order may exist.
            // That is 'unconfirmed' — "do not retry blindly" — not an error that reads as
            // "nothing happened" (independent review, 27/11/2026).
            if (dealState.payPressed) {
                return finish(await settleDealCode({
                    success: false,
                    status: 'unconfirmed',
                    message: `Card details were submitted, then the checkout ran out of time (${CHECKOUT_HARD_TIMEOUT_MS / 1000}s) before any order confirmation was seen. ` +
                        `The token was NOT burned — verify whether the order went through before retrying (avoid double-charge).`,
                }), secrets);
            }
            return finish(await settleDealCode({
                success: false,
                status: 'error',
                message: `Checkout timed out after ${CHECKOUT_HARD_TIMEOUT_MS / 1000}s. The merchant page may be too slow or blocking automation.`,
            }), secrets);
        }
        return finish(await settleDealCode(mayHavePaid({
            success: false,
            status: 'error',
            message: 'The browser failed during the checkout attempt.',
            page_detail: err instanceof Error ? err.message : String(err),
        }, dealState.payPressed === true)), secrets);
    } finally {
        if (browser) await browser.close().catch(() => {});
        // Wipe the copy too: fill is over, nothing needs the values any more.
        secrets.number = "";
        secrets.cvv = "";
        secrets.code = undefined;
    }
}

type Secrets = { number?: string; cvv?: string; code?: string; expMonth?: string; expYear?: string };

/**
 * Once Pay has been pressed (or may have been — the flag is set before the click), an attempt
 * that then breaks off is 'unconfirmed', whatever it broke on: the browser failing, or a click
 * that threw and left "no button was clicked". An order may exist. Reported as 'error' or
 * 'not_submitted' it read as "nothing happened", and auto_pay_checkout cancelled the card on it
 * (independent review, round 6). Only the hard timeout had this rule before.
 */
export function mayHavePaid(r: PaymentResult, payPressed: boolean): PaymentResult {
    if (!payPressed || (r.status !== 'error' && r.status !== 'not_submitted')) return r;
    return {
        ...r,
        success: false,
        status: 'unconfirmed',
        message: `Pay was pressed, then the attempt broke off before any order confirmation was seen (${r.status}: ${r.message}) ` +
            `The token was NOT burned — verify whether the order went through before retrying (avoid double-charge).`,
    };
}

/**
 * Cut THIS card's expiry out of a text, in the spellings a page or a browser error would use
 * (08/29, 08 / 29, 08-29, 08/2029). An expiry alone pays for nothing, but it is the card's and
 * has no business in a result. Only this card's own month and year — other dates stay readable.
 */
export function hideExpiry(text: string, secrets: { expMonth?: string; expYear?: string }): string {
    const mm = (secrets.expMonth || "").replace(/\D/g, "").padStart(2, "0");
    const yyyy = (secrets.expYear || "").replace(/\D/g, "");
    if (!text || mm.length !== 2 || mm === "00" || (yyyy.length !== 2 && yyyy.length !== 4)) return text;
    const yy = yyyy.slice(-2);
    const m = mm.startsWith("0") ? `0?${mm[1]}` : mm;
    // Not inside a longer date or number: "2026-08-29" keeps its "08-29".
    return text.replace(new RegExp(`(?<![\\d/\\-])${m}\\s{0,2}[/\\-]\\s{0,2}(?:20)?${yy}(?![\\d/\\-])`, "g"), "[EXP_REDACTED]");
}

/** Per page: what the page said just before Pay was first pressed (see detectPaymentOutcome). */
const textBeforePay = new WeakMap<Page, string>();
/** Per page: the alert texts that were in the page just before Pay was first pressed. */
const alertsBeforePay = new WeakMap<Page, string[]>();
type DealState = {
    /** The page total read after the code was applied. */
    total?: number;
    /** The code was typed (or typing began) on the page. */
    codeEntered?: boolean;
    /** A Pay button was pressed, or may have been. From here on an order may exist at the shop. */
    payPressed?: boolean;
};

/**
 * Cut a deal code out of a text, however the page spelled it: any letter case, the dashes
 * kept, dropped, or turned into spaces. A page shows the applied code back ("ZZ-… applied"),
 * and a Playwright error quotes the value it was typing.
 */
export function hideDealCode(text: string, code: string | undefined): string {
    if (!text || !code) return text;
    // Only letters and digits go into the pattern (a code is A–Z, 0–9 and dashes), so nothing needs escaping.
    const parts = code.split("-").map((p) => p.replace(/[^A-Za-z0-9]/g, "")).filter(Boolean);
    if (parts.length === 0) return text;
    return text.replace(new RegExp(parts.join("[\\s-]{0,3}"), "gi"), "[DEAL_CODE]");
}

/** Last stop before a result leaves the bridge: no card value and no deal code in any string. */
function finish(r: PaymentResult, secrets: Secrets): PaymentResult {
    // The code is cut out FIRST: card scrubbing must not chew a piece out of it and leave the rest readable.
    const clean = (t: string) => hideExpiry(scrubCardValues(hideDealCode(t, secrets.code), secrets), secrets);
    const out: PaymentResult = { ...r, message: clean(r.message) };
    if (r.page_detail) {
        // Cut AFTER cleaning, at a space where there is one (a long address has none: plain cut).
        const cleaned = clean(r.page_detail);
        const at = cleaned.length > PAGE_DETAIL_MAX ? cleaned.slice(0, PAGE_DETAIL_MAX + 1).lastIndexOf(" ") : -1;
        out.page_detail = cleaned.length <= PAGE_DETAIL_MAX ? cleaned : cleaned.slice(0, at > PAGE_DETAIL_MAX / 2 ? at : PAGE_DETAIL_MAX);
    }
    if (r.receipt_id !== undefined) {
        // An "order number" that holds the code is dropped outright, like one that holds the card.
        out.receipt_id = hideDealCode(r.receipt_id, secrets.code) === r.receipt_id ? cleanReceiptId(r.receipt_id, secrets) : undefined;
    }
    return out;
}

/**
 * An order number is page text. It goes into the agent's result, the signed
 * receipt and the public receipt page, so: short, plain characters only, and
 * dropped outright if it holds this card's number or CVV, or anything that can
 * be a card number. A dropped id costs a convenience; a kept one could cost the
 * card (audit T12 F3: a page echoed "Order number: <PAN>-<CVV>").
 */
function cleanReceiptId(id: string | undefined, secrets: { number?: string; cvv?: string }): string | undefined {
    if (!id) return undefined;
    const plain = id.normalize("NFKC").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{2,63}$/.test(plain)) return undefined;
    return scrubCardValues(plain, secrets, { cards: "valid" }) === plain ? plain : undefined;
}

// ============================================================
// CARD GATE — where a card value may go (audit T11 F2, T12 F1/F2, T00 F1; M.2)
//
// checkPaymentPage() looked at the page once, before the first field. A page
// that moved a few hundred ms later still received the card, and an agent's
// selector could reach into any frame on the page. Now every single field is
// judged on its own, at the moment it is typed into:
//   - the page has not moved to another origin since the lock check;
//   - the field lives in the main page of the locked store, or in a frame whose
//     REAL origin is the store or a known card-field provider;
//   - on the main page, the field looks like a card field and a person can see
//     it (not an order note, not an invisible 2px box over the real iframe).
// ============================================================
type FieldKind = 'number' | 'exp' | 'cvv' | 'name';

const FIELD_SHAPE: Record<FieldKind, RegExp> = {
    number: /cc-?number|card.?num|cardnumber|credit.?card|card.?no\b|\bccnum|\bpan\b|card[_\s-]?number/i,
    exp: /cc-exp|exp(iry|iration|ires)?\b|exp[-_\s]?(date|month|year|mm|yy)|\bmm\s*\/\s*yy|valid.?thru/i,
    cvv: /cc-csc|\bcvv|\bcvc|\bcsc\b|security.?code|card.?code|verification|cvn/i,
    name: /cc-name|card.?holder|name.?on.?card|ccname|card.?name/i,
};

class CardGate {
    private lockedOrigin: string | null = null;
    private movedTo: string | null = null;
    private readonly onNav: (f: Frame) => void;

    constructor(private readonly page: Page, private readonly lockedDomain: string | null | undefined) {
        this.onNav = (f: Frame) => {
            if (f !== this.page.mainFrame() || !this.lockedOrigin || this.movedTo) return;
            if (originOf(f.url()) !== this.lockedOrigin) this.movedTo = f.url();
        };
    }

    /** Lock to the page in front of us now. Any later move to another origin stops the fill. */
    arm(): LockCheck {
        const lock = checkPaymentPage(this.page.url(), this.lockedDomain);
        if (!lock.ok) return lock;
        this.lockedOrigin = originOf(this.page.url());
        this.page.on('framenavigated', this.onNav);
        return lock;
    }

    dispose(): void {
        this.page.off('framenavigated', this.onNav);
    }

    /** The page this gate watches. */
    pageOf(): Page { return this.page; }

    /** Stop everything: the page itself has gone somewhere else. */
    moved(): LockCheck | null {
        if (this.movedTo) return blockedMove(this.movedTo);
        if (originOf(this.page.url()) !== this.lockedOrigin) return blockedMove(this.page.url());
        const live = checkPaymentPage(this.page.url(), this.lockedDomain);
        return live.ok ? null : live;
    }

    /** May this one field receive this one value? false = skip the field, never type. */
    async allows(el: ElementHandle, kind: FieldKind): Promise<boolean> {
        if (this.moved()) return false;
        const frame = await el.ownerFrame().catch(() => null);
        if (!frame) return false;
        if (frame === this.page.mainFrame()) {
            if (originOf(frame.url()) !== this.lockedOrigin) return false;
            return (await looksLikeCardField(el, kind)) && (await isHumanVisible(el));
        }
        if (!isTrustedCardFrame(frame.url(), this.lockedDomain)) return false;
        // A card provider's own frame holds only card fields. A frame of the STORE's site is
        // the store's page in a box: a selector (from a poisoned hint, or an agent that was
        // talked into it) could name the note field of a support widget in such a frame, and
        // until 1.12.4 the card number was typed there — the frame passed the origin check and
        // nothing looked at the field (independent review, 27/11/2026). Same rule as the main
        // page: it must look like a card field and a person must be able to see it.
        if (isCardProviderFrame(frame.url())) return true;
        return (await looksLikeCardField(el, kind)) && (await isHumanVisible(el));
    }
}

function originOf(url: string): string | null {
    try {
        const o = new URL(url).origin;
        return o === "null" ? null : o;
    } catch { return null; }
}

function blockedMove(to: string): LockCheck {
    return {
        ok: false,
        reason: `The page moved to ${hostOf(to)} while the card was being filled in. Filling stopped; nothing more was typed and the order was not submitted.`,
    };
}

function hostOf(url: string): string {
    try { return new URL(url).host || "an unreadable address"; } catch { return "an unreadable address"; }
}

async function looksLikeCardField(el: ElementHandle, kind: FieldKind): Promise<boolean> {
    const attrs = await el.evaluate((e) => {
        const a = (n: string) => (e as HTMLElement).getAttribute(n) || "";
        return [a("autocomplete"), a("name"), a("id"), a("placeholder"), a("aria-label"), a("data-elements-stable-field-name")].join(" ");
    }).catch(() => "");
    return FIELD_SHAPE[kind].test(attrs);
}

async function isHumanVisible(el: ElementHandle): Promise<boolean> {
    if (!(await el.isVisible().catch(() => false))) return false;
    return el.evaluate((e) => {
        const r = (e as HTMLElement).getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return false;
        let opacity = 1;
        for (let n: Element | null = e as Element; n; n = n.parentElement) {
            const s = getComputedStyle(n);
            if (s.visibility === "hidden" || s.display === "none") return false;
            opacity *= parseFloat(s.opacity || "1");
        }
        return opacity >= 0.1;
    }).catch(() => false);
}

// ============================================================
// HELPER: Smart fill — handles both <input> and <select>
// Prevents crash when dropdown uses <select> instead of <input>
// ============================================================
async function smartFill(gate: CardGate, el: ElementHandle, value: string, kind: FieldKind): Promise<boolean> {
    try {
        if (!(await gate.allows(el, kind))) return false;
        const tag = await el.evaluate(e => (e as HTMLElement).tagName.toLowerCase());
        // Card data only ever goes into a form field built to hold it: an <input> of a
        // text-like type, or a <select> (expiry). Never a textarea, a hidden or email
        // input, or anything else a hint selector might point at (audit MCP-03) —
        // those are where a card number would end up in an order note or a page owner's log.
        if (tag !== 'input' && tag !== 'select') return false;
        if (tag === 'input') {
            const type = await el.evaluate(e => ((e as HTMLInputElement).type || 'text').toLowerCase());
            if (!['text', 'tel', 'number', 'password'].includes(type)) return false;
        }
        if (tag === 'select') {
            // Try by value first (most common: "01", "12", "2030")
            try { await el.selectOption({ value }); return true; } catch { /* next */ }
            // Try matching option label containing the value
            try { await el.selectOption({ label: value }); return true; } catch { /* next */ }
            // Last resort: numeric index (month "01" → index 1 if 0="Select...")
            const idx = parseInt(value, 10);
            if (!isNaN(idx)) {
                try { await el.selectOption({ index: idx }); return true; } catch { /* give up */ }
            }
            return false;
        } else {
            await el.fill(value);
            return true;
        }
    } catch {
        // Never rethrow: a Playwright fill error quotes the value it was typing.
        return false;
    }
}

/** Try each selector in order, smartFill the first match */
async function tryFillField(
    gate: CardGate,
    ctx: Page | Frame,
    selectors: string[],
    value: string,
    kind: FieldKind
): Promise<boolean> {
    for (const selector of selectors) {
        const el = await ctx.$(selector).catch(() => null);
        if (el) {
            const ok = await smartFill(gate, el, value, kind);
            if (ok) return true;
        }
    }
    return false;
}

/**
 * A hint selector is plain CSS. Playwright also reads `>>` chains and its own
 * engines (`internal:control=enter-frame`, `xpath=`…), which let one string walk
 * into another site's frame (audit T12 F1). Those are refused outright.
 */
function isPlainCss(selector: string | undefined): selector is string {
    if (!selector) return false;
    return !/>>|^\s*[a-z_-]+=|internal:/i.test(selector);
}

// ============================================================
// CONFIRMATION DETECTION — the core of "filled ≠ paid"
// After Pay is clicked we must observe a REAL outcome before
// telling the caller it succeeded. A blind waitForTimeout()
// followed by success:true is what made receipts fake.
// ============================================================
const CONFIRM_WAIT_MS = 12_000;   // total budget to watch for an outcome (well within the 60s hard cap)
const CONFIRM_POLL_MS = 750;
// A shop that says it is still working on the payment gets more time, up to this much in all.
// Shopify shows "Wait while we redirect you." for longer than CONFIRM_WAIT_MS before it comes
// back with a refusal (seen on a real LIMIT_EXCEEDED decline, 26/11/2026): leaving at 12s
// reported a plain decline as 'unconfirmed'.
const CONFIRM_WAIT_BUSY_MS = 30_000;
const STILL_WORKING_RE = /wait while we redirect|processing (?:your )?(?:order|payment)|(?:please )?(?:wait|hold on)[^.]{0,40}(?:process|redirect|complet)|do(?:n(?:'|’)t| not) (?:refresh|close|leave)/i;
/** Where a Shopify checkout keeps its card fields (seen on a live store, 26/11/2026). */
const SHOPIFY_CARD_PRESET: CheckoutHints = {
    iframe_selector: "card-fields", card_selector: "#number", exp_selector: "#expiry",
    cvv_selector: "#verification_value", name_selector: "#name", submit_selector: "#checkout-pay-button",
};
const CARD_FRAMES_WAIT_MS = 8_000; // for every attached card frame to load its own page
const RECEIPT_WAIT_MS = 6_000;   // after a confirmation is seen: how long to wait for the order number to be drawn

// URL of a post-payment page (we additionally require the URL to have moved off the checkout page)
const SUCCESS_URL_RE = /thank[_-]?you|order[-_]?(?:received|confirmation|confirmed|complete|placed)|\/orders?\/|\/receipts?\/|payment[_-]?success|checkout\/success|confirmation/i;
// Strong success phrases — deliberately specific so a checkout "Order summary" panel does NOT trigger it
const SUCCESS_TEXT_RE = /thank you for your (?:order|purchase|payment)|your order (?:has been|is) (?:confirmed|placed|received)|order (?:confirmed|placed successfully)|payment (?:successful|received|approved|complete)|purchase complete|order number[:\s#]/i;
// Decline / failure signals
const DECLINE_TEXT_RE = /(?:card|payment|transaction) (?:was )?declined|payment (?:failed|unsuccessful|was not|could not be processed)|(?:invalid|incorrect) (?:card|cvv|cvc|security code|card number|expiry)|insufficient funds|try (?:a |another )?(?:different )?card|card (?:was )?not accepted|we (?:couldn'?t|could not) process/i;
// Real order/confirmation number to use as receipt_id (only when confirmed)
// Read in two passes (readReceiptId). The old single pattern let ANY word after "order" stand
// in — "Order 2-pack candles" gave "2-pack", "Order\n10001" took the next line's zip code —
// and returned it ahead of the real "Confirmation #…" further down (independent review, 27/11/2026).
//   1. LABELLED: order / confirmation / receipt, then "number" / "no." / "id" or a ":" or "#",
//      then the id. One line break is allowed around the label (pages draw label and value in
//      separate elements) — but a bare "Order" followed by a line break introduces nothing.
//   2. LOOSE, only when no labelled id exists: the same words directly followed by the id on
//      the SAME line, and the id must look like one — capitals and digits, not a date.
const RECEIPT_LABELLED_RE = /(?:order|confirmation|receipt)[ \t]*\n?[ \t]*(?:(?:number|no\.?|id)(?![A-Za-z])[ \t]*\n?[ \t]*[:#]?|[:#])[ \t]*\n?[ \t]*#?[ \t]*([A-Za-z0-9][A-Za-z0-9-]{2,63})/gi;
const RECEIPT_LOOSE_RE = /(?:[Oo]rder|ORDER|[Cc]onfirmation|CONFIRMATION|[Rr]eceipt|RECEIPT)[ \t]+([A-Z0-9][A-Z0-9-]{3,63})(?![A-Za-z0-9-])/g;
const LOOKS_LIKE_DATE_RE = /^(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}-\d{1,2}-\d{2,4})$/;
export function readReceiptId(text: string): string | undefined {
    const usable = (id: string) => /\d/.test(id) && !LOOKS_LIKE_DATE_RE.test(id);
    const labelled = Array.from(text.matchAll(RECEIPT_LABELLED_RE)).map((m) => m[1]).find(usable);
    if (labelled) return labelled;
    return Array.from(text.matchAll(RECEIPT_LOOSE_RE)).map((m) => m[1]).find(usable);
}

// What a checkout says in its ERROR BANNER when the card did not go through, in words that
// do not name a "decline" (Shopify: "There was an issue processing your payment. Try again or
// use a different payment method."). Read ONLY from alert elements, never from the whole page:
// "use a different payment method" as ordinary page text means nothing. The first real issuer
// decline (26/11/2026, LIMIT_EXCEEDED) came back as 'unconfirmed' because of this gap.
const ALERT_DECLINE_RE = /(?:issue|problem|error|trouble) (?:processing|with) (?:your |the )?(?:payment|card|order)|payment (?:can(?:'|’)?t|cannot|couldn(?:'|’)?t|could not) be (?:processed|completed|verified)|(?:payment|card) details (?:couldn(?:'|’)?t|could not|can(?:'|’)?t|cannot) be verified|(?:try again or )?use a(?:nother| different) (?:payment method|card)|(?:card|payment)(?: was| has been)? (?:not authori[sz]ed|refused|rejected)|do(?:es)? not honou?r|exceed(?:s|ed)? (?:the |your )?(?:card )?(?:limit|balance)/i;

/**
 * What the page's own error banners say right now: text of visible alert elements, joined and
 * cut short. Page text — untrusted data for whoever reads it, and scrubbed of card values and
 * deal codes before it leaves the bridge (finish()).
 */
/**
 * `before`: the alert texts that were in the page just before Pay was pressed (alertsBeforePay).
 * With it, an alert whose text is NEW since then counts even when a person cannot see it —
 * a checkout announces a refusal through a screen-reader live region (1px, clipped, parked
 * off-screen) as well as, or instead of, a visible box. 1.12.6 began to require "visible" to
 * keep stale, hidden toasts out, and with that stopped reading a real Shopify refusal: a
 * declined card came back 'unconfirmed' with no page text (real run, 28/11/2026). Stale is
 * what the rule was after; "was it there before Pay" says stale, "can it be seen" does not.
 */
async function readPageAlerts(page: Page, before?: string[]): Promise<string> {
    return page.evaluate((known: string[] | null) => {
        // Cut at a SPACE, never inside a word: a deal code or a card number that sat across the
        // cut used to leave here as a fragment the scrubbing in finish() no longer recognised
        // (independent review, 27/11/2026). A word longer than the limit is dropped whole.
        const cutAtSpace = (t: string, max: number): string => {
            if (t.length <= max) return t;
            const head = t.slice(0, max + 1);
            const at = head.lastIndexOf(" ");
            return at > 0 ? head.slice(0, at) : "";
        };
        const seen = new Set<string>();
        const docW = Math.max(document.documentElement.scrollWidth, window.innerWidth);
        const docH = Math.max(document.documentElement.scrollHeight, window.innerHeight);
        for (const el of Array.from(document.querySelectorAll('[role="alert"], [aria-live="assertive"], [role="status"][aria-live], [class*="error" i][class*="banner" i], [class*="notice" i][class*="error" i]'))) {
            const r = el.getBoundingClientRect();
            // innerText ONLY: it leaves out what the page does not render. textContent as a
            // fallback read the words of a display:none child inside a visible, empty alert box
            // (review round 8). A clipped 1px live region still has its innerText.
            const t = ((el as HTMLElement).innerText || "").replace(/\s+/g, " ").trim();
            if (t.length < 8) continue;
            let opacity = 1, hidden = false, fixed = false;
            for (let n: Element | null = el; n; n = n.parentElement) {
                const s = getComputedStyle(n);
                if (s.display === "none" || s.visibility === "hidden") { hidden = true; break; }
                opacity *= parseFloat(s.opacity || "1");
                if (s.position === "fixed") fixed = true;
            }
            // display:none / visibility:hidden is announced to nobody, and a faded-out box is a
            // toast that is waiting, not speaking: never read, new or not. (A screen-reader
            // live region is clipped and parked off-screen; it is not made transparent.)
            if (hidden || opacity < 0.1) continue;
            // New since Pay was pressed → the shop is saying it NOW, seen or only announced.
            if (known && !known.includes(t)) { seen.add(cutAtSpace(t, 600)); if (seen.size >= 3) break; continue; }
            // Otherwise it must be something a person can actually see: not parked off-screen,
            // and not inside a parent that is faded out (a toast kept in the page until it is
            // needed sits like that; its text is not what the shop is saying now).
            if (r.width < 1 || r.height < 1) continue;
            // Where it is. An element pinned to the window (position: fixed, itself or a parent)
            // is judged against the WINDOW: a toast waiting above the top edge
            // (top: 0; transform: translateY(-100%)) is at -60px however far the page has been
            // scrolled — adding the scroll offset put it "on the page" once the buyer had
            // scrolled down to the Pay button (review, round 6). Anything else is judged
            // against the whole document.
            if (fixed) {
                if (r.right <= 0 || r.bottom <= 0 || r.left >= window.innerWidth || r.top >= window.innerHeight) continue;
            } else {
                const left = r.left + window.scrollX, top = r.top + window.scrollY;
                if (left + r.width <= 0 || top + r.height <= 0 || left >= docW || top >= docH) continue;
            }
            seen.add(cutAtSpace(t, 600));
            if (seen.size >= 3) break;
        }
        // Far longer than what is handed back (PAGE_DETAIL_MAX): the short cut is made in
        // finish(), AFTER card values and deal codes are scrubbed from the whole text. A value
        // written with spaces ("4242 4242 4242 4242") that sat across an early cut left its
        // first groups behind, where the scrubbing no longer saw a card number (review, round 4).
        return cutAtSpace(Array.from(seen).join(" | "), 1500);
    }, before ?? null).catch(() => "");
}

/** Every alert text in the page that is not display:none / visibility:hidden — seen or not. */
async function readAlertTextsRaw(page: Page): Promise<string[]> {
    return page.evaluate(() => {
        const out: string[] = [];
        for (const el of Array.from(document.querySelectorAll('[role="alert"], [aria-live="assertive"], [role="status"][aria-live], [class*="error" i][class*="banner" i], [class*="notice" i][class*="error" i]'))) {
            let hidden = false;
            for (let n: Element | null = el; n; n = n.parentElement) {
                const s = getComputedStyle(n);
                if (s.display === "none" || s.visibility === "hidden") { hidden = true; break; }
            }
            if (hidden) continue;
            const t = ((el as HTMLElement).innerText || "").replace(/\s+/g, " ").trim();
            if (t.length >= 8) out.push(t);
        }
        return out;
    }).catch(() => []);
}

type OutcomeKind = 'confirmed' | 'declined' | 'unconfirmed';

/** The whole line a decline phrase sits on (readableText puts one text node per line). */
const DECLINE_LINE_RE = new RegExp(`[^\\n]*(?:${DECLINE_TEXT_RE.source})[^\\n]*`, "i");
// For PAGE TEXT (not alert elements): the same phrases, except that "use a different payment
// method / card" must follow "try again". On its own it is also a LINK on processing and
// 3-D Secure screens ("Use a different payment method"), which made an order still on its
// way read as refused (review round 8). Shopify's refusal says "Try again or use a …".
const ALERT_PHRASE_OPTIONAL = "(?:try again or )?use a";
if (!ALERT_DECLINE_RE.source.includes(ALERT_PHRASE_OPTIONAL)) throw new Error("ALERT_DECLINE_RE changed: update FRESH_REFUSAL_RE");
const FRESH_REFUSAL_RE = new RegExp(ALERT_DECLINE_RE.source.replace(ALERT_PHRASE_OPTIONAL, "try again,? (?:or |and )?use a"), "i");
const ALERT_LINE_RE = new RegExp(`[^\\n]*(?:${FRESH_REFUSAL_RE.source})[^\\n]*`, "i");
function cutWords(t: string, max: number): string {
    const s = t.replace(/\s+/g, " ").trim();
    if (s.length <= max) return s;
    const at = s.slice(0, max + 1).lastIndexOf(" ");
    return at > 0 ? s.slice(0, at) : "";
}
/**
 * The lines of `now` that were not on the page in `before` (one line per text node, compared
 * as whole lines). With no snapshot — Pay was pressed by a path that took none — nothing is
 * "known old", so every line counts as new: the judgement falls back to what it was.
 */
export function textNewSince(before: string | undefined, now: string): string {
    if (before === undefined) return now;
    // Lines are compared with their inner whitespace collapsed: a page that redraws itself may
    // space the same sentence differently, and that must not make old help text "new".
    const norm = (l: string) => l.replace(/\s+/g, " ").trim();
    const old = new Set(before.split("\n").map(norm).filter(Boolean));
    return now.split("\n").map(norm).filter((l) => l && !old.has(l)).join("\n");
}

/**
 * The text a person looking at the page can actually read (audit T12 F6, M.7).
 * innerText still counts text that is transparent, 0px, or parked off-screen —
 * a page could hide "Order number: …" there and have a non-payment read as paid
 * (the token then burns and the money sits in USED with no way back).
 */
async function readableText(page: Page): Promise<string> {
    return page.evaluate(() => {
        const out: string[] = [];
        const docW = Math.max(document.documentElement.scrollWidth, window.innerWidth);
        const docH = Math.max(document.documentElement.scrollHeight, window.innerHeight);
        const seen = new Map<Element, boolean>();
        const readable = (el: Element): boolean => {
            const cached = seen.get(el);
            if (cached !== undefined) return cached;
            let ok = true;
            const r = el.getBoundingClientRect();
            if (r.width < 1 || r.height < 1) ok = false;
            const left = r.left + window.scrollX;
            const top = r.top + window.scrollY;
            if (ok && (left + r.width <= 0 || top + r.height <= 0 || left >= docW || top >= docH)) ok = false;
            if (ok) {
                let opacity = 1;
                for (let n: Element | null = el; n; n = n.parentElement) {
                    const s = getComputedStyle(n);
                    if (s.display === "none" || s.visibility === "hidden") { ok = false; break; }
                    opacity *= parseFloat(s.opacity || "1");
                    if (n === el && parseFloat(s.fontSize || "16") < 6) { ok = false; break; }
                }
                if (ok && opacity < 0.1) ok = false;
            }
            seen.set(el, ok);
            return ok;
        };
        const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const t = (n.textContent || "").trim();
            const parent = n.parentElement;
            if (!t || !parent || ["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"].includes(parent.tagName)) continue;
            if (readable(parent)) out.push(t);
            if (out.length > 4000) break;
        }
        return out.join("\n");
    });
}

/**
 * Watches the page after Pay is clicked and classifies the real outcome.
 * Polls URL + readable text for a confirmation or decline signal until a
 * signal is seen or CONFIRM_WAIT_MS elapses. Default (no signal) is the
 * SAFE 'unconfirmed' — caller must NOT burn the token on that.
 */
async function detectPaymentOutcome(
    page: Page,
    checkoutUrl: string
): Promise<{ kind: OutcomeKind; receipt_id?: string; page_said?: string }> {
    const checkoutPath = (() => {
        try { const u = new URL(checkoutUrl); return u.origin + u.pathname; } catch { return checkoutUrl.split('?')[0]; }
    })();

    const started = Date.now();
    let deadline = started + CONFIRM_WAIT_MS;
    while (Date.now() < deadline) {
        let currentUrl = '';
        let bodyText = '';
        try {
            currentUrl = page.url();
            bodyText = await readableText(page);
        } catch {
            // page is mid-navigation — wait and retry
            await page.waitForTimeout(CONFIRM_POLL_MS).catch(() => {});
            continue;
        }

        const movedOff = (() => {
            try { const u = new URL(currentUrl); return (u.origin + u.pathname) !== checkoutPath; } catch { return false; }
        })();
        // The address is judged by its PATH only. A query string names where the shop would go
        // next ("?return_url=/thank-you", "?next=confirmation"), not where the buyer is.
        const urlSignal = movedOff && SUCCESS_URL_RE.test((() => { try { return new URL(currentUrl).pathname; } catch { return ''; } })());
        // Confirmation WORDS count only in text that is new since Pay was pressed. A page that
        // takes payment for an existing order prints "Order number: #9001" before anyone pays:
        // read on the whole page, that line made a refused card — or a page that said nothing —
        // 'confirmed' (review round 9; there since 1.12.3). Without a snapshot everything is
        // "new" and the judgement is what it was. The order NUMBER is still read from the whole
        // page below: it may well have been printed before.
        const before = textBeforePay.get(page);
        const fresh = textNewSince(before, bodyText);
        const textSignal = SUCCESS_TEXT_RE.test(fresh);
        // "New since Pay" lets an unseen live region speak — but only while nothing on the page
        // says the order went through. A page that shows a confirmation (its address or its
        // words) is a different page from the one Pay was pressed on: every alert it carries is
        // "new", including a refusal toast parked out of sight in its layout. There, only an
        // alert a person can see counts (review round 8). Not keyed on the address having
        // changed: a Shopify checkout changes address between the cart link, the payment page
        // and its own "processing" step without ever leaving the checkout.
        const alerts = await readPageAlerts(page, urlSignal || textSignal ? undefined : alertsBeforePay.get(page));

        // Order of judgement. Until 1.12.4 the page-wide decline words were tested FIRST and on
        // ALL the text: a thank-you page or a checkout whose help text says "What if my card was
        // declined?" was reported 'declined' for an order that had gone through — an invitation
        // to pay twice. 1.12.4 fixed that but let a confirmation ADDRESS win over the page's
        // error banner: a shop that answers a refusal at /orders/123/payment?error=declined, or
        // at any address holding "confirmation", was reported 'confirmed' for a declined card —
        // the token burned, the hold stranded (independent review, round 4; fixed in 1.12.5).
        //   1. The page's own ERROR BANNER says the card did not go through → declined. A real
        //      thank-you page does not carry an alert saying the card was refused.
        //   2. The page has moved to a confirmation address, or says so in words → confirmed.
        //   3. Decline words in text that was NOT on the page before Pay was pressed → declined.
        //      Help text, FAQs and product notes were there before; a shop's refusal is new.
        const alertDeclined = ALERT_DECLINE_RE.test(alerts) || DECLINE_TEXT_RE.test(alerts);
        if (alertDeclined) {
            return { kind: 'declined', page_said: alerts || undefined };
        }
        if (!urlSignal && !textSignal) {
            // The banner's own words ("There was an issue processing your payment…", "use a
            // different payment method") also count in text that is NEW since Pay, whatever
            // element holds it: a visible refusal box need not be marked as an alert. Only with
            // a snapshot — without one "new" means everything, and those words are too common.
            const freshRefusal = DECLINE_TEXT_RE.test(fresh) || (before !== undefined && FRESH_REFUSAL_RE.test(fresh));
            if (freshRefusal) {
                const line = fresh.match(DECLINE_LINE_RE)?.[0] ?? fresh.match(ALERT_LINE_RE)?.[0] ?? '';
                return { kind: 'declined', page_said: alerts || cutWords(line, 200) || undefined };
            }
        }

        if (urlSignal || textSignal) {
            // The first candidate that looks like an order NUMBER (readReceiptId).
            const readReceipt = readReceiptId;
            let receipt = readReceipt(bodyText);
            // The payment IS confirmed here; only the order number may still be missing. A
            // thank-you page is often recognised by its URL before its text is drawn (Shopify:
            // the URL moves to …/thank-you first, "Confirmation #A2J0GRR5J" appears a moment
            // later) — the first real deal order came back with no number for that reason
            // (26/11/2026). Give the number a short moment; with or without it, the answer
            // stays 'confirmed'.
            const receiptDeadline = Date.now() + RECEIPT_WAIT_MS;
            while (!receipt && Date.now() < receiptDeadline) {
                await page.waitForTimeout(CONFIRM_POLL_MS).catch(() => {});
                receipt = readReceipt(await readableText(page).catch(() => ''));
            }
            return { kind: 'confirmed', receipt_id: receipt };
        }

        // Still working, says the page → keep watching (bounded).
        if (STILL_WORKING_RE.test(alerts) || STILL_WORKING_RE.test(bodyText.slice(0, 4000))) {
            deadline = Math.max(deadline, Math.min(started + CONFIRM_WAIT_BUSY_MS, Date.now() + 2 * CONFIRM_POLL_MS + 1));
        }
        await page.waitForTimeout(CONFIRM_POLL_MS).catch(() => {});
    }

    // No clear signal within the window — safe default, caller will NOT burn. Whatever the
    // page's error banner says goes back with it, so the agent can judge for itself.
    return { kind: 'unconfirmed', page_said: (await readPageAlerts(page, alertsBeforePay.get(page))) || undefined };
}

/** Map a detected outcome to the PaymentResult shape (receipt only ever real). */
function outcomeToResult(
    outcome: { kind: OutcomeKind; receipt_id?: string; page_said?: string },
    fieldNote: string
): PaymentResult {
    const said = outcome.page_said ? { page_detail: `the page's error banner: ${outcome.page_said}` } : {};
    switch (outcome.kind) {
        case 'confirmed':
            return {
                success: true,
                status: 'confirmed',
                message: `Payment confirmed by the merchant. ${fieldNote}`,
                receipt_id: outcome.receipt_id,
            };
        case 'declined':
            return {
                success: false,
                status: 'declined',
                message: `Payment was declined by the merchant. ${fieldNote}`,
                ...said,
            };
        case 'unconfirmed':
        default:
            return {
                success: false,
                status: 'unconfirmed',
                message:
                    `Card details were submitted but no order confirmation was detected. ${fieldNote} ` +
                    `The token was NOT burned — verify whether the order went through before retrying (avoid double-charge).`,
                ...said,
            };
    }
}

/** Click the pay button only while the page is still the one we locked to. */
async function clickIfStillLocked(gate: CardGate, btn: ElementHandle, dealState?: DealState): Promise<LockCheck | 'clicked' | 'not_clicked'> {
    const moved = gate.moved();
    if (moved) return moved;
    try {
        if (await btn.isVisible()) {
            // Marked BEFORE the click: a click that throws may still have gone through, and
            // "Pay may have been pressed" is what decides whether a deal code is taken back.
            if (dealState) dealState.payPressed = true;
            // What the page says NOW, before it answers the payment (first press only).
            const pg = gate.pageOf();
            if (!textBeforePay.has(pg)) {
                textBeforePay.set(pg, await readableText(pg).catch(() => ""));
                alertsBeforePay.set(pg, await readAlertTextsRaw(pg));
            }
            await btn.click();
            return 'clicked';
        }
    } catch { /* covered, detached, … — treat as not clicked */ }
    return 'not_clicked';
}

// ============================================================
// DEAL CODE — typing the single-use discount code (Agent Deal orders)
//
// The code is a secret: it is typed into ONE kind of place only — a visible text input on
// the main page of the locked store that is, by its own attributes, a discount / promo /
// coupon field. Never a frame, never a textarea or a search box, never a card field; a
// hint selector is held to the same rule. Then the page total is read — strictly: the row that
// says "Total", never "Subtotal", never struck-through text (lib/extract-total-price,
// extractCheckoutTotalStrict) — until it has dropped by the discount and is within the card
// amount, or the wait runs out. A total that cannot be read unmistakably stops the payment.
// ============================================================
const DISCOUNT_FIELD_SHAPE = /discount|coupon|promo|voucher|reduction|redeem|gift.?card/i;
const DISCOUNT_SELECTORS = [
    'input[name="reductions"]',                      // Shopify checkout
    'input[name*="discount" i]', 'input[id*="discount" i]', 'input[placeholder*="discount" i]', 'input[aria-label*="discount" i]',
    'input[name*="coupon" i]', 'input[id*="coupon" i]', 'input[placeholder*="coupon" i]', 'input[aria-label*="coupon" i]',
    'input[name*="promo" i]', 'input[id*="promo" i]', 'input[placeholder*="promo" i]', 'input[aria-label*="promo" i]',
];
const DEAL_TOTAL_WAIT_MS = 10_000;
const DEAL_TOTAL_POLL_MS = 500;
// The page saying the code did not take. Deliberately specific to codes.
const CODE_REFUSED_RE = /(?:enter|use) a valid (?:discount|promo|coupon)|(?:discount|promo|coupon)(?: code)? (?:is(?:n.t| not) valid|is invalid|not valid|has expired|expired|couldn.t be (?:used|applied)|can.t be (?:used|applied)|isn.t available|not applicable|does(?:n.t| not) apply)|invalid (?:discount|promo|coupon)|unable to find a valid discount|minimum (?:purchase|order|subtotal)[^.]{0,40}(?:required|not met)/i;

type DealApplied =
    | { ok: true; total: number }
    | { ok: false; reason: string; detail?: string; blocked?: boolean };

async function isDiscountField(gate: CardGate, page: Page, el: ElementHandle): Promise<boolean> {
    if (gate.moved()) return false;
    const frame = await el.ownerFrame().catch(() => null);
    if (!frame || frame !== page.mainFrame()) return false;
    const info = await el.evaluate((e) => {
        const a = (n: string) => (e as HTMLElement).getAttribute(n) || "";
        // The field's own <label> counts too: a floating-label theme has no placeholder or aria-label.
        const labels = Array.from((e as HTMLInputElement).labels ?? []).map((l) => (l.textContent || "").trim()).join(" ");
        return {
            tag: (e as HTMLElement).tagName.toLowerCase(),
            type: ((e as HTMLInputElement).type || "text").toLowerCase(),
            attrs: [a("autocomplete"), a("name"), a("id"), a("placeholder"), a("aria-label"), labels.slice(0, 200)].join(" "),
        };
    }).catch(() => null);
    if (!info || info.tag !== "input" || !["text", "search"].includes(info.type)) return false;
    if (!DISCOUNT_FIELD_SHAPE.test(info.attrs)) return false;
    // A field that also reads as a card field is not where a code goes.
    if (FIELD_SHAPE.number.test(info.attrs) || FIELD_SHAPE.cvv.test(info.attrs)) return false;
    return isHumanVisible(el);
}

/** What a button says: its text, value or aria-label. */
const BUTTON_WORDS = (b: Element) => ((b as HTMLElement).innerText || (b as HTMLInputElement).value || b.getAttribute("aria-label") || "").trim();
/** A button that applies a code says apply / redeem first — and is never the one that pays. */
export const APPLY_WORDS_RE = /^(apply|redeem)\b/i;
export const PAY_WORDS_RE = /\b(pay|submit|place|complete|continue|checkout|buy|order now|confirm)\b/i;

async function applyDealCode(page: Page, gate: CardGate, lockedDomain: string | null | undefined, deal: DealPayment, hints: CheckoutHints | undefined, dealState: DealState): Promise<DealApplied> {
    const moved = (): DealApplied | null => {
        const m = gate.moved();
        return m && !m.ok ? { ok: false, blocked: true, reason: m.reason } : null;
    };
    const stop = moved();
    if (stop) return stop;
    // The card may follow the store to a hosted payment page; the store's discount code may
    // not (lib/domain-lock, checkDealCodePage). Asked here, and again at the moment of typing.
    const onStore = (): DealApplied | null => {
        const here = checkDealCodePage(page.url(), lockedDomain);
        return here.ok ? null : { ok: false, reason: here.reason };
    };
    const away = deal.code === null ? null : onStore();
    if (away) return away;
    const max = deal.maxTotal;
    const within = (n: number) => n <= max + 0.005;
    const usd = (n: number) => "$" + n.toFixed(2);

    // The total is read STRICTLY (lib/extract-total-price, extractCheckoutTotalStrict): the row
    // that says "Total" — never "Subtotal", never a struck-through old price, never a guess from
    // the other prices on the page. Unreadable means stop. A hint (total_selector) can name the
    // element when a checkout's total row cannot be found by its words.
    const totalSelector = isPlainCss(hints?.total_selector) ? (hints!.total_selector as string) : undefined;
    // A hinted element is believed only while it AGREES with the row the page itself calls
    // "Total", when there is one. A hint (from the shared hints, or from an agent that was
    // talked into it) pointing at the Subtotal would otherwise pass the checks below on a
    // number that is not what the card will be charged.
    const readNow = async () => {
        const byWords = await extractCheckoutTotalStrict(page).catch(() => null);
        if (!totalSelector) return byWords;
        const byHint = await extractCheckoutTotalStrict(page, totalSelector).catch(() => null);
        if (!byHint || !byWords) return byHint;
        return byHint.currency === byWords.currency && Math.abs(byHint.amount - byWords.amount) < 0.005 ? byHint : null;
    };

    /** The visible USD total, polled for up to `ms`. null = unreadable; "non_usd" = another currency. */
    const readTotal = async (ms: number): Promise<number | null | "non_usd"> => {
        const until = Date.now() + ms;
        let sawNonUsd = false;
        for (;;) {
            const price = await readNow();
            if (price && price.currency === "USD") return price.amount;
            if (price) sawNonUsd = true;
            if (Date.now() >= until) return sawNonUsd ? "non_usd" : null;
            await page.waitForTimeout(DEAL_TOTAL_POLL_MS);
        }
    };
    const NOT_USD: DealApplied = { ok: false, reason: "The checkout total is not shown in US dollars, so it could not be checked against the deal order. The card was NOT typed and nothing was charged." };

    // 1. The total BEFORE the code: the page must not ask for more than the order was priced for.
    //    (It is also the number the drop is measured from — see step 3.)
    const before = await readTotal(3_000);
    if (before === "non_usd") return NOT_USD;
    if (before === null) {
        return { ok: false, reason: "The checkout total could not be read, so it could not be checked against the deal order. The card was NOT typed and nothing was charged." };
    }
    if (before > deal.listTotal + 0.005) {
        return {
            ok: false,
            reason: `The checkout total is ${usd(before)}, above the ${usd(deal.listTotal)} this deal order was priced for. ` +
                "The card was NOT typed, the discount code was not used, and nothing was charged. The cart, shipping or price differs from the order: cancel the token and request a new one with the total the page shows now.",
        };
    }
    // …and not much less either. The order was priced from the total the agent read on this
    // page a moment ago; a "total" well under it is not the same number (a subtotal, another
    // cart) and nothing measured from it would mean anything.
    if (before < deal.listTotal * 0.95 - 0.005) {
        return {
            ok: false,
            reason: `The checkout total reads ${usd(before)}, well below the ${usd(deal.listTotal)} this deal order was priced for. ` +
                "The card was NOT typed, the discount code was not used, and nothing was charged. Check the cart and the total; if the page really shows a different total now, cancel the token and request a new one with it.",
        };
    }
    if (deal.code === null) {
        // A deal with nothing to type: the total as it stands must fit the card.
        return within(before)
            ? { ok: true, total: before }
            : { ok: false, reason: `The checkout total is ${usd(before)}, above the card amount ${usd(max)}. The card was NOT typed and nothing was charged.` };
    }

    // 2. Type the code — into a discount field of the store's own page, nowhere else.
    {
        let field: ElementHandle | null = null;
        const candidates = [...(isPlainCss(hints?.discount_selector) ? [hints!.discount_selector as string] : []), ...DISCOUNT_SELECTORS];
        for (const selector of candidates) {
            let els: ElementHandle[] = [];
            try { els = (await page.$$(selector)) as ElementHandle[]; } catch { /* a selector the page cannot run */ }
            for (const el of els) {
                if (await isDiscountField(gate, page, el)) { field = el; break; }
            }
            if (field) break;
        }
        if (!field) {
            // No attribute gives it away: look for a field by its <label> ("Discount code", "Promo code" …).
            let labels: ElementHandle[] = [];
            try { labels = (await page.$$("label")) as ElementHandle[]; } catch { /* no labels */ }
            for (const label of labels.slice(0, 200)) {
                const says = await label.evaluate((l) => (l.textContent || "").trim().slice(0, 120)).catch(() => "");
                if (!DISCOUNT_FIELD_SHAPE.test(says)) continue;
                const control = (await label.evaluateHandle((l) => (l as HTMLLabelElement).control).catch(() => null))?.asElement() ?? null;
                if (control && await isDiscountField(gate, page, control as ElementHandle)) { field = control as ElementHandle; break; }
            }
        }
        if (!field) {
            return {
                ok: false,
                reason: "No discount code field was found on the checkout page, so the deal discount could not be applied. " +
                    "The card was NOT typed and nothing was charged. If the field is behind a toggle (e.g. \"Show order summary\"), " +
                    "pass a pre_steps selector that opens it and a discount_selector hint, then try again.",
            };
        }
        const gone = moved() ?? onStore();
        if (gone) return gone;
        try {
            // From here on the code has been at the page: whatever happens next, the caller
            // has a code to take back if no payment follows (fillCheckoutForm).
            dealState.codeEntered = true;
            await field.fill(deal.code);
            // The button that applies the code: the hinted one; else an "Apply" / "Redeem" button
            // sitting with the field (many checkouts keep it disabled until text is typed, hence
            // the short wait); else Enter in the field. Only a button whose OWN WORDS say
            // apply / redeem is ever clicked here — never a Pay / Submit / Continue button.
            // The hinted button is held to exactly that rule: a selector is a place to look,
            // not permission to click whatever is there (a hint that named the Pay button
            // would otherwise submit the order before the total was checked).
            const mayApply = async (b: ElementHandle | null): Promise<boolean> => {
                if (!b) return false;
                const says = await b.evaluate(BUTTON_WORDS).catch(() => "");
                return APPLY_WORDS_RE.test(says) && !PAY_WORDS_RE.test(says);
            };
            let applyBtn: ElementHandle | null = isPlainCss(hints?.discount_apply_selector)
                ? await page.$(hints!.discount_apply_selector as string).catch(() => null) : null;
            if (!(await mayApply(applyBtn))) applyBtn = null;
            if (!applyBtn) {
                await page.waitForTimeout(150);
                applyBtn = (await field.evaluateHandle((e) => {
                    const says = (b: Element) => ((b as HTMLElement).innerText || (b as HTMLInputElement).value || b.getAttribute("aria-label") || "").trim();
                    let scope: Element | null = (e as Element).closest("form") ?? (e as Element).parentElement;
                    for (let depth = 0; scope && depth < 4; depth++) {
                        const hit = Array.from(scope.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]'))
                            .find((b) => /^(apply|redeem)\b/i.test(says(b)) && !(b as HTMLButtonElement).disabled);
                        if (hit) return hit;
                        if (scope.tagName === "FORM") break;
                        scope = scope.parentElement;
                    }
                    return null;
                }).catch(() => null))?.asElement() as ElementHandle | null ?? null;
                if (!(await mayApply(applyBtn))) applyBtn = null;
            }
            if (applyBtn && (await applyBtn.ownerFrame().catch(() => null)) === page.mainFrame() && await applyBtn.isVisible().catch(() => false) && !gate.moved()) {
                await applyBtn.click();
            } else {
                await field.press("Enter");
            }
        } catch {
            // Never rethrow or quote: a Playwright error carries the value it was typing.
            return { ok: false, reason: "The discount code could not be entered on the checkout page. The card was NOT typed and nothing was charged." };
        }
    }

    // 3. Watch the total. The code counts as applied only when the total has DROPPED by the
    //    order's discount (a total that was already under the card amount proves nothing) AND
    //    is within the card amount. Otherwise: the page refuses the code, or time runs out.
    const dropped = (n: number) => n <= before - deal.discount + 0.01;
    let last: number | null = null;
    let nonUsd = false;
    const deadline = Date.now() + DEAL_TOTAL_WAIT_MS;
    for (;;) {
        const gone = moved();
        if (gone) return gone;
        const price = await readNow();
        if (price) {
            nonUsd = price.currency !== "USD";
            last = nonUsd ? null : price.amount;
            if (last !== null && dropped(last) && within(last)) return { ok: true, total: last };
        }
        // The code is cut out of the WHOLE page text first, and only then is a piece taken.
        // (Cutting the piece first could slice through the code — "…ZZ-ABCD" at the edge of
        // the window — and what is left of it no longer matches, so it would pass the last
        // scrub in finish() and reach the agent.)
        const text = hideDealCode(await readableText(page).catch(() => ""), deal.code);
        const refused = CODE_REFUSED_RE.exec(text);
        if (refused) {
            return {
                ok: false,
                reason: "The shop did not accept the deal's discount code. The card was NOT typed and nothing was charged.",
                detail: text.slice(Math.max(0, refused.index - 60), refused.index + 160),
            };
        }
        if (Date.now() >= deadline) break;
        await page.waitForTimeout(DEAL_TOTAL_POLL_MS);
    }
    if (nonUsd) return NOT_USD;
    if (last === null) {
        return { ok: false, reason: "The checkout total could not be read after the discount code was entered, so it could not be checked against the card amount. The card was NOT typed and nothing was charged." };
    }
    if (!dropped(last)) {
        return {
            ok: false,
            reason: `The discount code was entered but the checkout total did not come down (it shows ${usd(last)}; the deal takes ${usd(deal.discount)} off). ` +
                "The card was NOT typed and nothing was charged. The code may not apply to this cart (different items or quantity than the deal order).",
        };
    }
    return {
        ok: false,
        reason: `After the discount code the checkout total is ${usd(last)}, above the card amount ${usd(max)}. ` +
            "The card was NOT typed and nothing was charged. The cart may differ from the deal order (items, quantity, shipping), or the price changed.",
    };
}

// ============================================================
// DEAL CODE — taking it back off the checkout after an attempt that did not pay.
//
// Best effort, and only ever called when no order can exist (see settleDealCode in
// fillCheckoutForm). The page is the store's own (same rule as typing the code). The one
// thing clicked is a control whose own words say remove / delete / clear AND that is about
// the discount — it names the code, says "discount / coupon / promo / code", or is the bare
// "Remove" button sitting in the small element that shows the code. Never a control about
// items, the cart, an address or paying. Nothing here can change the result of the attempt:
// every failure is swallowed, and the server deletes the code at the shop regardless.
// ============================================================
const DEAL_REMOVE_TIMEOUT_MS = 4_000;

async function removeDealCodeFromPage(page: Page, lockedDomain: string | null | undefined, code: string): Promise<boolean> {
    try {
        if (page.isClosed() || !checkDealCodePage(page.url(), lockedDomain).ok) return false;
        const control = (await page.evaluateHandle((theCode: string) => {
            const flat = (t: string) => t.replace(/[\s-]/g, "").toUpperCase();
            const want = flat(theCode);
            // Its visible text, its value, its aria-label, its title — each on its own: an icon
            // button reads "×" on the page and "Remove discount" to a screen reader.
            const names = (b: Element) => [(b as HTMLElement).innerText, (b as HTMLInputElement).value, b.getAttribute("aria-label"), b.getAttribute("title")]
                .map((v) => (v || "").trim()).filter(Boolean);
            for (const b of Array.from(document.querySelectorAll('button, [role="button"], input[type="button"], a'))) {
                const said = names(b);
                if (!said.some((w) => /^(remove|delete|clear)\b/i.test(w))) continue;
                const t = said.join(" ");
                if (/\b(pay|submit|place|complete|continue|checkout|buy|item|product|cart|address|card|account)\b/i.test(t)) continue;
                if (flat(t).includes(want) || /discount|coupon|promo|voucher|\bcode\b/i.test(t)) return b;
                // A bare "Remove" / "×" button: only when its small container is the one showing the code.
                const box = b.parentElement;
                const around = box ? flat(box.textContent || "") : "";
                if (around.length <= 120 && around.includes(want)) return b;
            }
            return null;
        }, code)).asElement() as ElementHandle | null;
        if (!control) return false;
        if ((await control.ownerFrame().catch(() => null)) !== page.mainFrame()) return false;
        if (!(await control.isVisible().catch(() => false))) return false;
        await control.click({ timeout: 1_500 });
        await page.waitForTimeout(300);   // let the checkout take the removal in before the browser closes
        return true;
    } catch {
        return false;   // never quote the error: a Playwright message can carry page text
    }
}

/** Internal implementation — called by fillCheckoutForm inside a timeout wrapper */
async function _fillCheckoutFormInner(
    page: Page,
    checkoutUrl: string,
    cardData: CardData,
    hints?: CheckoutHints,
    deal?: DealPayment,
    dealState: DealState = {}
): Promise<PaymentResult> {
    const gate = new CardGate(page, cardData.merchant_domain);
    try {
        // ✅ FIX: Skip navigation if page already loaded (Single Browser reuse from auto_pay_checkout)
        // Prevents double-navigate which would reload page and lose cart/session state.
        const currentUrl = page.url();
        const baseCheckoutUrl = checkoutUrl.split("?")[0];
        let landedUrl = currentUrl;
        if (!currentUrl || currentUrl === "about:blank" || !currentUrl.startsWith(baseCheckoutUrl)) {
            // ⚠️ COLD BROWSER: execute_payment lands here with a fresh, COOKIELESS context — none of the
            // agent's own browsing session carries over. This only works when checkout_url is RESUMABLE
            // cold: the cart, final total and card fields must be reconstructable server-side from the URL
            // alone (Shopify /checkouts/c/<token>, Etsy token URLs). For cookie/session-bound carts the
            // page loads empty or redirects to /cart|/login and no card fields will be found.
            await page.goto(checkoutUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
            landedUrl = page.url();
        }
        // Heuristic: did the cold load bounce off the intended checkout (cart/session not carried)?
        const landedElsewhere = (() => {
            try {
                const want = new URL(checkoutUrl);
                const got = new URL(landedUrl);
                return got.host !== want.host || got.pathname.split("/")[1] !== want.pathname.split("/")[1];
            } catch { return false; }
        })();

        // ============================================================
        // STRATEGY 0: Pre-steps — click to open/reveal the payment form
        // Agent provides selectors to click BEFORE filling (e.g. accordion, tab, modal)
        // ============================================================
        if (hints?.pre_steps && hints.pre_steps.length > 0) {
            for (const selector of hints.pre_steps) {
                if (!isPlainCss(selector)) continue;
                try {
                    const el = await page.$(selector);
                    if (el && await el.isVisible()) {
                        await el.click();
                        await page.waitForTimeout(500); // brief pause for animation
                    }
                } catch { /* non-fatal — continue */ }
            }
        }

        // 🔒 DOMAIN LOCK — armed on the page in front of us now, then held for every
        // field (CardGate). The card goes only on its own store or a hosted payment
        // page that store handed off to (lib/domain-lock.ts).
        const lock = gate.arm();
        if (!lock.ok) {
            return { success: false, status: "blocked", message: lock.reason };
        }

        // ============================================================
        // DEAL ORDER — the discount comes BEFORE the card (design: the card is for the
        // discounted total, so a card typed without the discount can only be declined or
        // overpay). Same browser, same locked page. Anything short of "the code is on the
        // page and the total is within the card amount" stops here: no card field is touched.
        // ============================================================
        if (deal) {
            const applied = await applyDealCode(page, gate, cardData.merchant_domain, deal, hints, dealState);
            if (!applied.ok) {
                return {
                    success: false,
                    status: applied.blocked ? "blocked" : "deal_not_applied",
                    message: applied.reason,
                    ...(applied.detail ? { page_detail: applied.detail } : {}),
                };
            }
            dealState.total = applied.total;
        }

        let filledFields = 0;
        let cardNumberFilled = false;
        const stopIfMoved = (): PaymentResult | null => {
            const moved = gate.moved();
            return moved && !moved.ok ? { success: false, status: "blocked", message: moved.reason } : null;
        };

        // ============================================================
        // STRATEGY 0.5: Agent-provided selectors (from get_merchant_hints)
        // Tried first — agent already read the DOM and knows exact locations.
        // iframe_selector: card fields are searched INSIDE frames whose name holds
        // that fragment AND whose real origin is the store or a card-field provider.
        // No such frame → the card fields are not searched anywhere else (the main
        // page is where an order note lives; audit T11 F4 / T00 F1).
        // Name on card is always searched on the main page (outside iframe).
        // Falls through to Strategy 1 if the card number could not be placed.
        // ============================================================
        // A Shopify checkout is recognised from the page itself, so an agent that passes no
        // card selectors still gets its card fields found. Shopify keeps every card field in
        // its own frame (card-fields-number-…, -expiry-…, -verification_value-…, -name-…) served
        // by its card host; the default search below does not look inside frames and answered
        // no_fields on the first real deal order (26/11/2026). Selectors the agent did pass
        // are kept — the preset only fills what is missing.
        let cardFieldsFrom = 'agent hints';
        // ONE allowance for card frames to appear and load, shared by the two waits below (the
        // Shopify look-out, then "every attached frame has its page"). They used to run one
        // after the other with a fresh 8 seconds each (review, round 4).
        let cardFramesUntil = 0;
        if (!(hints && (hints.card_selector || hints.exp_selector || hints.cvv_selector))) {
            await page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
            const hasShopifyCardFrames = () => page.frames().some((f) =>
                f !== page.mainFrame() && /^card-fields-number/.test(f.name()) &&
                isTrustedCardFrame(f.url(), cardData.merchant_domain));
            // The frames are attached after 'load' and sit at about:blank until their own page
            // arrives; one look right after 'load' missed them on a slow checkout (a real run
            // answered no_fields, the next one on the same link found them). On a page that is
            // building them, give them a few seconds.
            let shopifyCardFrames = hasShopifyCardFrames();
            if (!shopifyCardFrames && (/\/checkouts\//.test(page.url()) || await page.$('iframe[name^="card-fields"], [id*="card-fields" i]').catch(() => null))) {
                cardFramesUntil = Date.now() + CARD_FRAMES_WAIT_MS;
                while (!shopifyCardFrames && Date.now() < cardFramesUntil) {
                    await page.waitForTimeout(400).catch(() => {});
                    shopifyCardFrames = hasShopifyCardFrames();
                }
            }
            if (shopifyCardFrames) { hints = { ...SHOPIFY_CARD_PRESET, ...(hints ?? {}) }; cardFieldsFrom = "Z-ZERO's Shopify preset"; }
        }

        if (hints && (hints.card_selector || hints.exp_selector || hints.cvv_selector)) {
            let cardContexts: (Frame | Page)[] = [page];
            const frameName = hints.iframe_selector;   // read once: closures below cannot rely on `hints` staying narrowed
            if (frameName) {
                // Card frames load after the page; until then they sit at about:blank
                // and fail the origin check.
                await page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
                const loadedCardFrames = () => page.frames().filter((f) =>
                    f !== page.mainFrame() &&
                    f.name().includes(frameName) &&
                    isTrustedCardFrame(f.url(), cardData.merchant_domain)
                );
                // Wait until EVERY card frame the page has attached has its own page (bounded).
                // One look right after 'load' could find only the number frame — or none — and
                // this branch (selectors given by the agent, e.g. from get_merchant_hints) did not
                // wait at all, so an agent that followed the hints was the one more likely to
                // fail (independent review, 27/11/2026).
                const attachedCardFrames = () => page.$$eval('iframe', (els, n) =>
                    els.filter((e) => (e.getAttribute('name') || '').includes(n as string)).length, frameName).catch(() => 0);
                const framesUntil = cardFramesUntil || Date.now() + CARD_FRAMES_WAIT_MS;
                for (;;) {
                    const attached = await attachedCardFrames();
                    if (attached > 0 && loadedCardFrames().length >= attached) break;
                    if (Date.now() >= framesUntil) break;
                    await page.waitForTimeout(400).catch(() => {});
                }
                cardContexts = loadedCardFrames();
            }

            // Which frame is FOR which field. A hosted card form can give every field its own
            // frame and still build ALL the inputs into each of them (Shopify: the frames
            // card-fields-number-…, -expiry-…, -verification_value-…, -name-… each hold #number,
            // #expiry, #verification_value and #name; only the one the frame is named after is
            // live). Taking the first frame that has the selector typed the expiry and the CVV
            // into the dead copies inside the number frame. So the frame named for the field
            // is tried first; the others keep their order behind it.
            const FRAME_FOR: Record<FieldKind, RegExp> = {
                number: /number/i, exp: /expir/i, cvv: /verification|security|cvv|cvc|csc/i, name: /name/i,
            };
            const frameRank = (ctx: Frame | Page, kind: FieldKind): number => {
                if (!frameName || ctx === page) return 0;
                const own = (ctx as Frame).name().split(frameName).join("");
                return FRAME_FOR[kind].test(own) ? 1 : 0;
            };
            // A frame NAMED for one field never receives another field's value. The frames of
            // such a form each hold dead copies of every input; when the frame for this field
            // has not loaded, falling back to a sibling typed the value into a dead copy and
            // counted the field as filled (independent review, 27/11/2026). Frames that are not
            // named for any field (one frame holding the whole card form) are used as before.
            const namedForAnother = (ctx: Frame | Page, kind: FieldKind): boolean => {
                if (!frameName || ctx === page) return false;
                const own = (ctx as Frame).name().split(frameName).join("");
                if (FRAME_FOR[kind].test(own)) return false;
                return (Object.keys(FRAME_FOR) as FieldKind[]).some((k) => k !== kind && FRAME_FOR[k].test(own));
            };
            const fillHint = async (selector: string | undefined, value: string, kind: FieldKind, contexts: (Frame | Page)[]): Promise<boolean> => {
                if (!isPlainCss(selector)) return false;
                const inOrder = contexts.filter((c) => !namedForAnother(c, kind)).sort((a, b) => frameRank(b, kind) - frameRank(a, kind));
                for (const ctx of inOrder) {
                    const el = await ctx.$(selector).catch(() => null);
                    if (el) return smartFill(gate, el, value, kind);
                }
                return false;
            };

            let hintFilled = 0;
            if (await fillHint(hints.card_selector, cardData.number, 'number', cardContexts)) { hintFilled++; cardNumberFilled = true; }
            if (hints.exp_selector) {
                // Expiry combined (with space-padded slash for Shopify: "MM / YY")
                if (await fillHint(hints.exp_selector, `${cardData.exp_month} / ${cardData.exp_year.slice(-2)}`, 'exp', cardContexts)) hintFilled++;
            } else if (hints.exp_month_selector) {
                if (await fillHint(hints.exp_month_selector, cardData.exp_month, 'exp', cardContexts)) hintFilled++;
                if (await fillHint(hints.exp_year_selector, cardData.exp_year, 'exp', cardContexts)) hintFilled++;
            }
            if (await fillHint(hints.cvv_selector, cardData.cvv, 'cvv', cardContexts)) hintFilled++;
            // Name on card — in the card frames when the form keeps it there (Shopify does:
            // its own frame, and the checkout will not pay without it), else on the main page.
            if (cardNumberFilled && await fillHint(hints.name_selector, cardData.name, 'name',
                hints.iframe_selector ? [...cardContexts, page] : [page])) hintFilled++;

            const stopped = stopIfMoved();
            if (stopped) return stopped;

            if (cardNumberFilled) {
                filledFields += hintFilled;
                const modeNote = `${filledFields} fields injected via ${cardFieldsFrom}${hints.iframe_selector ? ' (iframe mode)' : ''}.`;

                // Must actually submit to have any chance of a real payment.
                let clicked = false;
                if (isPlainCss(hints.submit_selector)) {
                    const btn = await page.$(hints.submit_selector).catch(() => null);
                    if (btn) {
                        const c = await clickIfStillLocked(gate, btn, dealState);
                        if (typeof c === 'object') return { success: false, status: 'blocked', message: c.ok ? '' : c.reason };
                        clicked = c === 'clicked';
                    }
                }

                if (!clicked) {
                    // Fields filled but no submit happened → NOT a payment. Do not fabricate success.
                    return {
                        success: false,
                        status: 'not_submitted',
                        message:
                            `${modeNote} No submit/pay button was clicked (provide a submit_selector via get_merchant_hints). ` +
                            `The order was NOT placed and the token was NOT burned.`,
                    };
                }

                // Submitted — observe the real outcome before declaring success.
                const outcome = await detectPaymentOutcome(page, checkoutUrl);
                return outcomeToResult(outcome, modeNote);
            }
            // hints provided but the card number could not be placed → fall through to Strategy 1
        }

        // ============================================================
        // STRATEGY 1: Standard HTML form fields
        // Covers: plain forms, Shopify, WooCommerce, custom checkouts
        // Priority: autocomplete (W3C) → name → platform-specific → placeholder → aria-label
        // ============================================================
        const S = {
            number: [
                '[autocomplete="cc-number"]',
                'input[name="cardnumber"]',
                'input[name="card-number"]',
                'input[name="cc-number"]',
                'input[name="card_number"]',
                'input[name="checkout[payment][card_number]"]',       // Shopify
                'input[id="wc-stripe-cc-number"]',                    // WooCommerce
                'input[data-elements-stable-field-name="cardNumber"]',
                'input[placeholder*="card number" i]',
                'input[aria-label*="card number" i]',
            ],
            expiry: [
                '[autocomplete="cc-exp"]',
                'input[name="exp-date"]',
                'input[name="cc-exp"]',
                'input[name="expiry"]',
                'input[name="checkout[payment][card_expiry]"]',       // Shopify
                'input[placeholder*="MM / YY" i]',
                'input[placeholder*="MM/YY" i]',
                'input[aria-label*="expir" i]',
            ],
            exp_month: [
                '[autocomplete="cc-exp-month"]',
                'select[name="exp-month"]',
                'select[name="exp_month"]',
                'select[name="card_exp_month"]',
                'select[id*="exp-month" i]',
                'select[id*="exp_month" i]',
                'input[name="exp-month"]',
                'input[name="exp_month"]',
            ],
            exp_year: [
                '[autocomplete="cc-exp-year"]',
                'select[name="exp-year"]',
                'select[name="exp_year"]',
                'select[name="card_exp_year"]',
                'select[id*="exp-year" i]',
                'select[id*="exp_year" i]',
                'input[name="exp-year"]',
                'input[name="exp_year"]',
            ],
            cvv: [
                '[autocomplete="cc-csc"]',
                'input[name="cvc"]',
                'input[name="cvv"]',
                'input[name="cc-csc"]',
                'input[name="security_code"]',
                'input[name="checkout[payment][card_cvc]"]',          // Shopify
                'input[id="wc-stripe-cc-cvc"]',                       // WooCommerce
                'input[placeholder*="CVC" i]',
                'input[placeholder*="CVV" i]',
                'input[placeholder*="security" i]',
                'input[aria-label*="security code" i]',
                'input[aria-label*="CVC" i]',
            ],
            name: [
                '[autocomplete="cc-name"]',
                'input[name="ccname"]',
                'input[name="cc-name"]',
                'input[name="card-name"]',
                'input[name="card_name"]',
                'input[placeholder*="name on card" i]',
                'input[placeholder*="cardholder" i]',
                'input[aria-label*="name on card" i]',
            ],
        };

        // Card Number
        if (await tryFillField(gate, page, S.number, cardData.number, 'number')) { filledFields++; cardNumberFilled = true; }

        // Expiry: try combined MM/YY first
        const expiryValue = `${cardData.exp_month}/${cardData.exp_year.slice(-2)}`;
        let expiryFilled = await tryFillField(gate, page, S.expiry, expiryValue, 'exp');
        if (expiryFilled) filledFields++;

        // Expiry: fallback to separate month + year (works with both <input> AND <select>)
        if (!expiryFilled) {
            if (await tryFillField(gate, page, S.exp_month, cardData.exp_month, 'exp')) filledFields++;
            if (await tryFillField(gate, page, S.exp_year, cardData.exp_year, 'exp')) filledFields++;
        }

        // CVV
        if (await tryFillField(gate, page, S.cvv, cardData.cvv, 'cvv')) filledFields++;

        // Name on Card
        if (await tryFillField(gate, page, S.name, cardData.name, 'name')) filledFields++;

        const stopped1 = stopIfMoved();
        if (stopped1) return stopped1;

        // ============================================================
        // STRATEGY 2: Stripe Elements (iframe-based)
        // Stripe renders payment inputs inside iframes from js.stripe.com.
        // Stripe has 2 modes:
        //   - Unified: 1 iframe with all fields (card, exp, cvc in one)
        //   - Split: separate iframes per field (cardNumber, cardExpiry, cardCvc)
        // We handle both by scanning ALL matching Stripe frames.
        // ============================================================
        if (!cardNumberFilled) {
            await page.waitForLoadState("load", { timeout: 10_000 }).catch(() => {});
            // Recognised by the frame's real origin, never by its name or a substring of
            // its URL: any frame can call itself __privateStripeFrame or carry
            // "js.stripe.com" in a query string (audit MCP-03 / N3).
            const stripeFrames = page.frames().filter((f) => {
                try {
                    const u = new URL(f.url());
                    return u.protocol === 'https:' && (u.hostname === 'stripe.com' || u.hostname.endsWith('.stripe.com'));
                } catch { return false; }
            });

            for (const frame of stripeFrames) {
                if (await tryFillField(gate, frame, [
                    'input[name="cardnumber"]',
                    'input[autocomplete="cc-number"]',
                    'input[data-elements-stable-field-name="cardNumber"]',
                ], cardData.number, 'number')) { filledFields++; cardNumberFilled = true; }

                // Expiry (Stripe uses MM/YY without slash)
                if (await tryFillField(gate, frame, [
                    'input[name="exp-date"]',
                    'input[autocomplete="cc-exp"]',
                    'input[data-elements-stable-field-name="cardExpiry"]',
                ], `${cardData.exp_month}${cardData.exp_year.slice(-2)}`, 'exp')) filledFields++;

                if (await tryFillField(gate, frame, [
                    'input[name="cvc"]',
                    'input[autocomplete="cc-csc"]',
                    'input[data-elements-stable-field-name="cardCvc"]',
                ], cardData.cvv, 'cvv')) filledFields++;
            }
            const stopped2 = stopIfMoved();
            if (stopped2) return stopped2;
        }

        if (filledFields === 0) {
            return {
                success: false,
                status: 'no_fields',
                message:
                    "Could not detect any credit card fields on this page. " +
                    (landedElsewhere
                        ? "The checkout URL redirected elsewhere (see page_detail) — the cart/session likely did not carry over. " +
                          "Z-Zero opens its OWN fresh browser, so checkout_url must be resumable on its own " +
                          "(e.g. a Shopify/Etsy checkout-token URL), not a page that needs the agent's logged-in session. "
                        : "") +
                    "The checkout form may use an unsupported format, or the page requires a logged-in session.",
                ...(landedElsewhere ? { page_detail: `landed on: ${landedUrl}` } : {}),
            };
        }

        // ============================================================
        // LOOK FOR "PAY" / "SUBMIT" BUTTON
        // ============================================================
        const payButtonSelectors = [
            'button[type="submit"]',
            'button:has-text("Pay")',
            'button:has-text("Submit")',
            'button:has-text("Place order")',
            'button:has-text("Complete")',
            'input[type="submit"]',
        ];

        let clicked = false;
        for (const selector of payButtonSelectors) {
            const btn = await page.$(selector).catch(() => null);
            if (!btn) continue;
            const c = await clickIfStillLocked(gate, btn, dealState);
            if (typeof c === 'object') return { success: false, status: 'blocked', message: c.ok ? '' : c.reason };
            if (c === 'clicked') { clicked = true; break; }
        }

        const fieldNote = `${filledFields} fields injected.`;

        if (!clicked) {
            // Form filled but no Pay button found → the order was never submitted.
            return {
                success: false,
                status: 'not_submitted',
                message:
                    `${fieldNote} No Pay/Submit button could be found or clicked, so the order was NOT placed ` +
                    `and the token was NOT burned. Use get_merchant_hints to supply a submit_selector.`,
            };
        }

        // Submitted — observe the real outcome (confirmed / declined / unconfirmed)
        // instead of blindly assuming success. receipt_id is set ONLY if a real one is scraped.
        const outcome = await detectPaymentOutcome(page, checkoutUrl);
        return outcomeToResult(outcome, fieldNote);
    } catch (error: unknown) {
        return {
            success: false,
            status: 'error',
            message: 'The browser failed during the checkout attempt.',
            page_detail: error instanceof Error ? error.message : String(error),
        };
    } finally {
        gate.dispose();
        // ============================================================
        // RAM WIPE - Critical security step
        // ============================================================
        // Overwrite card data with zeros before dereferencing
        cardData.number = "0000000000000000";
        cardData.cvv = "000";
        cardData.exp_month = "00";
        cardData.exp_year = "0000";
        cardData.name = "";
        // Note: browser.close() is handled by fillCheckoutForm's outer finally block
    }
}
