// extract-total-price.ts
// Reads the checkout total off a page for auto_pay_checkout — as a CROSS-CHECK
// against the ceiling the agent passes (max_amount), never as the authority.
//
// Rules (audit T12 F4, T13 F3; M.3):
//   - only text a person can see counts: not display:none, not transparent,
//     not a 0px font, not parked off-screen. A page used to get a $5 item
//     charged as $49 by hiding "$49.00" somewhere;
//   - a number is a price only with a currency mark next to it ("48 items" is
//     not $48);
//   - "0,49 $" is forty-nine cents, "1.234,56 €" is one thousand two hundred…;
//   - the currency is read with the number. Anything not clearly US dollars is
//     reported as such; the caller does not convert it.

import type { Page } from "playwright";

export type PriceCurrency = "USD" | "NON_USD";
export interface DetectedPrice {
    amount: number;
    currency: PriceCurrency;
    /** The visible text the number came from (page data — untrusted). */
    source: string;
}

const NON_USD_SYMBOL = /[€£¥₹₩₺₽฿₴₫₱₦₪]|\b(?:CA|C|A|AU|NZ|HK|R|S|SG|MX|NT)\$/;
const NON_USD_CODE = /\b(?:EUR|GBP|JPY|CNY|RMB|INR|AUD|CAD|CHF|SGD|HKD|NZD|SEK|NOK|DKK|KRW|MXN|BRL|ZAR|AED|THB|MYR|PHP|VND|IDR|PLN|TRY|TWD|ILS|CZK|HUF)\b/;
const USD_MARK = /US\$|\bUSD\b|\$/;

/** "1,234.56" · "0,49" · "1.234,56" · "1,234" · "49" → number, or null. */
export function parseAmount(raw: string): number | null {
    const s = raw.replace(/[\s  ']/g, "");
    if (!/^\d[\d.,]*$/.test(s)) return null;
    const lastDot = s.lastIndexOf(".");
    const lastComma = s.lastIndexOf(",");
    let normalized: string;
    if (lastDot >= 0 && lastComma >= 0) {
        // The later separator is the decimal one.
        normalized = lastDot > lastComma ? s.replace(/,/g, "") : s.replace(/\./g, "").replace(",", ".");
    } else if (lastComma >= 0) {
        const decimals = s.length - lastComma - 1;
        // "1,234" / "12,345,678" = thousands; "0,49" / "12,5" = decimals
        normalized = decimals === 3 && /^\d{1,3}(,\d{3})+$/.test(s) ? s.replace(/,/g, "") : s.replace(/,(?=\d+$)/, ".").replace(/,/g, "");
    } else if (lastDot >= 0) {
        const decimals = s.length - lastDot - 1;
        normalized = decimals === 3 && /^\d{1,3}(\.\d{3})+$/.test(s) ? s.replace(/\./g, "") : s;
    } else {
        normalized = s;
    }
    const v = Number(normalized);
    return Number.isFinite(v) && v > 0 ? Math.round(v * 100) / 100 : null;
}

/**
 * A price in a string: a number with a currency mark right before or after it.
 * Returns null when there is no such pair.
 */
export function parsePriceText(text: string): DetectedPrice | null {
    const t = text.normalize("NFKC");
    const MONEY = /((?:[A-Z]{2,3})?\$|US\$|[€£¥₹₩₺₽฿₴₫₱₦₪]|\b[A-Z]{3}\b)?\s*(\d[\d.,\s ]*\d|\d)\s*((?:[A-Z]{2,3})?\$|[€£¥₹₩₺₽฿₴₫₱₦₪]|\b[A-Z]{3}\b)?/g;
    for (const m of t.matchAll(MONEY)) {
        const before = m[1] || "";
        const after = m[3] || "";
        const mark = (before + " " + after).trim();
        if (!mark) continue;
        const isNonUsd = NON_USD_SYMBOL.test(mark) || NON_USD_CODE.test(mark);
        const isUsd = !isNonUsd && USD_MARK.test(mark);
        if (!isNonUsd && !isUsd) continue; // e.g. "48 ITEMS"
        const amount = parseAmount(m[2]);
        if (amount === null) continue;
        return { amount, currency: isUsd ? "USD" : "NON_USD", source: m[0].trim().slice(0, 40) };
    }
    return null;
}

/**
 * Multi-strategy total price extractor, visible text only.
 *   1. Known total selectors for major platforms (Shopify, Stripe, Woo, generic)
 *   2. Short visible texts that mention "total" / "amount due" / "you pay"
 *   3. Median of all visible prices on the page (low confidence)
 */
export async function extractTotalPrice(page: Page): Promise<DetectedPrice | null> {
    const candidates: { strategy: number; text: string }[] = await page.evaluate(() => {
        const visible = (el: Element): boolean => {
            const r = el.getBoundingClientRect();
            if (r.width < 1 || r.height < 1) return false;
            const docW = Math.max(document.documentElement.scrollWidth, window.innerWidth);
            const docH = Math.max(document.documentElement.scrollHeight, window.innerHeight);
            const left = r.left + window.scrollX;
            const top = r.top + window.scrollY;
            if (left + r.width <= 0 || top + r.height <= 0 || left >= docW || top >= docH) return false;
            let opacity = 1;
            for (let n: Element | null = el; n; n = n.parentElement) {
                const s = getComputedStyle(n);
                if (s.display === "none" || s.visibility === "hidden") return false;
                opacity *= parseFloat(s.opacity || "1");
            }
            if (opacity < 0.1) return false;
            return parseFloat(getComputedStyle(el).fontSize || "16") >= 6;
        };
        const textOf = (el: Element) => ((el as HTMLElement).innerText || "").trim();
        const out: { strategy: number; text: string }[] = [];

        const known = [
            '[data-checkout-payment-amount]', '.payment-due__price',
            '[data-testid="total-amount"]', '.OrderAmountRow--total .OrderAmountRow-amount',
            '.order-total .amount', '.woocommerce-Price-amount.amount',
            '[data-testid*="total" i]', '[class*="order-total" i]', '[class*="total-price" i]',
            '[class*="grand-total" i]', '[id*="order-total" i]', '[id*="grand-total" i]',
            'span[class*="total"]', 'td[class*="total"]',
        ];
        for (const sel of known) {
            for (const el of Array.from(document.querySelectorAll(sel))) {
                if (visible(el)) out.push({ strategy: 1, text: textOf(el) });
            }
        }
        for (const el of Array.from(document.querySelectorAll("body *"))) {
            if (el.children.length >= 5) continue;
            const t = textOf(el).toLowerCase();
            // "total" as a WORD: includes("total") also took a bare "Subtotal $2.00" row for
            // the total, and the card was sized for the goods without shipping (review, round 6).
            if ((/\btotal\b/.test(t) || t.includes("amount due") || t.includes("you pay")) && t.length < 200 && visible(el)) {
                out.push({ strategy: 2, text: textOf(el) });
            }
        }
        for (const el of Array.from(document.querySelectorAll("body *"))) {
            if (el.children.length === 0 && visible(el)) {
                const t = textOf(el);
                if (t && t.length < 200) out.push({ strategy: 3, text: t });
            }
        }
        return out.slice(0, 3000);
    }).catch(() => []);

    for (const strategy of [1, 2]) {
        for (const c of candidates.filter((x) => x.strategy === strategy)) {
            const p = parsePriceText(c.text);
            if (p) {
                console.error(`[PRICE] Strategy ${strategy}: ${p.currency} ${p.amount}`);
                return p;
            }
        }
    }

    // Strategy 3: median of every visible price — low confidence, same currency only.
    const all = candidates.filter((x) => x.strategy === 3)
        .map((c) => parsePriceText(c.text))
        .filter((p): p is DetectedPrice => p !== null && p.amount < 10_000);
    if (all.length > 0) {
        const currency: PriceCurrency = all.some((p) => p.currency === "NON_USD") ? "NON_USD" : "USD";
        const sorted = all.filter((p) => p.currency === currency).sort((a, b) => a.amount - b.amount);
        const pick = sorted[Math.floor(sorted.length / 2)];
        console.error(`[PRICE] ⚠️ Strategy 3 (median of visible prices): ${pick.currency} ${pick.amount}. Low confidence.`);
        return pick;
    }

    console.error('[PRICE] ❌ Could not detect total price on this page.');
    return null;
}

/**
 * A total row often carries a second line under its label: "Including $0.35 in taxes",
 * "(incl. $1.20 VAT)". That figure is not a total. It is taken out before the prices of a
 * row are counted — otherwise the row reads as two prices (so it is thrown away as unclear),
 * and its label cell, which holds only the tax figure, reads as a "total" of $0.35.
 * Only a note of that exact shape goes: "including shipping $7.00" is left alone.
 */
export function dropTaxNote(text: string): string {
    return text.replace(/\(?\b(?:including|includes|incl\.?|inc\.?)\s+(?:[A-Z]{3}\s*)?[$€£¥]?\s?\d[\d.,]*\s*(?:[A-Z]{3}\s+)?(?:(?:in|of)\s+)?(?:taxes|tax|vat|gst|hst|duties)\b\)?/gi, " ")
        .replace(/\s+/g, " ").trim();
}

/** Every price in a string, in order (same rules as parsePriceText, which returns only the first). */
export function parsePricesText(text: string): DetectedPrice[] {
    const out: DetectedPrice[] = [];
    let rest = text.normalize("NFKC");
    for (let guard = 0; guard < 20; guard++) {
        const p = parsePriceText(rest);
        if (!p) break;
        out.push(p);
        const at = rest.indexOf(p.source);
        if (at < 0) break;
        rest = rest.slice(at + p.source.length);
    }
    return out;
}

/**
 * The checkout TOTAL, read strictly — for deal orders, where the number decides whether the
 * card is typed (extractTotalPrice above is a cross-check for auto_pay_checkout and is left
 * as it is). Returns null whenever the total is not unmistakable; the caller then stops.
 *
 * What "unmistakable" means here (review of package 3 — the loose reader took "Subtotal" for
 * "Total", and the struck-through old price for the new one):
 *   - a row counts only if its own visible text STARTS with the word total ("Total", "Order
 *     total", "Total due" …). "Subtotal", "Total savings", "Total tax", "Total items" do not;
 *   - struck-through text (<del>, <s>, line-through) is not read: "$7.00 $6.40" with the
 *     first crossed out is 6.40;
 *   - the row must hold exactly ONE price, and all such rows must agree on the amount;
 *   - no guessing from the other prices on the page (no "median of visible prices").
 * `selector` (hint total_selector, plain CSS) names the element that holds the total and wins
 * over the search when given — for a checkout whose total row cannot be found by its words.
 */
export async function extractCheckoutTotalStrict(page: Page, selector?: string): Promise<DetectedPrice | null> {
    const found: { kind: "hint" | "known" | "row"; text: string }[] = await page.evaluate((sel: string | null) => {
        const docW = Math.max(document.documentElement.scrollWidth, window.innerWidth);
        const docH = Math.max(document.documentElement.scrollHeight, window.innerHeight);
        const visible = (el: Element): boolean => {
            const r = el.getBoundingClientRect();
            if (r.width < 1 || r.height < 1) return false;
            // Parked off-screen (a screen-reader-only copy at left:-9999px) is not on the page
            // a person sees — the same rule extractTotalPrice applies (review, 27/11/2026).
            const left = r.left + window.scrollX, top = r.top + window.scrollY;
            if (left + r.width <= 0 || top + r.height <= 0 || left >= docW || top >= docH) return false;
            let opacity = 1;
            for (let n: Element | null = el; n; n = n.parentElement) {
                const s = getComputedStyle(n);
                if (s.display === "none" || s.visibility === "hidden") return false;
                opacity *= parseFloat(s.opacity || "1");
            }
            if (opacity < 0.1) return false;
            return parseFloat(getComputedStyle(el).fontSize || "16") >= 6;
        };
        const struck = (el: Element, root: Element): boolean => {
            for (let n: Element | null = el; n; n = n.parentElement) {
                const tag = n.tagName;
                if (tag === "DEL" || tag === "S" || tag === "STRIKE") return true;
                if ((getComputedStyle(n).textDecorationLine || "").includes("line-through")) return true;
                if (n === root) break;
            }
            return false;
        };
        /** Visible, not struck-through text of an element, in document order. */
        const liveText = (root: Element): string => {
            const parts: string[] = [];
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                const parent = node.parentElement;
                const value = (node.nodeValue || "").trim();
                if (!parent || !value) continue;
                if (!visible(parent) || struck(parent, root)) continue;
                parts.push(value);
            }
            return parts.join(" ").replace(/\s+/g, " ").trim();
        };
        const out: { kind: "hint" | "known" | "row"; text: string }[] = [];
        if (sel) {
            let els: Element[] = [];
            try { els = Array.from(document.querySelectorAll(sel)); } catch { /* not a selector this page can run */ }
            for (const el of els) if (visible(el)) out.push({ kind: "hint", text: liveText(el) });
        }
        // Selectors that name the TOTAL and nothing else. (The fuzzy "*total*" ones are not here:
        // they also match subtotal classes.)
        const known = [
            "[data-checkout-payment-amount]", ".payment-due__price", '[data-testid="total-amount"]',
            ".OrderAmountRow--total .OrderAmountRow-amount", ".order-total .amount",
            '[class*="grand-total" i]', '[id*="grand-total" i]',
        ];
        for (const k of known) for (const el of Array.from(document.querySelectorAll(k))) if (visible(el)) out.push({ kind: "known", text: liveText(el) });
        // Rows whose own text starts with "total": the row, not a box that also holds other rows.
        const START = /^(?:(?:order|grand|estimated|payment|final)\s+)?total\b(?!\s*(?:before\b|excl|savings?|saved|discounts?|tax(?:es)?|items?|quantity|qty|weight|shipping|points|refund))|^(?:amount due|total due|you pay|to pay)\b/i;
        for (const el of Array.from(document.querySelectorAll("body *"))) {
            if (el.children.length > 6 || !visible(el)) continue;
            const t = liveText(el);
            if (t.length > 0 && t.length < 120 && START.test(t)) out.push({ kind: "row", text: t });
        }
        return out.slice(0, 400);
    }, selector ?? null).catch(() => []);

    for (const kind of ["hint", "known", "row"] as const) {
        const prices = found.filter((f) => f.kind === kind).map((f) => parsePricesText(dropTaxNote(f.text)));
        // Only texts that hold exactly one price say something unmistakable.
        const single = prices.filter((p) => p.length === 1).map((p) => p[0]);
        if (single.length === 0) continue;
        if (single.some((p) => p.currency === "NON_USD")) return single.find((p) => p.currency === "NON_USD") as DetectedPrice;
        const amounts = new Set(single.map((p) => p.amount));
        if (amounts.size !== 1) {
            console.error(`[PRICE] strict: ${amounts.size} different totals on the page (${kind}); refusing to pick one.`);
            return null;
        }
        return single[0];
    }
    console.error("[PRICE] strict: no unmistakable total on this page.");
    return null;
}

/**
 * Does the page as a whole show a currency other than US dollars? A "$" alone
 * is also how CAD/AUD/… stores print prices, so a "$" total on a page that
 * mentions another currency is not taken as USD. Visible text only.
 */
export async function pageMentionsOtherCurrency(page: Page): Promise<boolean> {
    try {
        const body = await page.evaluate(() => (document.body as HTMLElement).innerText || "");
        return NON_USD_SYMBOL.test(body) || NON_USD_CODE.test(body);
    } catch {
        return false;
    }
}
