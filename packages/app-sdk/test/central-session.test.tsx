// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CentralSession } from "../src/central-session.tsx";

let root: Root;
let host: HTMLDivElement;
let central: { signedIn: boolean; sessionKey?: string };
let local: { user?: { id: string }; error?: string } | null;
const signIn = vi.fn(async (_form: FormData) => {});
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  sessionStorage.clear();
  signIn.mockClear();
  central = { signedIn: false };
  local = {};
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => new Response(JSON.stringify(url.startsWith("https://") ? central : local))),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});
const mount = () =>
  act(async () => root.render(<CentralSession issuer="https://id.example.test" clientId="app" signIn={signIn} />));
const focus = () => act(async () => window.dispatchEvent(new Event("focus")));

it("keeps guests on the public page and opens an app automatically after central login", async () => {
  await mount();
  expect(signIn).not.toHaveBeenCalled();
  central = { signedIn: true, sessionKey: "central-1" };
  await focus();
  expect(signIn).toHaveBeenCalledTimes(1);
  expect(signIn.mock.calls[0]![0].get("next")).toBe(location.pathname + location.search);
});

it("does not loop when admission is denied or cancelled; a new central session can try again", async () => {
  central = { signedIn: true, sessionKey: "central-1" };
  await mount();
  await focus();
  await focus();
  expect(signIn).toHaveBeenCalledTimes(1);
  central.sessionKey = "central-2";
  await focus();
  expect(signIn).toHaveBeenCalledTimes(2);
});

it("does not replace a valid local session or start login during a validation outage", async () => {
  central = { signedIn: true, sessionKey: "central-1" };
  local = { user: { id: "person" } };
  await mount();
  expect(signIn).not.toHaveBeenCalled();
  local = { error: "IdentityUnavailable" };
  await focus();
  expect(signIn).not.toHaveBeenCalled();
  local = {};
  await focus();
  expect(signIn).toHaveBeenCalledTimes(1);
});

it("starts login when Auth.js answers null for a visitor with no app session (its real answer)", async () => {
  central = { signedIn: true, sessionKey: "central-1" };
  local = null;
  await mount();
  expect(signIn).toHaveBeenCalledTimes(1);
});

it("reloads a page that shows an ended session only once the server agrees; never while it is valid", async () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { ...window.location, pathname: "/", search: "", reload });
  const marker = document.createElement("header");
  marker.dataset.asafarimSession = "active";
  document.body.append(marker);
  try {
    // A probe that cannot see Identity's cookie (another site in development) says "signed out" while this
    // app's session is still valid: reloading would only render the same page again, on every check.
    local = { user: { id: "person" } };
    await mount();
    await focus();
    expect(reload).not.toHaveBeenCalled();
    // Ended centrally and rejected by this app's server: the open tab updates.
    local = null;
    await focus();
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    marker.remove();
  }
});

it("autoSignIn={false} (an app's outcome page) records the tab's attempt instead of signing in", async () => {
  central = { signedIn: true, sessionKey: "central-1" };
  await act(async () =>
    root.render(<CentralSession issuer="https://id.example.test" clientId="app" signIn={signIn} autoSignIn={false} />),
  );
  await focus();
  expect(signIn).not.toHaveBeenCalled();
  expect(sessionStorage.getItem("asafarim-sso:app")).toBe("central-1");
  // The next page in the tab may sign in automatically, but this central session was already tried: no attempt.
  await act(async () =>
    root.render(<CentralSession issuer="https://id.example.test" clientId="app" signIn={signIn} />),
  );
  await focus();
  expect(signIn).not.toHaveBeenCalled();
  // A new central session is a new attempt, as before.
  central.sessionKey = "central-2";
  await focus();
  expect(signIn).toHaveBeenCalledTimes(1);
});
