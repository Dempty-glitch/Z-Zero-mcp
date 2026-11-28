/**
 * lib/issuer-check.ts — what the CARD ISSUER says happened, asked through Z-ZERO's server.
 *
 * A shop tells the buyer "payment failed" and nothing more, and the browser cannot always
 * read even that (three real refusals on 28/11/2026 came back 'unconfirmed' with no page
 * text). The issuer knows within seconds whether it refused the charge and why, and whether
 * it is holding money. So after an attempt that the page did not confirm, the tool asks.
 *
 * What the answer may change, and nothing else:
 *   page 'unconfirmed' + issuer refused, nothing held   → 'declined' (the reason is the issuer's)
 *   page 'declined'    + issuer holds or took money     → 'unconfirmed' (an order may exist:
 *                                                         never tell the agent "nothing was charged")
 *   page 'declined'    + issuer refused                 → 'declined', with the issuer's reason
 *   anything else                                       → the page's reading stands; what the
 *                                                         issuer said is reported beside it
 * It never turns anything into 'confirmed': a hold at the issuer is not an order number.
 *
 * A refusal only counts for THIS attempt when the issuer dates it at or after the moment the
 * attempt began (less a small allowance for clocks). A card refused once can be tried again;
 * on the second try the issuer's list still shows the first refusal, and for a second or two
 * nothing else. Without the date check that old refusal would be read as the fate of the new
 * attempt — and the agent would be told "declined" about a payment that may be going through.
 *
 * Pure apart from the `ask` function it is handed, so it is tested without a server.
 */

export type IssuerVerdict = 'declined' | 'charged' | 'nothing_seen' | 'unclear' | 'unknown';

export interface IssuerSaid {
    verdict: IssuerVerdict;
    held: number;
    captured: number;
    decline: { asked_amount: number | null; reason_code: string | null; reason: string; reason_known: boolean; at: number | null } | null;
}

/** Shown when a refusal is known and its reason is not (yet). */
export const REASON_PENDING = 'Being updated — the card issuer has not reported a reason yet.';

const VERDICTS = new Set<IssuerVerdict>(['declined', 'charged', 'nothing_seen', 'unclear', 'unknown']);
const amount = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : 0);

/** The server's answer → IssuerSaid, or null when it is not an answer (old server, error, wrong shape). */
export function parseIssuerAnswer(data: any): IssuerSaid | null {
    const i = data?.issuer;
    if (!i || typeof i !== 'object' || !VERDICTS.has(i.verdict)) return null;
    const d = i.decline && typeof i.decline === 'object' ? i.decline : null;
    const code = typeof d?.reason_code === 'string' && /^[A-Z0-9_]{2,60}$/.test(d.reason_code) ? d.reason_code : null;
    const reason = typeof d?.reason === 'string' && d.reason.trim() ? d.reason.trim().slice(0, 300) : null;
    return {
        verdict: i.verdict,
        held: amount(i.held),
        captured: amount(i.captured),
        decline: d ? {
            asked_amount: typeof d.asked_amount === 'number' && Number.isFinite(d.asked_amount) && d.asked_amount > 0 ? amount(d.asked_amount) : null,
            reason_code: code,
            reason: reason ?? REASON_PENDING,
            reason_known: d.reason_known === true && reason !== null,
            at: typeof d.at === 'string' && Number.isFinite(Date.parse(d.at)) ? Date.parse(d.at) : null,
        } : null,
    };
}

export interface AskOptions {
    /** When this attempt began (ms): a refusal dated before it is asked about again, not accepted. */
    attemptStartedAt: number;
    /** How many times to ask at most. */
    tries: number;
    /** Pause between asks, in ms. */
    pauseMs: number;
    sleep?: (ms: number) => Promise<void>;
}

/**
 * Ask until the issuer has something definite to say, or the tries run out.
 * 'nothing_seen' and 'unknown' are worth another ask (the issuer can lag a few seconds);
 * an answer that is not an answer (old server, network) is not — it returns null at once.
 */
export async function askIssuer(ask: () => Promise<any>, opts: AskOptions): Promise<IssuerSaid | null> {
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let last: IssuerSaid | null = null;
    for (let i = 0; i < Math.max(1, opts.tries); i++) {
        if (i > 0) await sleep(opts.pauseMs);
        let data: any = null;
        try { data = await ask(); } catch { data = null; }
        const said = parseIssuerAnswer(data);
        if (!said) return last;
        last = said;
        const earlier = said.verdict === 'declined' && !refusalIsThisAttempt(said, opts.attemptStartedAt);
        if (said.verdict !== 'nothing_seen' && said.verdict !== 'unknown' && !earlier) return said;
    }
    return last;
}

export type AttemptStatus = 'declined' | 'unconfirmed';

export interface Settled {
    status: AttemptStatus;
    /** True when the issuer's answer changed the page's reading. */
    changed: boolean;
    /** Replaces the bridge's message when the reading changed. */
    message?: string;
    /** Present on every 'declined': who saw the refusal and why. */
    decline?: { seen_by: 'card_issuer' | 'shop_page'; reason: string; reason_code: string | null; reason_known: boolean; shop_asked_for: number | null };
    /** What the issuer said, when it said anything, for the agent to read beside the status. */
    card_issuer?: { verdict: IssuerVerdict; held: number; captured: number; meaning: string };
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/** How far the issuer's clock and this machine's may disagree before a refusal is called "earlier". */
export const CLOCK_ALLOWANCE_MS = 15_000;

/** Is the issuer's latest refusal about the attempt that began at `attemptStartedAt`? */
export function refusalIsThisAttempt(said: IssuerSaid | null, attemptStartedAt: number): boolean {
    const at = said?.decline?.at;
    return said?.verdict === 'declined' && typeof at === 'number' && at >= attemptStartedAt - CLOCK_ALLOWANCE_MS;
}

/**
 * Combine the page's reading with the issuer's. See the table at the top of this file.
 * `attemptStartedAt` (ms) is when this attempt began; a refusal dated before it is an
 * earlier attempt's and is reported as "nothing new", never as this attempt's outcome.
 */
export function settleWithIssuer(pageStatus: AttemptStatus, said: IssuerSaid | null, attemptStartedAt: number): Settled {
    const onCard = said ? Math.round((said.held + said.captured) * 100) / 100 : 0;
    const earlierRefusal = said?.verdict === 'declined' && !refusalIsThisAttempt(said, attemptStartedAt);

    if (said?.verdict === 'charged') {
        return {
            status: 'unconfirmed',
            changed: pageStatus !== 'unconfirmed',
            ...(pageStatus !== 'unconfirmed' ? { message: `The page read as a refusal, but the card issuer shows ${usd(onCard)} on this card for the shop — an order may exist.` } : {}),
            card_issuer: {
                verdict: 'charged', held: said.held, captured: said.captured,
                meaning: `The card issuer shows ${usd(onCard)} held or taken on this card: the payment reached the card. Do NOT cancel the card and do NOT pay again — check the order at the shop.`,
            },
        };
    }

    if (said?.verdict === 'declined' && !earlierRefusal) {
        const d = said.decline;
        const reason = d?.reason ?? REASON_PENDING;
        return {
            status: 'declined',
            changed: pageStatus !== 'declined',
            ...(pageStatus !== 'declined' ? { message: `The card issuer refused the charge and holds nothing on the card. ${d?.reason_known ? reason : 'Reason: being updated.'}` } : {}),
            decline: { seen_by: 'card_issuer', reason, reason_code: d?.reason_code ?? null, reason_known: !!d?.reason_known, shop_asked_for: d?.asked_amount ?? null },
            card_issuer: { verdict: 'declined', held: 0, captured: 0, meaning: 'The card issuer refused the charge. Nothing is held on the card.' },
        };
    }

    // The issuer has nothing definite: the page's reading stands.
    const meaning = !said ? null
        : earlierRefusal ? 'The card issuer lists a refusal from an EARLIER attempt on this card and nothing yet for this one.'
        : said.verdict === 'nothing_seen' ? 'The card issuer lists no charge attempt on this card so far. It can lag, or the shop may have stopped the payment before asking the card.'
            : said.verdict === 'unclear' ? 'The card issuer lists activity on this card that is neither a hold nor a refusal.'
                : 'The card issuer could not be read just now.';
    return {
        status: pageStatus,
        changed: false,
        ...(pageStatus === 'declined' ? { decline: { seen_by: 'shop_page' as const, reason: REASON_PENDING, reason_code: null, reason_known: false, shop_asked_for: null } } : {}),
        ...(said && meaning ? { card_issuer: { verdict: earlierRefusal ? 'nothing_seen' as const : said.verdict, held: said.held, captured: said.captured, meaning } } : {}),
    };
}
