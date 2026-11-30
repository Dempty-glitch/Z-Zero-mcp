// Web Bot Auth in the MCP: which hosts and request types get signed, one nonce per request,
// and that any failure leaves the request unsigned. Offline: fetch is stubbed; the browser
// test serves its pages from a route, so nothing leaves this machine.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { scopeOf, inScope, nextSignature, attachWebBotAuth, _resetWebBotAuth } from "../dist/lib/web-bot-auth.js";
import { setPassportKey } from "../dist/lib/key-store.js";

setPassportKey("zk_test_" + "a".repeat(40));

const EXPIRES = 4_000_000_000;
let serial = 0;
function batch(n: number) {
    return {
        signature_agent: '"https://z-zero.xyz"',
        expires: EXPIRES,
        signatures: Array.from({ length: n }, () => {
            const id = ++serial;
            return { signature_input: `sig1=("@authority" "signature-agent");nonce="n${id}";tag="web-bot-auth"`, signature: `sig1=:S${id}:` };
        }),
    };
}
const serve = (n: number, counter = { calls: 0 }) =>
    (async () => { counter.calls++; return new Response(JSON.stringify(batch(n)), { status: 200 }); }) as unknown as typeof fetch;

test("scope: the checkout's own store, never the shared platform", () => {
    assert.equal(scopeOf("www.fenleyco.com"), "fenleyco.com");
    assert.ok(inScope("checkout.fenleyco.com", "fenleyco.com"));
    assert.ok(!inScope("notfenleyco.com", "fenleyco.com"));
    // Audit T11 F1: every Shopify store lives under myshopify.com.
    const shop = scopeOf("9f1nt8-4y.myshopify.com");
    assert.equal(shop, "9f1nt8-4y.myshopify.com");
    assert.ok(!inScope("evil.myshopify.com", shop));
    assert.ok(!inScope("myshopify.com", shop));
    assert.ok(!inScope("other.vercel.app", scopeOf("mine.vercel.app")));
});

test("nextSignature: one nonce per request, refetch when the batch runs out", async () => {
    _resetWebBotAuth();
    const c = { calls: 0 };
    const f = serve(3, c);
    const got = await Promise.all(Array.from({ length: 5 }, () => nextSignature("shop.example", f)));
    const inputs = got.map((s) => s?.signature_input);
    assert.equal(new Set(inputs).size, 5, "no signature handed out twice");
    assert.ok(got.every((s) => s?.signature_agent === '"https://z-zero.xyz"'));
    assert.equal(c.calls, 2, "3 + 3 for 5 requests");
});

test("nextSignature: refetch near expiry", async () => {
    _resetWebBotAuth();
    let calls = 0;
    // Like the server: each batch expires 5 minutes after it is made.
    const f = (async () => { calls++; return new Response(JSON.stringify({ ...batch(10), expires: EXPIRES + calls * 1000 }), { status: 200 }); }) as typeof fetch;
    await nextSignature("shop.example", f);
    assert.ok(await nextSignature("shop.example", f, () => EXPIRES + 1000 - 10));
    assert.equal(calls, 2);
});

test("nextSignature: failures give null; a 404 pauses asking for 5 minutes only", async () => {
    _resetWebBotAuth();
    assert.equal(await nextSignature("a.example", (async () => { throw new Error("net"); }) as typeof fetch), null);
    assert.equal(await nextSignature("b.example", (async () => new Response("x", { status: 500 })) as typeof fetch), null);
    assert.equal(await nextSignature("c.example", (async () => new Response('{"nope":1}', { status: 200 })) as typeof fetch), null);
    let t = 1_000;
    const clock = () => t;
    let calls = 0;
    const off = (async () => { calls++; return new Response("{}", { status: 404 }); }) as typeof fetch;
    assert.equal(await nextSignature("d.example", off, clock), null);
    t += 60;
    assert.equal(await nextSignature("e.example", off, clock), null);
    assert.equal(calls, 1, "not asked again within 5 minutes");
    t += 300;
    assert.ok(await nextSignature("e.example", serve(2), clock), "asked again after 5 minutes, and signing is back");
});

test("browser: page and XHR to the store are signed; images and third parties are not", async (t) => {
    _resetWebBotAuth();
    // Prime one batch per host so the browser test needs no network.
    for (const h of ["shop.example", "checkout.shop.example"]) {
        const s = await nextSignature(h, serve(10));
        assert.ok(s);
    }
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const seen: { host: string; type: string; h: Record<string, string> }[] = [];
    await context.route("**/*", async (route) => {
        const u = new URL(route.request().url());
        seen.push({ host: u.host, type: route.request().resourceType(), h: route.request().headers() });
        if (u.host === "shop.example") {
            return route.fulfill({ status: 200, contentType: "text/html", body:
                '<img src="https://checkout.shop.example/a.png"><img src="https://other.example/b.png">'
                + '<script>fetch("https://checkout.shop.example/api/x").catch(()=>{})</script>' });
        }
        return route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, contentType: "text/plain", body: "" });
    });
    await attachWebBotAuth(context, "https://shop.example/checkout");
    const page = await context.newPage();
    await page.goto("https://shop.example/checkout");
    await page.waitForTimeout(400);
    const doc = seen.find((r) => r.host === "shop.example" && r.type === "document");
    const xhr = seen.find((r) => r.host === "checkout.shop.example" && r.type === "fetch");
    const img = seen.find((r) => r.host === "checkout.shop.example" && r.type === "image");
    const third = seen.find((r) => r.host === "other.example");
    assert.ok(doc?.h["signature"], "page load signed");
    assert.ok(xhr?.h["signature"], "store fetch signed");
    assert.notEqual(doc?.h["signature"], xhr?.h["signature"], "different signatures");
    assert.equal(img?.h["signature"], undefined, "image not signed");
    assert.equal(third?.h["signature"], undefined, "third party not signed");
});

import { scopesFor } from "../dist/lib/web-bot-auth.js";

test("scope: the card's store is signed even when the opened link is on the platform host", () => {
    assert.deepEqual(scopesFor("https://9f1nt8-4y.myshopify.com/cart/c/x?key=y", "fenleyco.com").sort(), ["9f1nt8-4y.myshopify.com", "fenleyco.com"]);
    assert.deepEqual(scopesFor("https://checkout.fenleyco.com/c", "https://fenleyco.com/products/a"), ["checkout.fenleyco.com", "fenleyco.com"]);
    assert.deepEqual(scopesFor("https://shop.example/c", null), ["shop.example"]);
    assert.deepEqual(scopesFor("https://shop.example/c", "not a domain"), ["shop.example"]);
    assert.deepEqual(scopesFor("http://shop.example/c", undefined), []);
});

test("browser: UCP link on myshopify + the store's checkout are signed, another store is not", async (t) => {
    _resetWebBotAuth();
    for (const h of ["abc.myshopify.com", "checkout.shop.example"]) assert.ok(await nextSignature(h, serve(10)));
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const seen: Record<string, string | undefined> = {};
    await context.route("**/*", async (route) => {
        const u = new URL(route.request().url());
        seen[u.host] = route.request().headers()["signature"];
        if (u.host === "abc.myshopify.com") return route.fulfill({ status: 200, contentType: "text/html", body:
            '<script>fetch("https://checkout.shop.example/checkouts/1").catch(()=>{});fetch("https://evil.myshopify.com/x").catch(()=>{})</script>' });
        return route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, body: "" });
    });
    await attachWebBotAuth(context, "https://abc.myshopify.com/cart/c/1?key=k", "shop.example");
    const page = await context.newPage();
    await page.goto("https://abc.myshopify.com/cart/c/1?key=k");
    await page.waitForTimeout(400);
    assert.ok(seen["abc.myshopify.com"], "opened link signed");
    assert.ok(seen["checkout.shop.example"], "the card's store (checkout subdomain) signed");
    assert.ok("evil.myshopify.com" in seen, "other store was requested");
    assert.equal(seen["evil.myshopify.com"], undefined, "another store on the platform is not signed");
});
