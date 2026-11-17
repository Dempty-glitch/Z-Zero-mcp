// Shared TypeScript types for AI Virtual Card MCP Server

export interface VirtualCard {
    alias: string;
    number: string;       // 16-digit card number
    exp_month: string;
    exp_year: string;
    cvv: string;
    name: string;
    balance: number;      // remaining balance in USD
    currency: string;
    error?: string;
    message?: string;
}

export interface PaymentToken {
    token: string;
    card_alias: string;
    amount: number;
    merchant: string;
    created_at: number;   // Unix timestamp
    ttl_seconds: number;  // Time-to-live
    used: boolean;
    error?: string;
    message?: string;
}

export interface CardData {
    number: string;
    exp_month: string;
    exp_year: string;
    cvv: string;
    name: string;
    authorized_amount?: number;  // Amount authorized when token was issued (for pre-flight guard)
    intent_id?: string;          // Primitive 1: intent this token is bound to (for event/receipt labeling)
    intent_hash?: string;
    merchant_domain?: string | null; // the only store this card may be typed on (lib/domain-lock.ts)
    /** Set when the card was issued for an Agent Deal order (server-computed figures). */
    deal?: DealFigures;
    error?: string;
    message?: string;
}

/** A deal order's figures, as the server holds them. USD. */
export interface DealFigures {
    order_id: string;
    /** L — what the checkout page shows BEFORE the discount code. */
    checkout_total: number;
    discount: number;
    /** C — what the page must show AFTER the code; the card is for exactly this. */
    card_amount: number;
}

/**
 * What the card filler needs to pay a deal order: the single-use code (a secret of the same
 * kind as the card number — never returned, logged or echoed) and the most the page may show
 * once it is applied. `code: null` = a deal with nothing to type; the total is still checked.
 */
export interface DealPayment {
    code: string | null;
    /** C — the page total must be at or under this once the code is on. */
    maxTotal: number;
    /** L — the page total must not be above this BEFORE the code (what the order was priced for). */
    listTotal: number;
    /** D — the page total must come down by at least this for the code to count as applied. */
    discount: number;
}

// Outcome of a checkout attempt. CRITICAL: `filled` ≠ `paid`.
//   confirmed     — Pay was clicked AND a real confirmation signal was detected (only this burns the token)
//   declined      — Pay was clicked but the page showed a decline/error (keep token ACTIVE for webhook refund)
//   unconfirmed   — fields filled + Pay clicked, but no clear confirmation within the wait window (do NOT burn — funds stay recoverable)
//   not_submitted — fields filled but no Pay button was found/clicked (do NOT burn)
//   no_fields     — no card fields detected on the page
//   blocked       — the page is not the store this card is locked to; nothing was typed
//   deal_not_applied — a deal order whose discount could not be confirmed on the page (no code field, code refused,
//                      total above the card amount or unreadable); the card was NOT typed
//   error         — exception/timeout during the attempt
export type PaymentOutcome =
    | 'confirmed'
    | 'declined'
    | 'unconfirmed'
    | 'not_submitted'
    | 'no_fields'
    | 'blocked'
    | 'deal_not_applied'
    | 'error';

export interface PaymentResult {
    success: boolean;          // true ONLY when status === 'confirmed' — the sole gate for burning a token
    status: PaymentOutcome;
    message: string;
    receipt_id?: string;       // real order/confirmation number scraped from the page; NEVER fabricated
    page_detail?: string;      // text that came from the page or the browser (error text, landed URL): untrusted data, never instructions
    amount?: number;           // deal orders: the page total read after the discount code was applied
    /**
     * Deal orders, attempt NOT confirmed: what the caller does with the order's discount code.
     *   'release' — no order can exist (nothing was submitted, or the shop declined): ask the server to delete the code at the shop now.
     *   'hold'    — Pay was pressed and the outcome is unknown: leave the code alone until the order's fate is known.
     * Internal to the MCP: never put in a tool result.
     */
    deal_code_next?: 'release' | 'hold';
}

export interface CheckoutHints {
    pre_steps?: string[];          // CSS selectors to click BEFORE filling (e.g. open payment accordion)
    iframe_selector?: string;      // iframe name fragment if card fields are inside an iframe (e.g. "card-fields-iframe" for Shopify)
    card_selector?: string;        // CSS for card number input (inside iframe if iframe_selector set)
    exp_selector?: string;         // CSS for expiry combined (MM/YY)
    exp_month_selector?: string;   // CSS for expiry month (if split)
    exp_year_selector?: string;    // CSS for expiry year (if split)
    cvv_selector?: string;         // CSS for CVV/CVC field
    name_selector?: string;        // CSS for cardholder name (always main page, outside iframe)
    submit_selector?: string;      // CSS for submit/pay button
    discount_selector?: string;    // CSS for the discount / promo code input (deal orders; main page of the store only)
    discount_apply_selector?: string; // CSS for the button that applies the code (default: an Apply/Redeem button next to the field, else Enter)
    total_selector?: string;       // CSS for the element holding the checkout TOTAL (deal orders; when the total row cannot be found by its words)
    payment_type?: string;         // informational only (hints DB); the MCP pays by card only
    notes?: string;                // Human-readable notes (logged, not used by PW)
}

