import type { Locale } from "./config.ts";

/** One spelling per address: trimmed, Unicode NFC, lowercase. */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const email = raw.normalize("NFC").trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(email)) return null;
  if (!/^[^@]+@[^@]+\.[^@.]+$/.test(email)) return null;
  return email;
}

const minutes = 10;

/** The code e-mail. `signin` also covers "register" for an address that already has an account. */
export function codeMessage(
  locale: Locale,
  appName: string,
  code: string,
  kind: "signin" | "register",
  host: string,
): { subject: string; text: string } {
  const reg = kind === "register";
  switch (locale) {
    case "nl":
      return {
        subject: `Je code voor ${appName}: ${code}`,
        text: `${reg ? `Je maakt een account aan bij ${appName}.` : `Je meldt je aan bij ${appName}.`} Je code is:\n\n${code}\n\nDe code werkt ${minutes} minuten en één keer. Geef hem aan niemand: ${appName} vraagt er nooit om.\n\nWas jij dit niet? Dan kun je deze e-mail negeren.\n\n${host}\n`,
      };
    case "fr":
      return {
        subject: `Votre code pour ${appName} : ${code}`,
        text: `${reg ? `Vous créez un compte sur ${appName}.` : `Vous vous connectez à ${appName}.`} Votre code est :\n\n${code}\n\nIl est valable ${minutes} minutes et une seule fois. Ne le communiquez à personne : ${appName} ne vous le demandera jamais.\n\nCe n'était pas vous ? Vous pouvez ignorer cet e-mail.\n\n${host}\n`,
      };
    case "de":
      return {
        subject: `Ihr Code für ${appName}: ${code}`,
        text: `${reg ? `Sie erstellen ein Konto bei ${appName}.` : `Sie melden sich bei ${appName} an.`} Ihr Code lautet:\n\n${code}\n\nEr gilt ${minutes} Minuten und nur einmal. Geben Sie ihn niemandem weiter: ${appName} fragt nie danach.\n\nWaren Sie das nicht? Dann können Sie diese E-Mail ignorieren.\n\n${host}\n`,
      };
    default:
      return {
        subject: `Your code for ${appName}: ${code}`,
        text: `${reg ? `You are creating an account on ${appName}.` : `You are signing in to ${appName}.`} Your code is:\n\n${code}\n\nIt works for ${minutes} minutes and only once. Never share it: ${appName} will never ask you for it.\n\nWasn't you? You can ignore this email.\n\n${host}\n`,
      };
  }
}
