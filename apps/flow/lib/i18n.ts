/**
 * Flow's chrome in English, Dutch, French and German: the top bar, the tabs, the 401 and 403 pages. English is
 * the default. The pages themselves (workflows, runs, the builder, credentials) still read in English: they
 * show workflow definitions, step names and operator text.
 */
import type { Locale } from "@asafarim/locale";

export interface Messages {
  tabsLabel: string;
  tabs: {
    overview: string;
    runs: string;
    approvals: string;
    workflows: string;
    architecture: string;
    credentials: string;
    settings: string;
  };
  signOut: string;
  signInIntro: string;
  signIn: string;
  noAccess: string;
  needsBefore: string;
  askAdminFor: string;
  /** The 403 page: no Flow role at all, or a part of Flow the role doesn't open. */
  noRole: { title: string; text: string };
  noPart: { title: string; text: string };
  signedInAs: string;
  askAccess: string;
  askHint: string;
  backToFlow: string;
  otherApps: string;
  yourAccount: string;
  details: string;
}

const EN: Messages = {
  tabsLabel: "Flow",
  tabs: {
    overview: "Overview",
    runs: "Runs",
    approvals: "Approvals",
    workflows: "Workflows",
    architecture: "Architecture",
    credentials: "Credentials",
    settings: "Settings",
  },
  signOut: "Sign out",
  signInIntro: "Workflows across your ASafariM apps. Sign in with your ASafariM account.",
  signIn: "Sign in",
  noAccess: "You don't have access",
  needsBefore: "Flow needs the permission",
  askAdminFor: "Ask an admin for the",
  noRole: {
    title: "You don't have access to Flow yet",
    text: "Your account doesn't have a Flow role yet. Ask for access and say what you need it for: an administrator reviews the request and you get an email when it's decided.",
  },
  noPart: {
    title: "This part of Flow isn't open to you",
    text: "Your Flow role doesn't include it. You can ask for more access, or go back to what you can use.",
  },
  signedInAs: "Signed in as",
  askAccess: "Ask for access",
  askHint: "Opens your ASafariM account with Flow already picked. Add a short note on why you need it.",
  backToFlow: "Back to Flow",
  otherApps: "Apps you can open",
  yourAccount: "Your ASafariM account",
  details: "Details for an administrator",
};

const NL: Messages = {
  tabsLabel: "Flow",
  tabs: {
    overview: "Overzicht",
    runs: "Uitvoeringen",
    approvals: "Goedkeuringen",
    workflows: "Workflows",
    architecture: "Architectuur",
    credentials: "Inloggegevens",
    settings: "Instellingen",
  },
  signOut: "Afmelden",
  signInIntro: "Workflows over je ASafariM-apps heen. Meld je aan met je ASafariM-account.",
  signIn: "Aanmelden",
  noAccess: "Je hebt geen toegang",
  needsBefore: "Flow vraagt de toestemming",
  askAdminFor: "Vraag een beheerder om de rol",
  noRole: {
    title: "Je hebt nog geen toegang tot Flow",
    text: "Je account heeft nog geen rol in Flow. Vraag toegang aan en zeg waarvoor je het nodig hebt: een beheerder bekijkt je aanvraag en je krijgt een e-mail zodra er beslist is.",
  },
  noPart: {
    title: "Dit deel van Flow is niet voor jou open",
    text: "Je rol in Flow omvat dit niet. Je kunt meer toegang vragen, of teruggaan naar wat je wel kunt gebruiken.",
  },
  signedInAs: "Aangemeld als",
  askAccess: "Toegang aanvragen",
  askHint: "Opent je ASafariM-account met Flow al aangevinkt. Zeg kort waarom je het nodig hebt.",
  backToFlow: "Terug naar Flow",
  otherApps: "Apps die je kunt openen",
  yourAccount: "Je ASafariM-account",
  details: "Details voor een beheerder",
};

const FR: Messages = {
  tabsLabel: "Flow",
  tabs: {
    overview: "Aperçu",
    runs: "Exécutions",
    approvals: "Approbations",
    workflows: "Workflows",
    architecture: "Architecture",
    credentials: "Identifiants",
    settings: "Paramètres",
  },
  signOut: "Se déconnecter",
  signInIntro: "Des workflows à travers vos applications ASafariM. Connectez-vous avec votre compte ASafariM.",
  signIn: "Se connecter",
  noAccess: "Vous n’avez pas accès",
  needsBefore: "Flow nécessite l’autorisation",
  askAdminFor: "Demandez à un administrateur le rôle",
  noRole: {
    title: "Vous n’avez pas encore accès à Flow",
    text: "Votre compte n’a pas encore de rôle dans Flow. Demandez l’accès en expliquant pourquoi vous en avez besoin : un administrateur examine la demande et vous recevez un e-mail dès qu’elle est traitée.",
  },
  noPart: {
    title: "Cette partie de Flow ne vous est pas ouverte",
    text: "Votre rôle dans Flow ne la comprend pas. Vous pouvez demander plus d’accès, ou revenir à ce que vous pouvez utiliser.",
  },
  signedInAs: "Connecté en tant que",
  askAccess: "Demander l’accès",
  askHint: "Ouvre votre compte ASafariM avec Flow déjà sélectionné. Ajoutez une courte note expliquant pourquoi.",
  backToFlow: "Retour à Flow",
  otherApps: "Applications que vous pouvez ouvrir",
  yourAccount: "Votre compte ASafariM",
  details: "Détails pour un administrateur",
};

const DE: Messages = {
  tabsLabel: "Flow",
  tabs: {
    overview: "Übersicht",
    runs: "Ausführungen",
    approvals: "Freigaben",
    workflows: "Workflows",
    architecture: "Architektur",
    credentials: "Zugangsdaten",
    settings: "Einstellungen",
  },
  signOut: "Abmelden",
  signInIntro: "Workflows über Ihre ASafariM-Apps hinweg. Melden Sie sich mit Ihrem ASafariM-Konto an.",
  signIn: "Anmelden",
  noAccess: "Sie haben keinen Zugriff",
  needsBefore: "Flow braucht die Berechtigung",
  askAdminFor: "Bitten Sie einen Administrator um die Rolle",
  noRole: {
    title: "Sie haben noch keinen Zugriff auf Flow",
    text: "Ihr Konto hat noch keine Rolle in Flow. Beantragen Sie Zugriff und sagen Sie, wofür Sie ihn brauchen: Ein Administrator prüft den Antrag, und Sie erhalten eine E-Mail, sobald entschieden ist.",
  },
  noPart: {
    title: "Dieser Bereich von Flow ist für Sie nicht freigegeben",
    text: "Ihre Rolle in Flow umfasst ihn nicht. Sie können mehr Zugriff beantragen oder zu dem zurückkehren, was Sie nutzen können.",
  },
  signedInAs: "Angemeldet als",
  askAccess: "Zugriff beantragen",
  askHint: "Öffnet Ihr ASafariM-Konto mit Flow bereits ausgewählt. Schreiben Sie kurz, wofür Sie ihn brauchen.",
  backToFlow: "Zurück zu Flow",
  otherApps: "Apps, die Sie öffnen können",
  yourAccount: "Ihr ASafariM-Konto",
  details: "Details für einen Administrator",
};

export const MESSAGES: Readonly<Record<Locale, Messages>> = { en: EN, nl: NL, fr: FR, de: DE };

export const messagesFor = (locale: Locale): Messages => MESSAGES[locale] ?? EN;
