/**
 * P2c (AUTH-P2-R01 § 4): whether Knowledge's sign-in buttons also mention creating an account. A DISPLAY switch only:
 * it changes a label, never what the button does (the same sign-in request to identity) and never who is admitted.
 * Identity decides that; a stale value can at worst offer the words.
 *
 * KNOWLEDGE_SIGNUP_LINK=on|off, off when unset. Turn it on only after a recorded preflight shows that identity runs in
 * local mode (D1) and that Knowledge's client has public admission; in Hub mode, identity does not create accounts.
 * Any other value is a configuration error: it is reported once and treated as off.
 */
let warned = false;

export function signupLinkEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.KNOWLEDGE_SIGNUP_LINK;
  if (raw === undefined || raw === "" || raw === "off") return false;
  if (raw === "on") return true;
  if (!warned) {
    warned = true;
    console.warn('KNOWLEDGE_SIGNUP_LINK must be "on" or "off"; treating it as off');
  }
  return false;
}

/**
 * The words on a sign-in button. With the switch on, truthful about both outcomes: there is no "registration intent"
 * in the request, so an existing ASafariM session may simply sign the person in.
 */
export function signInLabel(env: Record<string, string | undefined> = process.env): string {
  return signupLinkEnabled(env) ? "Sign in or create an account" : "Sign in";
}
