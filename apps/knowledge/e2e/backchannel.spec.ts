/**
 * P2b (AUTH-P2-R04 F1): the back-channel logout route through Next's own method dispatch, on the production build
 * served by `next start`. A method the route does not export is answered by Next itself (OPTIONS: 204 with every method
 * in `Allow` and no `no-store`), so only a real HTTP request against the built server catches a missing export.
 * Token validation against the real provider is core/identity's test 4d; this checks the HTTP contract of the route.
 */
import { expect, test } from "@playwright/test";

const PATH = "/api/auth/backchannel-logout";
const FORM = { "content-type": "application/x-www-form-urlencoded" };

test.describe("back-channel logout route (next start)", () => {
  for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    test(`${method} is 405 with Allow: POST and no-store`, async ({ request }) => {
      const res = await request.fetch(PATH, { method, maxRedirects: 0 });
      expect(res.status()).toBe(405);
      expect(res.headers()["allow"]).toBe("POST");
      expect(res.headers()["cache-control"]).toBe("no-store");
    });
  }

  test("POST: 400 without exactly one token, 413 over 16 KiB, 400 for a token that is not a JWT; no-store, no body", async ({
    request,
  }) => {
    const cases: [string, number][] = [
      ["", 400],
      ["logout_token=a&logout_token=b", 400],
      [`logout_token=${"a".repeat(17 * 1024)}`, 413],
      ["logout_token=not-a-jwt", 400],
    ];
    for (const [data, status] of cases) {
      const res = await request.post(PATH, { headers: FORM, data, maxRedirects: 0 });
      expect(res.status(), data.slice(0, 40)).toBe(status);
      expect(res.headers()["cache-control"]).toBe("no-store");
      expect(await res.text()).toBe("");
    }
  });
});
