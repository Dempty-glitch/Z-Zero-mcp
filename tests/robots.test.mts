// robots.txt rules addressed to this agent (src/lib/robots.ts). Offline: the fetcher is injected.
//   named     only a group naming Z-ZERO-Agent / Z-ZERO counts; "User-agent: *" never does
//   decide    longest match wins, Allow wins a tie, wildcards and "$"
//   fail-open network error, 403/5xx, a CDN's HTML page, a slow server → allowed
//   store     the shop's main domain counts when the checkout sits on another host
import test from "node:test";
import assert from "node:assert/strict";
import { namedRules, decide, robotsVerdict, _resetRobots, ROBOTS_TOKEN } from "../dist/lib/robots.js";

const txt = (body: string) => async () => ({ status: 200, contentType: "text/plain; charset=utf-8", body });
const SHOPIFY = `# comment\nUser-agent: *\nAllow: /\nDisallow: /cart/\nDisallow: /checkout\nDisallow: /checkouts/\nSitemap: https://shop.example/sitemap.xml\n`;

test("named: the generic crawler group is not about this agent", () => {
    assert.equal(ROBOTS_TOKEN, "Z-ZERO-Agent");
    assert.equal(namedRules(SHOPIFY), null);
    assert.equal(namedRules("User-agent: GPTBot\nDisallow: /\n"), null);
    assert.equal(namedRules("User-agent: Z-ZERO-Agentic\nDisallow: /\n"), null, "a different name");
});

test("named: a group that names the agent, alone or shared, in any case", () => {
    assert.deepEqual(namedRules("User-agent: z-zero-agent\nDisallow: /\n"), [{ allow: false, pattern: "/" }]);
    assert.deepEqual(namedRules("User-agent: GPTBot\nUser-agent: Z-ZERO\nDisallow: /checkout # no agents\n\nUser-agent: *\nDisallow: /x\n"),
        [{ allow: false, pattern: "/checkout" }]);
    assert.deepEqual(namedRules("User-agent: Z-ZERO-Agent\nDisallow:\n"), [], "an empty Disallow allows everything");
    // Two groups naming us are combined; the "*" group between them is not.
    assert.deepEqual(namedRules("User-agent: Z-ZERO\nDisallow: /a\nUser-agent: *\nDisallow: /b\nUser-agent: Z-ZERO-Agent\nAllow: /a/ok\n"),
        [{ allow: false, pattern: "/a" }, { allow: true, pattern: "/a/ok" }]);
});

test("decide: longest match, Allow on a tie, wildcard and end anchor", () => {
    const rules = [{ allow: false, pattern: "/" }, { allow: true, pattern: "/products" }, { allow: false, pattern: "/*/checkouts/" }, { allow: false, pattern: "/pay$" }];
    assert.equal(decide(rules, "/products/a").allowed, true);
    assert.deepEqual(decide(rules, "/cart/c/1?key=k"), { allowed: false, matched: "Disallow: /" });
    assert.equal(decide(rules, "/en/checkouts/cn/1").matched, "Disallow: /*/checkouts/");
    assert.equal(decide([{ allow: false, pattern: "/pay$" }], "/pay").allowed, false);
    assert.equal(decide([{ allow: false, pattern: "/pay$" }], "/payments").allowed, true);
    assert.equal(decide([{ allow: false, pattern: "/a" }, { allow: true, pattern: "/a" }], "/a").allowed, true);
    assert.equal(decide([], "/anything").allowed, true);
});

test("verdict: Shopify's default file does not stop a purchase; a named block does", async () => {
    _resetRobots();
    assert.deepEqual(await robotsVerdict("https://checkout.shop.example/checkouts/cn/1", null, txt(SHOPIFY)), { allowed: true });
    _resetRobots();
    const v = await robotsVerdict("https://shop.example/checkout/?add-to-cart=5", null, txt(SHOPIFY + "\nUser-agent: Z-ZERO-Agent\nDisallow: /checkout\n"));
    assert.deepEqual(v, { allowed: false, robots_url: "https://shop.example/robots.txt", matched: "Disallow: /checkout" });
});

test("verdict: the store's main domain counts when the checkout is on another host", async () => {
    _resetRobots();
    const asked: string[] = [];
    const f = async (u: string) => { asked.push(u); return { status: 200, contentType: "text/plain", body: u.startsWith("https://fenley.example/") ? "User-agent: Z-ZERO\nDisallow: /\n" : SHOPIFY }; };
    const v = await robotsVerdict("https://checkout.fenley.example/cart/c/1?key=k", "fenley.example", f);
    assert.equal(v.allowed, false);
    assert.equal(v.robots_url, "https://fenley.example/robots.txt");
    assert.deepEqual(asked, ["https://checkout.fenley.example/robots.txt", "https://fenley.example/robots.txt"]);
    // A merchant given as a URL works too; unusable ones are ignored.
    assert.equal((await robotsVerdict("https://checkout.fenley.example/x", "https://fenley.example/products/a", f)).allowed, false);
    assert.equal((await robotsVerdict("https://checkout.fenley.example/x", "not a domain !", f)).allowed, true);
});

test("fail-open: anything that is not a readable robots.txt allows the purchase", async () => {
    const cases: Record<string, () => Promise<{ status: number; contentType: string | null; body: string }>> = {
        network: async () => { throw new Error("ECONNRESET"); },
        forbidden: async () => ({ status: 403, contentType: "text/plain", body: "" }),
        server: async () => ({ status: 503, contentType: "text/plain", body: "" }),
        missing: async () => ({ status: 404, contentType: "text/html", body: "<html>404</html>" }),
        "cdn check page": async () => ({ status: 200, contentType: "text/html", body: "<!DOCTYPE html><title>Verifying your connection...</title>User-agent: Z-ZERO\nDisallow: /" }),
        "html without the header": async () => ({ status: 200, contentType: null, body: "  <html>User-agent: Z-ZERO\nDisallow: /</html>" }),
        oversized: async () => ({ status: 200, contentType: "text/plain", body: "User-agent: Z-ZERO\nDisallow: /\n" + "#".repeat(600 * 1024) }),
        slow: () => new Promise((r) => setTimeout(() => r({ status: 200, contentType: "text/plain", body: "User-agent: Z-ZERO\nDisallow: /\n" }), 4000)),
    };
    for (const [name, f] of Object.entries(cases)) {
        _resetRobots();
        const t0 = Date.now();
        assert.deepEqual(await robotsVerdict("https://shop.example/checkout", null, f), { allowed: true }, name);
        assert.ok(Date.now() - t0 < 3000, `${name}: answered within the budget`);
    }
    assert.deepEqual(await robotsVerdict("not a url", null, txt("User-agent: Z-ZERO\nDisallow: /\n")), { allowed: true });
});

test("cache: one fetch per origin; a readable file for an hour, an unreadable one for five minutes", async () => {
    _resetRobots();
    let calls = 0; let body = "User-agent: Z-ZERO\nDisallow: /\n"; let status = 200;
    const f = async () => { calls++; return { status, contentType: "text/plain", body }; };
    const t0 = 1_000_000;
    assert.equal((await robotsVerdict("https://shop.example/a", null, f, t0)).allowed, false);
    body = "";
    assert.equal((await robotsVerdict("https://shop.example/b", null, f, t0 + 59 * 60_000)).allowed, false, "still cached");
    assert.equal(calls, 1);
    assert.equal((await robotsVerdict("https://shop.example/b", null, f, t0 + 61 * 60_000)).allowed, true, "refetched after an hour");
    assert.equal(calls, 2);
    _resetRobots(); calls = 0; status = 503;
    await robotsVerdict("https://shop.example/a", null, f, t0);
    await robotsVerdict("https://shop.example/a", null, f, t0 + 4 * 60_000);
    assert.equal(calls, 1, "an unreadable answer is not refetched on every call");
    status = 200; body = "User-agent: Z-ZERO\nDisallow: /\n";
    assert.equal((await robotsVerdict("https://shop.example/a", null, f, t0 + 6 * 60_000)).allowed, false, "but soon");
});
