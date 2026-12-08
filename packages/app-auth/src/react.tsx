"use client";
/**
 * `@asafarim/app-auth/react`: the sign-in, registration and passkey UI. Unstyled: every element carries an
 * `app-auth-…` class so the app styles it in its own look. Talks only to the app's own `/api/auth/*` handlers.
 *
 *   <SignIn />                    e-mail code or passkey; a link to /register
 *   <SignIn passkeyOnly />        passkey; an e-mail code only to set up a first passkey (signIn "passkey" mode)
 *   <Register />                  e-mail code; then offers a passkey
 *   <Passkeys />                  list, add, rename, remove (on an account page)
 *   <SignOut everywhere={false} />
 *   await confirmPasskey()        step-up: re-check a passkey before a sensitive action
 */
import { type FormEvent, type ReactNode, useCallback, useEffect, useState } from "react";
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";

export type UiLocale = "en" | "nl" | "fr" | "de";

const T = {
  en: {
    email: "Email address",
    sendCode: "Send code",
    code: "6-digit code",
    verify: "Continue",
    sent: "If this address can sign in, we've sent it a code. Check your inbox.",
    sentRegister: "We've sent a code to this address. Check your inbox.",
    usePasskey: "Sign in with a passkey",
    otherAddress: "Use another address",
    resend: "Send a new code",
    noAccount: "No account yet?",
    register: "Create an account",
    haveAccount: "Already have an account?",
    signIn: "Sign in",
    passkeys: "Passkeys",
    addPasskey: "Add a passkey",
    noPasskeys: "No passkeys yet.",
    rename: "Rename",
    remove: "Remove",
    save: "Save",
    cancel: "Cancel",
    signOut: "Sign out",
    signOutEverywhere: "Sign out everywhere",
    addPasskeyNow: "Add a passkey now, so next time you can sign in without a code.",
    later: "Later",
    setUpPasskey: "No passkey on this device yet? Set one up with an e-mail code.",
    enrolTitle: "Add your passkey",
    enrolHelp: "Your code is confirmed. Add a passkey now: you'll sign in with it from now on.",
    enrolDone: "Your passkey is added. Sign in with it now.",
    errors: {
      invalid_email: "That doesn't look like an email address.",
      invalid_code: "That code isn't right.",
      expired: "That code has expired. Ask for a new one.",
      used: "That code has already been used. Ask for a new one.",
      too_many: "Too many wrong codes. Ask for a new one.",
      no_pending_code: "Ask for a code first.",
      rate_limited: "Too many attempts. Try again in a few minutes.",
      mail_unavailable: "We couldn't send the email. Try again in a few minutes.",
      not_allowed: "This account can't sign in.",
      passkey_failed: "The passkey didn't work. Try again, or use a code.",
      passkey_cancelled: "Passkey cancelled.",
      no_webauthn: "This browser doesn't support passkeys.",
      fresh_required: "For this, sign in again first.",
      unavailable: "Sign-in is unavailable right now. Try again in a few minutes.",
      last_passkey: "This is your last passkey. Add another one before removing it.",
      already_enrolled: "This account already has a passkey. Sign in with it.",
      enrolment_only: "Add your passkey first.",
      no_passkey: "This account has no passkey yet.",
      other: "Something went wrong. Try again.",
    },
  },
  nl: {
    email: "E-mailadres",
    sendCode: "Code versturen",
    code: "Code van 6 cijfers",
    verify: "Verder",
    sent: "Als dit adres kan aanmelden, hebben we er een code naartoe gestuurd. Kijk in je inbox.",
    sentRegister: "We hebben een code naar dit adres gestuurd. Kijk in je inbox.",
    usePasskey: "Aanmelden met een passkey",
    otherAddress: "Ander adres gebruiken",
    resend: "Nieuwe code versturen",
    noAccount: "Nog geen account?",
    register: "Account aanmaken",
    haveAccount: "Al een account?",
    signIn: "Aanmelden",
    passkeys: "Passkeys",
    addPasskey: "Passkey toevoegen",
    noPasskeys: "Nog geen passkeys.",
    rename: "Hernoemen",
    remove: "Verwijderen",
    save: "Opslaan",
    cancel: "Annuleren",
    signOut: "Afmelden",
    signOutEverywhere: "Overal afmelden",
    addPasskeyNow: "Voeg nu een passkey toe, dan meld je je volgende keer aan zonder code.",
    later: "Later",
    setUpPasskey: "Nog geen passkey op dit toestel? Stel er een in met een code per e-mail.",
    enrolTitle: "Voeg je passkey toe",
    enrolHelp: "Je code klopt. Voeg nu een passkey toe: daarmee meld je je voortaan aan.",
    enrolDone: "Je passkey is toegevoegd. Meld je er nu mee aan.",
    errors: {
      invalid_email: "Dat lijkt geen e-mailadres.",
      invalid_code: "Die code klopt niet.",
      expired: "Die code is verlopen. Vraag een nieuwe aan.",
      used: "Die code is al gebruikt. Vraag een nieuwe aan.",
      too_many: "Te veel foute codes. Vraag een nieuwe aan.",
      no_pending_code: "Vraag eerst een code aan.",
      rate_limited: "Te veel pogingen. Probeer het over een paar minuten opnieuw.",
      mail_unavailable: "We konden de e-mail niet versturen. Probeer het over een paar minuten opnieuw.",
      not_allowed: "Dit account kan niet aanmelden.",
      passkey_failed: "De passkey werkte niet. Probeer opnieuw, of gebruik een code.",
      passkey_cancelled: "Passkey geannuleerd.",
      no_webauthn: "Deze browser ondersteunt geen passkeys.",
      fresh_required: "Meld je hiervoor eerst opnieuw aan.",
      unavailable: "Aanmelden lukt nu niet. Probeer het over een paar minuten opnieuw.",
      last_passkey: "Dit is je laatste passkey. Voeg eerst een andere toe.",
      already_enrolled: "Dit account heeft al een passkey. Meld je ermee aan.",
      enrolment_only: "Voeg eerst je passkey toe.",
      no_passkey: "Dit account heeft nog geen passkey.",
      other: "Er ging iets mis. Probeer opnieuw.",
    },
  },
  fr: {
    email: "Adresse e-mail",
    sendCode: "Envoyer le code",
    code: "Code à 6 chiffres",
    verify: "Continuer",
    sent: "Si cette adresse peut se connecter, nous lui avons envoyé un code. Consultez votre boîte de réception.",
    sentRegister: "Nous avons envoyé un code à cette adresse. Consultez votre boîte de réception.",
    usePasskey: "Se connecter avec une clé d'accès",
    otherAddress: "Utiliser une autre adresse",
    resend: "Envoyer un nouveau code",
    noAccount: "Pas encore de compte ?",
    register: "Créer un compte",
    haveAccount: "Déjà un compte ?",
    signIn: "Se connecter",
    passkeys: "Clés d'accès",
    addPasskey: "Ajouter une clé d'accès",
    noPasskeys: "Aucune clé d'accès.",
    rename: "Renommer",
    remove: "Supprimer",
    save: "Enregistrer",
    cancel: "Annuler",
    signOut: "Se déconnecter",
    signOutEverywhere: "Se déconnecter partout",
    addPasskeyNow: "Ajoutez une clé d'accès maintenant : la prochaine fois, plus besoin de code.",
    later: "Plus tard",
    setUpPasskey: "Pas encore de clé d'accès sur cet appareil ? Créez-en une avec un code par e-mail.",
    enrolTitle: "Ajoutez votre clé d'accès",
    enrolHelp: "Votre code est confirmé. Ajoutez une clé d'accès : vous vous connecterez désormais avec elle.",
    enrolDone: "Votre clé d'accès est ajoutée. Connectez-vous avec elle maintenant.",
    errors: {
      invalid_email: "Cela ne ressemble pas à une adresse e-mail.",
      invalid_code: "Ce code n'est pas correct.",
      expired: "Ce code a expiré. Demandez-en un nouveau.",
      used: "Ce code a déjà été utilisé. Demandez-en un nouveau.",
      too_many: "Trop de codes erronés. Demandez-en un nouveau.",
      no_pending_code: "Demandez d'abord un code.",
      rate_limited: "Trop de tentatives. Réessayez dans quelques minutes.",
      mail_unavailable: "Nous n'avons pas pu envoyer l'e-mail. Réessayez dans quelques minutes.",
      not_allowed: "Ce compte ne peut pas se connecter.",
      passkey_failed: "La clé d'accès n'a pas fonctionné. Réessayez ou utilisez un code.",
      passkey_cancelled: "Clé d'accès annulée.",
      no_webauthn: "Ce navigateur ne prend pas en charge les clés d'accès.",
      fresh_required: "Pour cela, reconnectez-vous d'abord.",
      unavailable: "La connexion est indisponible. Réessayez dans quelques minutes.",
      last_passkey: "C'est votre dernière clé d'accès. Ajoutez-en une autre avant de la supprimer.",
      already_enrolled: "Ce compte a déjà une clé d'accès. Connectez-vous avec elle.",
      enrolment_only: "Ajoutez d'abord votre clé d'accès.",
      no_passkey: "Ce compte n'a pas encore de clé d'accès.",
      other: "Une erreur s'est produite. Réessayez.",
    },
  },
  de: {
    email: "E-Mail-Adresse",
    sendCode: "Code senden",
    code: "6-stelliger Code",
    verify: "Weiter",
    sent: "Wenn sich diese Adresse anmelden kann, haben wir ihr einen Code geschickt. Sehen Sie in Ihrem Posteingang nach.",
    sentRegister: "Wir haben einen Code an diese Adresse geschickt. Sehen Sie in Ihrem Posteingang nach.",
    usePasskey: "Mit Passkey anmelden",
    otherAddress: "Andere Adresse verwenden",
    resend: "Neuen Code senden",
    noAccount: "Noch kein Konto?",
    register: "Konto erstellen",
    haveAccount: "Schon ein Konto?",
    signIn: "Anmelden",
    passkeys: "Passkeys",
    addPasskey: "Passkey hinzufügen",
    noPasskeys: "Noch keine Passkeys.",
    rename: "Umbenennen",
    remove: "Entfernen",
    save: "Speichern",
    cancel: "Abbrechen",
    signOut: "Abmelden",
    signOutEverywhere: "Überall abmelden",
    addPasskeyNow: "Fügen Sie jetzt einen Passkey hinzu, dann melden Sie sich nächstes Mal ohne Code an.",
    later: "Später",
    setUpPasskey: "Noch kein Passkey auf diesem Gerät? Richten Sie einen mit einem Code per E-Mail ein.",
    enrolTitle: "Passkey hinzufügen",
    enrolHelp: "Ihr Code ist bestätigt. Fügen Sie jetzt einen Passkey hinzu: Damit melden Sie sich künftig an.",
    enrolDone: "Ihr Passkey ist hinzugefügt. Melden Sie sich jetzt damit an.",
    errors: {
      invalid_email: "Das sieht nicht wie eine E-Mail-Adresse aus.",
      invalid_code: "Dieser Code stimmt nicht.",
      expired: "Dieser Code ist abgelaufen. Fordern Sie einen neuen an.",
      used: "Dieser Code wurde schon verwendet. Fordern Sie einen neuen an.",
      too_many: "Zu viele falsche Codes. Fordern Sie einen neuen an.",
      no_pending_code: "Fordern Sie zuerst einen Code an.",
      rate_limited: "Zu viele Versuche. Versuchen Sie es in ein paar Minuten erneut.",
      mail_unavailable: "Die E-Mail konnte nicht gesendet werden. Versuchen Sie es in ein paar Minuten erneut.",
      not_allowed: "Dieses Konto kann sich nicht anmelden.",
      passkey_failed: "Der Passkey hat nicht funktioniert. Versuchen Sie es erneut oder nutzen Sie einen Code.",
      passkey_cancelled: "Passkey abgebrochen.",
      no_webauthn: "Dieser Browser unterstützt keine Passkeys.",
      fresh_required: "Melden Sie sich dafür zuerst erneut an.",
      unavailable: "Die Anmeldung ist gerade nicht möglich. Versuchen Sie es in ein paar Minuten erneut.",
      last_passkey: "Das ist Ihr letzter Passkey. Fügen Sie zuerst einen weiteren hinzu.",
      already_enrolled: "Dieses Konto hat bereits einen Passkey. Melden Sie sich damit an.",
      enrolment_only: "Fügen Sie zuerst Ihren Passkey hinzu.",
      no_passkey: "Dieses Konto hat noch keinen Passkey.",
      other: "Etwas ist schiefgelaufen. Versuchen Sie es erneut.",
    },
  },
};

type Strings = (typeof T)["en"];
type ErrorKey = keyof Strings["errors"];

export interface AuthUiProps {
  /** Default `/api/auth`. */
  basePath?: string;
  locale?: UiLocale;
  /** A local path to go to after signing in. Default "/". */
  returnTo?: string;
  /** Called after signing in; the default navigates to `returnTo` on this same origin. */
  onSignedIn?: (user: { id: string; email: string }, returnTo: string) => void;
  /** Where the other form lives. Defaults `/register` and `/login`. */
  registerHref?: string;
  signInHref?: string;
  /**
   * `signIn: "passkey"` mode on the server: the passkey is the way in, an e-mail code only sets up a first passkey (then
   * the person adds one and signs in with it). No link to registration.
   */
  passkeyOnly?: boolean;
}

class ApiError extends Error {
  constructor(
    readonly key: ErrorKey,
    readonly status: number,
  ) {
    super(key);
  }
}

async function post<T>(basePath: string, route: string, body: unknown = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${basePath}${route}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError("unavailable", 0);
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) throw new ApiError(errorKey(data.error), res.status);
  return data;
}

function errorKey(code: string | undefined): ErrorKey {
  return code && code in T.en.errors ? (code as ErrorKey) : "other";
}

type AuthOptions = Parameters<typeof startAuthentication>[0]["optionsJSON"];
type RegOptions = Parameters<typeof startRegistration>[0]["optionsJSON"];

/** One passkey ceremony against the app's handlers: options, the browser's prompt, verify. */
async function passkeyCeremony<T>(basePath: string, kind: "login" | "confirm", extra: object = {}): Promise<T> {
  if (!browserSupportsWebAuthn()) throw new ApiError("no_webauthn", 0);
  const { options } = await post<{ options: AuthOptions }>(basePath, `/passkey/${kind}/options`);
  let response;
  try {
    response = await startAuthentication({ optionsJSON: options });
  } catch {
    throw new ApiError("passkey_cancelled", 0);
  }
  return post<T>(basePath, `/passkey/${kind}/verify`, { response, ...extra });
}

async function addPasskey(basePath: string): Promise<{ signInRequired?: boolean }> {
  if (!browserSupportsWebAuthn()) throw new ApiError("no_webauthn", 0);
  const { options } = await post<{ options: RegOptions }>(basePath, "/passkey/register/options");
  let response;
  try {
    response = await startRegistration({ optionsJSON: options });
  } catch {
    throw new ApiError("passkey_cancelled", 0);
  }
  return post<{ signInRequired?: boolean }>(basePath, "/passkey/register/verify", { response });
}

/**
 * Step-up: re-checks one of the signed-in user's passkeys on the current session, so a sensitive action that needs a
 * recent passkey check can go ahead. Resolves true when confirmed; false when cancelled or refused.
 */
export async function confirmPasskey(basePath = "/api/auth"): Promise<boolean> {
  try {
    await passkeyCeremony(basePath, "confirm");
    return true;
  } catch {
    return false;
  }
}

const go = (_user: unknown, returnTo: string) => {
  window.location.assign(returnTo.startsWith("/") && !returnTo.startsWith("//") ? returnTo : "/");
};

function Message({ kind, children }: { kind: "error" | "info"; children: ReactNode }) {
  return (
    <p className={`app-auth-message app-auth-${kind}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </p>
  );
}

function EmailCodeFlow({
  intent,
  props,
  onEnrolment,
}: {
  intent: "signin" | "register";
  props: AuthUiProps;
  onEnrolment?: () => void;
}) {
  const t: Strings = T[props.locale ?? "en"];
  const basePath = props.basePath ?? "/api/auth";
  const returnTo = props.returnTo ?? "/";
  const done = props.onSignedIn ?? go;
  const [step, setStep] = useState<"email" | "code">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorKey | null>(null);
  const [passkeys, setPasskeys] = useState(false);
  useEffect(() => setPasskeys(browserSupportsWebAuthn()), []);

  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await post(basePath, "/email/start", { email, intent, locale: props.locale ?? "en" });
      setStep("code");
      setCode("");
    } catch (err) {
      setError(err instanceof ApiError ? err.key : "other");
    } finally {
      setBusy(false);
    }
  };

  const verify = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ user: { id: string; email: string }; returnTo: string; enrolment?: boolean }>(
        basePath,
        "/email/verify",
        { code, returnTo },
      );
      if (r.enrolment) onEnrolment?.();
      else done(r.user, r.returnTo);
    } catch (err) {
      setError(err instanceof ApiError ? err.key : "other");
    } finally {
      setBusy(false);
    }
  };

  const passkey = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await passkeyCeremony<{ user: { id: string; email: string }; returnTo: string }>(basePath, "login", {
        returnTo,
      });
      done(r.user, r.returnTo);
    } catch (err) {
      setError(err instanceof ApiError ? err.key : "other");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`app-auth app-auth-${intent}`}>
      {error && <Message kind="error">{t.errors[error]}</Message>}
      {step === "email" ? (
        <form className="app-auth-form" onSubmit={send}>
          <label className="app-auth-label">
            {t.email}
            <input
              className="app-auth-input"
              type="email"
              name="email"
              autoComplete="username webauthn"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          <button className="app-auth-button app-auth-primary" type="submit" disabled={busy}>
            {t.sendCode}
          </button>
          {intent === "signin" && passkeys && !props.passkeyOnly && (
            <button className="app-auth-button app-auth-passkey" type="button" disabled={busy} onClick={passkey}>
              {t.usePasskey}
            </button>
          )}
          {!props.passkeyOnly && (
            <p className="app-auth-switch">
              {intent === "signin" ? t.noAccount : t.haveAccount}{" "}
              <a href={intent === "signin" ? (props.registerHref ?? "/register") : (props.signInHref ?? "/login")}>
                {intent === "signin" ? t.register : t.signIn}
              </a>
            </p>
          )}
        </form>
      ) : (
        <form className="app-auth-form" onSubmit={verify}>
          <Message kind="info">{intent === "register" ? t.sentRegister : t.sent}</Message>
          <label className="app-auth-label">
            {t.code}
            <input
              className="app-auth-input app-auth-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9 ]{6,7}"
              maxLength={7}
              required
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </label>
          <button className="app-auth-button app-auth-primary" type="submit" disabled={busy}>
            {t.verify}
          </button>
          <button className="app-auth-button app-auth-link" type="button" disabled={busy} onClick={() => void send()}>
            {t.resend}
          </button>
          <button
            className="app-auth-button app-auth-link"
            type="button"
            disabled={busy}
            onClick={() => {
              setStep("email");
              setError(null);
            }}
          >
            {t.otherAddress}
          </button>
        </form>
      )}
    </div>
  );
}

export function SignIn(props: AuthUiProps) {
  if (props.passkeyOnly) return <PasskeyOnlySignIn {...props} />;
  return <EmailCodeFlow intent="signin" props={props} />;
}

/**
 * `signIn: "passkey"` mode: the passkey is the way in. Someone without a passkey here asks for an e-mail code, which
 * opens an enrolment session; they add a passkey and then sign in with it.
 */
function PasskeyOnlySignIn(props: AuthUiProps) {
  const t: Strings = T[props.locale ?? "en"];
  const basePath = props.basePath ?? "/api/auth";
  const returnTo = props.returnTo ?? "/";
  const done = props.onSignedIn ?? go;
  const [step, setStep] = useState<"passkey" | "code" | "enrol" | "enrolled">("passkey");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorKey | null>(null);

  // Back on the page with an open enrolment session (a reload): go straight to adding the passkey.
  useEffect(() => {
    void fetch(`${basePath}/session`, { credentials: "same-origin" })
      .then((r) => (r.ok ? (r.json() as Promise<{ enrolment?: unknown }>) : null))
      .then((d) => {
        if (d?.enrolment) setStep("enrol");
      })
      .catch(() => {});
  }, [basePath]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof ApiError ? err.key : "other");
    } finally {
      setBusy(false);
    }
  };

  const signIn = () =>
    run(async () => {
      const r = await passkeyCeremony<{ user: { id: string; email: string }; returnTo: string }>(basePath, "login", {
        returnTo,
      });
      done(r.user, r.returnTo);
    });

  const enrol = () =>
    run(async () => {
      await addPasskey(basePath);
      setStep("enrolled");
    });

  if (step === "code")
    return (
      <EmailCodeFlow intent="signin" props={{ ...props, passkeyOnly: true }} onEnrolment={() => setStep("enrol")} />
    );

  return (
    <div className="app-auth app-auth-signin app-auth-passkey-only">
      {error && <Message kind="error">{t.errors[error]}</Message>}
      {step === "enrol" ? (
        <div className="app-auth-form">
          <h2 className="app-auth-title">{t.enrolTitle}</h2>
          <Message kind="info">{t.enrolHelp}</Message>
          <button
            className="app-auth-button app-auth-primary"
            type="button"
            disabled={busy}
            onClick={() => void enrol()}
          >
            {t.addPasskey}
          </button>
        </div>
      ) : (
        <div className="app-auth-form">
          {step === "enrolled" && <Message kind="info">{t.enrolDone}</Message>}
          <button
            className="app-auth-button app-auth-primary app-auth-passkey"
            type="button"
            disabled={busy}
            onClick={() => void signIn()}
          >
            {t.usePasskey}
          </button>
          {step === "passkey" && (
            <button
              className="app-auth-button app-auth-link"
              type="button"
              disabled={busy}
              onClick={() => {
                setError(null);
                setStep("code");
              }}
            >
              {t.setUpPasskey}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function Register(props: AuthUiProps) {
  return <EmailCodeFlow intent="register" props={props} />;
}

interface PasskeyItem {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** The signed-in user's passkeys for this app: list, add, rename, remove. */
export function Passkeys(props: { basePath?: string; locale?: UiLocale }) {
  const t: Strings = T[props.locale ?? "en"];
  const basePath = props.basePath ?? "/api/auth";
  const [items, setItems] = useState<PasskeyItem[] | null>(null);
  const [error, setError] = useState<ErrorKey | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const res = await fetch(`${basePath}/passkeys`, { credentials: "same-origin" });
    if (!res.ok) {
      setError(res.status === 401 ? "fresh_required" : "other");
      return;
    }
    setItems(((await res.json()) as { passkeys: PasskeyItem[] }).passkeys);
  }, [basePath]);
  useEffect(() => void load(), [load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.key : "other");
    } finally {
      setBusy(false);
    }
  };

  const add = () =>
    run(async () => {
      await addPasskey(basePath);
    });

  return (
    <section className="app-auth app-auth-passkeys">
      <h2 className="app-auth-title">{t.passkeys}</h2>
      {error && <Message kind="error">{t.errors[error]}</Message>}
      {items && items.length === 0 && <p className="app-auth-empty">{t.noPasskeys}</p>}
      <ul className="app-auth-list">
        {items?.map((p) => (
          <li key={p.id} className="app-auth-item">
            {editing === p.id ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void run(async () => {
                    await post(basePath, "/passkeys/rename", { id: p.id, name });
                    setEditing(null);
                  });
                }}
              >
                <input
                  className="app-auth-input"
                  value={name}
                  maxLength={60}
                  onChange={(e) => setName(e.target.value)}
                />
                <button className="app-auth-button" type="submit" disabled={busy}>
                  {t.save}
                </button>
                <button className="app-auth-button app-auth-link" type="button" onClick={() => setEditing(null)}>
                  {t.cancel}
                </button>
              </form>
            ) : (
              <>
                <span className="app-auth-item-name">{p.name}</span>
                <button
                  className="app-auth-button app-auth-link"
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditing(p.id);
                    setName(p.name);
                  }}
                >
                  {t.rename}
                </button>
                <button
                  className="app-auth-button app-auth-danger"
                  type="button"
                  disabled={busy}
                  onClick={() => void run(() => post(basePath, "/passkeys/delete", { id: p.id }))}
                >
                  {t.remove}
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
      <button className="app-auth-button app-auth-primary" type="button" disabled={busy} onClick={() => void add()}>
        {t.addPasskey}
      </button>
    </section>
  );
}

export function SignOut(props: { basePath?: string; locale?: UiLocale; everywhere?: boolean; afterSignOut?: string }) {
  const t: Strings = T[props.locale ?? "en"];
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="app-auth-button app-auth-signout"
      type="button"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await post(props.basePath ?? "/api/auth", "/logout", { everywhere: props.everywhere === true }).catch(() => {});
        window.location.assign(props.afterSignOut ?? "/");
      }}
    >
      {props.everywhere ? t.signOutEverywhere : t.signOut}
    </button>
  );
}
