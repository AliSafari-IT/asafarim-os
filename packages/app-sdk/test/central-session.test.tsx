// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CentralSession } from "../src/central-session.tsx";

let root: Root;
let host: HTMLDivElement;
let central: { signedIn: boolean; sessionKey?: string };
let local: { user?: { id: string }; error?: string };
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
