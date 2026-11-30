// Web Bot Auth in the MCP: which hosts get signed, the signature cache, and that any
// failure leaves the request unsigned. Offline: fetch is stubbed; the browser test serves
// the page from a route, so nothing leaves this machine.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { siteOf, inScope, signatureFor, attachWebBotAuth, _resetWebBotAuth } from "../dist/lib/web-bot-auth.js";
import { setPassportKey } from "../dist/lib/key-store.js";

setPassportKey("zk_test_" + "a".repeat(40));

const SIG = { signature_agent: '"https://z-zero.xyz"', signature_input: 'sig1=("@authority" "signature-agent");created=1;expires=2;keyid="k";alg="ed25519";nonce="n";tag="web-bot-auth"', signature: "sig1=:AAAA:", expires: 4_000_000_000 };
const ok = (body: unknown) => async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

test("scope: the checkout's own site only", () => {
    assert.equal(siteOf("checkout.fenleyco.com"), "fenleyco.com");
    assert.equal(siteOf("www.shop.co.uk"), "shop.co.uk");
    assert.ok(inScope("fenleyco.com", "fenleyco.com"));
    assert.ok(inScope("checkout.fenleyco.com", "fenleyco.com"));
    assert.ok(!inScope("notfenleyco.com", "fenleyco.com"));
    assert.ok(!inScope("cdn.shopify.com", "fenleyco.com"));
});

test("signatureFor: asks once per host, reuses until near expiry", async () => {
    _resetWebBotAuth();
    let calls = 0; let sentBody = "";
    const f = (async (_u: string, init: RequestInit) => { calls++; sentBody = String(init.body); return ok(SIG)(); }) as typeof fetch;
    const [a, b] = await Promise.all([signatureFor("shop.example", f), signatureFor("shop.example", f)]);
    assert.deepEqual(a, SIG); assert.deepEqual(b, SIG);
    assert.equal(calls, 1, "concurrent asks share one request");
    assert.equal(JSON.parse(sentBody).authority, "shop.example");
    await signatureFor("shop.example", f);
    assert.equal(calls, 1, "cached");
    await signatureFor("shop.example", f, () => SIG.expires - 10);
    assert.equal(calls, 2, "refreshed when about to expire");
});

test("signatureFor: failures give null, 404 turns it off for the session", async () => {
    _resetWebBotAuth();
    assert.equal(await signatureFor("a.example", (async () => { throw new Error("net"); }) as typeof fetch), null);
    assert.equal(await signatureFor("b.example", (async () => new Response("x", { status: 500 })) as typeof fetch), null);
    assert.equal(await signatureFor("c.example", ok({ nope: 1 }) as typeof fetch), null);
    let calls = 0;
    const off = (async () => { calls++; return new Response("{}", { status: 404 }); }) as typeof fetch;
    assert.equal(await signatureFor("d.example", off), null);
    assert.equal(await signatureFor("e.example", off), null);
    assert.equal(calls, 1, "after a 404 the server is not asked again");
});

test("browser: requests to the shop carry the headers; other hosts do not", async (t) => {
    _resetWebBotAuth();
    // Prime the cache so attachWebBotAuth needs no network.
    await signatureFor("shop.example", ok(SIG) as typeof fetch);
    await signatureFor("checkout.shop.example", ok(SIG) as typeof fetch);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const seen: Record<string, Record<string, string>> = {};
    await context.route("**/*", async (route) => {
        const u = new URL(route.request().url());
        seen[u.host] = route.request().headers();
        const html = u.host === "shop.example"
            ? '<img src="https://checkout.shop.example/a.png"><img src="https://other.example/b.png">'
            : "";
        await route.fulfill({ status: 200, contentType: u.host === "shop.example" ? "text/html" : "image/png", body: html });
    });
    await attachWebBotAuth(context, "https://shop.example/checkout");
    const page = await context.newPage();
    await page.goto("https://shop.example/checkout");
    await page.waitForTimeout(300);
    for (const h of ["shop.example", "checkout.shop.example"]) {
        assert.equal(seen[h]?.["signature-agent"], SIG.signature_agent, h);
        assert.equal(seen[h]?.["signature"], SIG.signature, h);
    }
    assert.ok(seen["other.example"], "third-party image was requested");
    assert.equal(seen["other.example"]["signature"], undefined, "third party is not signed");
});
