/** Real Identity + Auth.js sessions on two apps, in one browser jar. No forged login cookies. */
import { expect, test } from "@playwright/test";

const docsUrl = process.env.E2E_DOCS_URL ?? "http://localhost:4110";
const flowUrl = process.env.E2E_FLOW_URL ?? "http://localhost:4130";
const issuer = process.env.E2E_ISSUER ?? "http://localhost:4010";
const core = process.env.E2E_CORE_API_URL ?? "http://localhost:4020";
const adminToken = process.env.E2E_ADMIN_TOKEN ?? "";

async function admin(method: string, path: string) {
  return fetch(`${core}${path}`, { method, headers: { authorization: `Bearer ${adminToken}` } });
}

test("one central login opens Docs and Flow; logout in Flow revokes Docs and requires a fresh login", async ({
  context,
}) => {
  for (const app of ["docs", "flow"]) {
    expect([200, 409]).toContain((await admin("POST", `/admin/v1/apps/${app}/activate`)).status);
    await expect
      .poll(async () => (await admin("PUT", `/admin/v1/roles/${app}.owner/grants/dev-member`)).status)
      .toBeLessThan(300);
  }
  try {
    const docs = await context.newPage();
    await docs.goto(docsUrl);
    await docs.getByRole("button", { name: "Sign in", exact: true }).click();
    await docs.getByRole("button", { name: /Dev Member/ }).click();
    await expect(docs.getByTestId("who")).toBeVisible();
    const flow = await context.newPage();
    await flow.goto(flowUrl);
    // No click on Flow's Sign in button, and no second identity selection.
    await expect(flow.getByRole("heading", { name: "Overview", exact: true })).toBeVisible();
    const docsSession = await (await docs.request.get(`${docsUrl}/api/auth/session`)).json();
    const flowSession = await (await flow.request.get(`${flowUrl}/api/auth/session`)).json();
    expect(docsSession.user.id).toBe(flowSession.user.id);
    await flow.getByTestId("user-menu").getByRole("button").first().click();
    await flow.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(flow).toHaveURL(new RegExp(`${issuer}/session/end`));
    await flow.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect(flow.getByRole("button", { name: "Sign in", exact: true }).first()).toBeVisible();
    const ended = await (await docs.request.get(`${docsUrl}/api/auth/session`)).json();
    expect(ended?.user).toBeUndefined();
    await docs.bringToFront();
    await expect(docs.getByTestId("who")).toHaveCount(0, { timeout: 35_000 });
    await flow.bringToFront();
    await flow.getByRole("button", { name: "Sign in", exact: true }).first().click();
    await expect(flow.getByRole("button", { name: /Dev Member/ })).toBeVisible();
  } finally {
    for (const app of ["docs", "flow"]) await admin("DELETE", `/admin/v1/roles/${app}.owner/grants/dev-member`);
  }
});

test("central SSO authenticates without granting Flow access", async ({ context }) => {
  await admin("DELETE", "/admin/v1/roles/flow.owner/grants/dev-member");
  await admin("DELETE", "/admin/v1/roles/flow.viewer/grants/dev-member");
  await admin("DELETE", "/admin/v1/roles/flow.approver/grants/dev-member");
  expect((await admin("PUT", "/admin/v1/roles/docs.owner/grants/dev-member")).status).toBeLessThan(300);
  try {
    const docs = await context.newPage();
    await docs.goto(docsUrl);
    await docs.getByRole("button", { name: "Sign in", exact: true }).click();
    await docs.getByRole("button", { name: /Dev Member/ }).click();
    await expect(docs.getByTestId("who")).toBeVisible();
    const flow = await context.newPage();
    await flow.goto(flowUrl);
    await expect(flow.getByRole("heading", { name: "You don't have access" })).toBeVisible();
    expect((await (await flow.request.get(`${flowUrl}/api/auth/session`)).json()).user.id).toBe("dev-member");
    await expect(flow.getByRole("heading", { name: "Overview", exact: true })).toHaveCount(0);
  } finally {
    await admin("DELETE", "/admin/v1/roles/docs.owner/grants/dev-member");
  }
});
