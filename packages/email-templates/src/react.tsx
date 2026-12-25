"use client";
/**
 * `@asafarim/email-templates/react`: the admin area's e-mail screens, for any app that mounts the handlers of
 * `@asafarim/email-templates/handlers`. One component: the list of the app's mails (its automatic mails by group,
 * then the ones written here), and the editor with a tab per language and the mail as the reader gets it beside it.
 *
 *   <EmailTemplatesAdmin apiBase="/api/admin/email-templates" uiLocale="en" />
 *   import "@asafarim/email-templates/styles.css"; // optional default look; every element has an `et-…` class
 *
 * No `window.confirm`: archiving asks inline.
 */
import { type ChangeEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { EmailLocaleText } from "./catalog.ts";
import type { CatalogInfo } from "./handlers.ts";
import type { RenderedEmail } from "./render.ts";
import type { EmailImageSummary, TemplateLook, TemplateSummary, TemplateView } from "./server.ts";
import { type EmailIssue, trimSlashes } from "./validate.ts";

export type UiLocale = "en" | "nl" | "fr" | "de";

const T = {
  en: {
    title: "E-mails",
    intro: "The automatic e-mails this app sends, and the ones you write yourself.",
    newEmail: "New e-mail",
    showArchived: "Show archived",
    automatic: "Automatic e-mails",
    own: "Written here",
    none: "No e-mails yet.",
    on: "On",
    off: "Off",
    archived: "Archived",
    back: "All e-mails",
    about: "About this e-mail",
    name: "Name",
    category: "Kind",
    enabled: "Send this e-mail",
    alwaysOn: "Always sent: this e-mail is needed for security or for the service itself.",
    when: "When it is sent",
    values: "Values you can use",
    look: "Look",
    tone: "Tone",
    logo: "Logo",
    logoSize: "Logo height",
    upload: "Upload a logo",
    words: "Words",
    subject: "Subject",
    preheader: "Inbox preview line",
    heading: "Heading",
    body: "Message",
    bodyHelp: "Blank line: new paragraph. “- ” a list, “> ” a note, **bold**, [label](https://…).",
    buttonText: "Button text",
    buttonUrl: "Button link",
    fallback: (l: string) => `Empty fields use the ${l} text.`,
    preview: "Preview",
    save: "Save",
    saving: "Saving…",
    saved: "Saved.",
    archive: "Archive",
    archiveConfirm: "Archive this e-mail? It leaves the list and can no longer be sent.",
    confirm: "Yes, archive",
    cancel: "Cancel",
    stale: "Someone else saved this e-mail meanwhile. Reload it before saving.",
    reload: "Reload",
    failed: "That didn't work. Try again.",
    fix: "Fix the fields marked below.",
    loading: "Loading…",
    categories: { system: "Automatic", service: "Service", promotional: "Promotion", newsletter: "Newsletter" },
    tones: {
      none: "None",
      info: "Information",
      success: "Good news",
      tip: "Tip",
      offer: "Offer",
      warning: "Warning",
      danger: "Important",
      failure: "Failed",
    },
    logoModes: { default: "The app's logo", custom: "An uploaded logo", none: "No logo" },
    issues: {
      required: "Required.",
      too_long: "Too long.",
      invalid_link: "Use https://… or a path starting with /.",
      link_needed: "A button needs a link.",
      placeholder_missing: "This e-mail must keep its required values.",
      secret_in_subject: "A code or a link never goes in the subject.",
      not_allowed: "Not allowed.",
    } as Record<string, string>,
  },
  nl: {
    title: "E-mails",
    intro: "De automatische e-mails van deze app, en de e-mails die u zelf schrijft.",
    newEmail: "Nieuwe e-mail",
    showArchived: "Gearchiveerde tonen",
    automatic: "Automatische e-mails",
    own: "Zelf geschreven",
    none: "Nog geen e-mails.",
    on: "Aan",
    off: "Uit",
    archived: "Gearchiveerd",
    back: "Alle e-mails",
    about: "Over deze e-mail",
    name: "Naam",
    category: "Soort",
    enabled: "Deze e-mail versturen",
    alwaysOn: "Altijd verstuurd: deze e-mail is nodig voor de beveiliging of de dienst zelf.",
    when: "Wanneer ze vertrekt",
    values: "Waarden die u kunt gebruiken",
    look: "Uitzicht",
    tone: "Toon",
    logo: "Logo",
    logoSize: "Hoogte van het logo",
    upload: "Een logo opladen",
    words: "Tekst",
    subject: "Onderwerp",
    preheader: "Voorbeeldregel in de inbox",
    heading: "Titel",
    body: "Bericht",
    bodyHelp: "Lege regel: nieuwe alinea. “- ” een lijst, “> ” een notitie, **vet**, [label](https://…).",
    buttonText: "Tekst op de knop",
    buttonUrl: "Link van de knop",
    fallback: (l: string) => `Lege velden nemen de tekst in het ${l}.`,
    preview: "Voorbeeld",
    save: "Opslaan",
    saving: "Bezig met opslaan…",
    saved: "Opgeslagen.",
    archive: "Archiveren",
    archiveConfirm: "Deze e-mail archiveren? Ze verdwijnt uit de lijst en kan niet meer verstuurd worden.",
    confirm: "Ja, archiveren",
    cancel: "Annuleren",
    stale: "Iemand anders heeft deze e-mail intussen opgeslagen. Laad ze opnieuw voor u opslaat.",
    reload: "Opnieuw laden",
    failed: "Dat lukte niet. Probeer opnieuw.",
    fix: "Verbeter de gemarkeerde velden.",
    loading: "Laden…",
    categories: { system: "Automatisch", service: "Dienst", promotional: "Promotie", newsletter: "Nieuwsbrief" },
    tones: {
      none: "Geen",
      info: "Informatie",
      success: "Goed nieuws",
      tip: "Tip",
      offer: "Aanbieding",
      warning: "Let op",
      danger: "Belangrijk",
      failure: "Niet gelukt",
    },
    logoModes: { default: "Het logo van de app", custom: "Een opgeladen logo", none: "Geen logo" },
    issues: {
      required: "Verplicht.",
      too_long: "Te lang.",
      invalid_link: "Gebruik https://… of een pad dat met / begint.",
      link_needed: "Een knop heeft een link nodig.",
      placeholder_missing: "Deze e-mail moet haar verplichte waarden behouden.",
      secret_in_subject: "Een code of link hoort nooit in het onderwerp.",
      not_allowed: "Niet toegestaan.",
    } as Record<string, string>,
  },
  fr: {
    title: "E-mails",
    intro: "Les e-mails automatiques de cette application, et ceux que vous écrivez vous-même.",
    newEmail: "Nouvel e-mail",
    showArchived: "Afficher les archivés",
    automatic: "E-mails automatiques",
    own: "Écrits ici",
    none: "Pas encore d'e-mails.",
    on: "Actif",
    off: "Inactif",
    archived: "Archivé",
    back: "Tous les e-mails",
    about: "À propos de cet e-mail",
    name: "Nom",
    category: "Type",
    enabled: "Envoyer cet e-mail",
    alwaysOn: "Toujours envoyé : cet e-mail est nécessaire à la sécurité ou au service lui-même.",
    when: "Quand il part",
    values: "Valeurs utilisables",
    look: "Apparence",
    tone: "Ton",
    logo: "Logo",
    logoSize: "Hauteur du logo",
    upload: "Téléverser un logo",
    words: "Texte",
    subject: "Objet",
    preheader: "Ligne d'aperçu",
    heading: "Titre",
    body: "Message",
    bodyHelp: "Ligne vide : nouveau paragraphe. « - » une liste, « > » une note, **gras**, [libellé](https://…).",
    buttonText: "Texte du bouton",
    buttonUrl: "Lien du bouton",
    fallback: (l: string) => `Les champs vides reprennent le texte en ${l}.`,
    preview: "Aperçu",
    save: "Enregistrer",
    saving: "Enregistrement…",
    saved: "Enregistré.",
    archive: "Archiver",
    archiveConfirm: "Archiver cet e-mail ? Il quitte la liste et ne peut plus être envoyé.",
    confirm: "Oui, archiver",
    cancel: "Annuler",
    stale: "Quelqu'un d'autre a enregistré cet e-mail entre-temps. Rechargez-le avant d'enregistrer.",
    reload: "Recharger",
    failed: "Cela n'a pas fonctionné. Réessayez.",
    fix: "Corrigez les champs indiqués.",
    loading: "Chargement…",
    categories: { system: "Automatique", service: "Service", promotional: "Promotion", newsletter: "Newsletter" },
    tones: {
      none: "Aucun",
      info: "Information",
      success: "Bonne nouvelle",
      tip: "Conseil",
      offer: "Offre",
      warning: "Attention",
      danger: "Important",
      failure: "Échec",
    },
    logoModes: { default: "Le logo de l'application", custom: "Un logo téléversé", none: "Pas de logo" },
    issues: {
      required: "Obligatoire.",
      too_long: "Trop long.",
      invalid_link: "Utilisez https://… ou un chemin commençant par /.",
      link_needed: "Un bouton a besoin d'un lien.",
      placeholder_missing: "Cet e-mail doit garder ses valeurs obligatoires.",
      secret_in_subject: "Un code ou un lien ne va jamais dans l'objet.",
      not_allowed: "Non autorisé.",
    } as Record<string, string>,
  },
  de: {
    title: "E-Mails",
    intro: "Die automatischen E-Mails dieser App und die, die Sie selbst schreiben.",
    newEmail: "Neue E-Mail",
    showArchived: "Archivierte anzeigen",
    automatic: "Automatische E-Mails",
    own: "Hier geschrieben",
    none: "Noch keine E-Mails.",
    on: "An",
    off: "Aus",
    archived: "Archiviert",
    back: "Alle E-Mails",
    about: "Über diese E-Mail",
    name: "Name",
    category: "Art",
    enabled: "Diese E-Mail senden",
    alwaysOn: "Immer gesendet: Diese E-Mail ist für die Sicherheit oder den Dienst selbst nötig.",
    when: "Wann sie gesendet wird",
    values: "Verfügbare Werte",
    look: "Aussehen",
    tone: "Ton",
    logo: "Logo",
    logoSize: "Höhe des Logos",
    upload: "Logo hochladen",
    words: "Text",
    subject: "Betreff",
    preheader: "Vorschauzeile",
    heading: "Überschrift",
    body: "Nachricht",
    bodyHelp: "Leerzeile: neuer Absatz. „- “ eine Liste, „> “ ein Hinweis, **fett**, [Text](https://…).",
    buttonText: "Text der Schaltfläche",
    buttonUrl: "Link der Schaltfläche",
    fallback: (l: string) => `Leere Felder übernehmen den Text auf ${l}.`,
    preview: "Vorschau",
    save: "Speichern",
    saving: "Wird gespeichert…",
    saved: "Gespeichert.",
    archive: "Archivieren",
    archiveConfirm: "Diese E-Mail archivieren? Sie verschwindet aus der Liste und kann nicht mehr gesendet werden.",
    confirm: "Ja, archivieren",
    cancel: "Abbrechen",
    stale: "Jemand anderes hat diese E-Mail inzwischen gespeichert. Laden Sie sie vor dem Speichern neu.",
    reload: "Neu laden",
    failed: "Das hat nicht geklappt. Versuchen Sie es erneut.",
    fix: "Korrigieren Sie die markierten Felder.",
    loading: "Wird geladen…",
    categories: { system: "Automatisch", service: "Dienst", promotional: "Werbung", newsletter: "Newsletter" },
    tones: {
      none: "Keiner",
      info: "Information",
      success: "Gute Nachricht",
      tip: "Tipp",
      offer: "Angebot",
      warning: "Achtung",
      danger: "Wichtig",
      failure: "Fehlgeschlagen",
    },
    logoModes: { default: "Das Logo der App", custom: "Ein hochgeladenes Logo", none: "Kein Logo" },
    issues: {
      required: "Pflichtfeld.",
      too_long: "Zu lang.",
      invalid_link: "Verwenden Sie https://… oder einen Pfad, der mit / beginnt.",
      link_needed: "Eine Schaltfläche braucht einen Link.",
      placeholder_missing: "Diese E-Mail muss ihre Pflichtwerte behalten.",
      secret_in_subject: "Ein Code oder Link gehört nie in den Betreff.",
      not_allowed: "Nicht erlaubt.",
    } as Record<string, string>,
  },
} as const;

type Copy = (typeof T)[UiLocale];

const LOCALE_NAMES: Record<string, string> = {
  en: "English",
  nl: "Nederlands",
  fr: "Français",
  de: "Deutsch",
  lb: "Lëtzebuergesch",
  es: "Español",
  it: "Italiano",
};

type Draft = {
  readonly id: string | null;
  readonly systemKey: string | null;
  readonly category: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly texts: Record<string, EmailLocaleText>;
  readonly look: TemplateLook;
  readonly rev: number;
  readonly system: TemplateView["system"];
};

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly issues: readonly EmailIssue[] = [],
  ) {
    super(code);
  }
}

function useApi(apiBase: string) {
  return useCallback(
    async <R,>(path: string, init?: RequestInit): Promise<R> => {
      const res = await fetch(`${trimSlashes(apiBase)}${path}`, {
        credentials: "same-origin",
        ...init,
        headers: init?.body && !(init.body instanceof FormData) ? { "content-type": "application/json" } : undefined,
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; issues?: EmailIssue[] };
      if (!res.ok) throw new ApiError(res.status, data.error ?? "failed", data.issues ?? []);
      return data as R;
    },
    [apiBase],
  );
}

const emptyText = (): EmailLocaleText => ({
  subject: "",
  preheader: "",
  heading: "",
  body: "",
  buttonText: "",
  buttonUrl: "",
});

function readHash(): string | null {
  if (typeof window === "undefined") return null;
  const m = /^#email=(new|[0-9a-f-]{36})$/i.exec(window.location.hash);
  return m ? m[1]! : null;
}

/** The whole admin screen: list ↔ editor, the open e-mail kept in the address (`#email=<id>`). */
export function EmailTemplatesAdmin({ apiBase, uiLocale = "en" }: { apiBase: string; uiLocale?: UiLocale }) {
  const t = T[uiLocale] ?? T.en;
  const api = useApi(apiBase);
  const [catalog, setCatalog] = useState<CatalogInfo | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    setOpen(readHash());
    const onHash = () => setOpen(readHash());
    window.addEventListener("hashchange", onHash);
    api<CatalogInfo>("/catalog").then(setCatalog, () => setError(true));
    return () => window.removeEventListener("hashchange", onHash);
  }, [api]);

  const go = (id: string | null) => {
    window.location.hash = id ? `email=${id}` : "";
    setOpen(id);
  };

  if (error) return <p className="et-alert et-alert-error">{t.failed}</p>;
  if (!catalog) return <p className="et-muted">{t.loading}</p>;
  return (
    <div className="et-root">
      {open ? (
        <Editor
          key={open}
          api={api}
          apiBase={apiBase}
          catalog={catalog}
          id={open === "new" ? null : open}
          t={t}
          go={go}
        />
      ) : (
        <List api={api} catalog={catalog} t={t} go={go} />
      )}
    </div>
  );
}

function List({
  api,
  catalog,
  t,
  go,
}: {
  api: ReturnType<typeof useApi>;
  catalog: CatalogInfo;
  t: Copy;
  go: (id: string | null) => void;
}) {
  const [items, setItems] = useState<TemplateSummary[] | null>(null);
  const [archived, setArchived] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    // only the answer for the filter now shown counts: a slower one for the old filter is dropped
    let current = true;
    api<TemplateSummary[]>(`/templates${archived ? "?archived=1" : ""}`).then(
      (list) => current && setItems(list),
      () => current && setError(true),
    );
    return () => {
      current = false;
    };
  }, [api, archived]);

  const groups = useMemo(() => {
    const out = new Map<string, TemplateSummary[]>();
    for (const i of items ?? []) {
      if (!i.systemKey) continue;
      const g = i.group ?? "";
      out.set(g, [...(out.get(g) ?? []), i]);
    }
    return [...out.entries()];
  }, [items]);
  const own = (items ?? []).filter((i) => !i.systemKey);

  const row = (i: TemplateSummary) => (
    <li key={i.id} className="et-row">
      <a
        href={`#email=${i.id}`}
        className="et-row-link"
        onClick={(e) => {
          e.preventDefault();
          go(i.id);
        }}
      >
        <span className="et-row-name">{i.name}</span>
        <span className="et-row-subject">{i.subject}</span>
      </a>
      <span className="et-row-meta">
        {!i.systemKey && <span className="et-badge">{t.categories[i.category as keyof Copy["categories"]]}</span>}
        <span className={`et-badge ${i.archived ? "et-badge-muted" : i.enabled ? "et-badge-on" : "et-badge-off"}`}>
          {i.archived ? t.archived : i.enabled ? t.on : t.off}
        </span>
      </span>
    </li>
  );

  return (
    <section className="et-list">
      <header className="et-header">
        <div>
          <h1 className="et-title">{t.title}</h1>
          <p className="et-muted">{t.intro}</p>
        </div>
        <button type="button" className="et-button et-button-primary" onClick={() => go("new")}>
          {t.newEmail}
        </button>
      </header>
      {error && <p className="et-alert et-alert-error">{t.failed}</p>}
      {!items && !error && <p className="et-muted">{t.loading}</p>}
      {items && groups.length > 0 && (
        <section className="et-section">
          <h2 className="et-subtitle">{t.automatic}</h2>
          {groups.map(([g, list]) => (
            <div key={g} className="et-group">
              {groups.length > 1 && g && <h3 className="et-group-title">{g}</h3>}
              <ul className="et-rows">{list.map(row)}</ul>
            </div>
          ))}
        </section>
      )}
      {items && (
        <section className="et-section">
          <div className="et-section-head">
            <h2 className="et-subtitle">{t.own}</h2>
            <label className="et-check">
              <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} />{" "}
              {t.showArchived}
            </label>
          </div>
          {own.length === 0 ? <p className="et-muted">{t.none}</p> : <ul className="et-rows">{own.map(row)}</ul>}
        </section>
      )}
      <p className="et-muted et-small">
        {catalog.appName} · {catalog.locales.map((l) => LOCALE_NAMES[l] ?? l).join(", ")}
      </p>
    </section>
  );
}

function Field({
  label,
  issue,
  t,
  children,
  hint,
}: {
  label: string;
  issue?: string;
  t: Copy;
  children: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <label className={`et-field${issue ? " et-field-invalid" : ""}`}>
      <span className="et-label">{label}</span>
      {children}
      {hint && <span className="et-hint">{hint}</span>}
      {issue && <span className="et-issue">{t.issues[issue] ?? issue}</span>}
    </label>
  );
}

function Editor({
  api,
  apiBase,
  catalog,
  id,
  t,
  go,
}: {
  api: ReturnType<typeof useApi>;
  apiBase: string;
  catalog: CatalogInfo;
  id: string | null;
  t: Copy;
  go: (id: string | null) => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [images, setImages] = useState<EmailImageSummary[]>([]);
  const [tab, setTab] = useState(catalog.locales[0]!);
  const [issues, setIssues] = useState<readonly EmailIssue[]>([]);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "stale" | "failed" | "invalid">("idle");
  const [confirming, setConfirming] = useState(false);
  const [preview, setPreview] = useState<RenderedEmail | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const load = useCallback(async () => {
    setStatus("idle");
    setIssues([]);
    const imgs = await api<EmailImageSummary[]>("/images").catch(() => []);
    setImages(imgs);
    if (!id) {
      const texts: Record<string, EmailLocaleText> = {};
      for (const l of catalog.locales) texts[l] = emptyText();
      setDraft({
        id: null,
        systemKey: null,
        category: "service",
        name: "",
        enabled: true,
        texts,
        look: { tone: "none", logoMode: catalog.hasDefaultLogo ? "default" : "none", logoImageId: null, logoSize: 48 },
        rev: 0,
        system: null,
      });
      return;
    }
    try {
      const v = await api<TemplateView>(`/templates/${id}`);
      setDraft({
        id: v.id,
        systemKey: v.systemKey,
        category: v.category,
        name: v.name,
        enabled: v.enabled,
        texts: v.texts,
        look: v.look,
        rev: v.rev,
        system: v.system,
      });
    } catch {
      setLoadFailed(true);
    }
  }, [api, catalog, id]);
  useEffect(() => {
    void load();
  }, [load]);

  // the mail as the reader gets it, in the open tab's language, a moment after the last keystroke
  const previewKey = draft ? JSON.stringify([draft.texts, draft.look, draft.category, tab]) : "";
  const seq = useRef(0);
  // changes since the editor opened: a save only reads "Saved" if nothing was typed while it was on its way
  const edits = useRef(0);
  const [uploading, setUploading] = useState(false);
  useEffect(() => {
    if (!draft) return;
    const n = ++seq.current;
    const timer = setTimeout(() => {
      api<RenderedEmail>("/preview", {
        method: "POST",
        body: JSON.stringify({
          category: draft.category,
          systemKey: draft.systemKey,
          texts: draft.texts,
          look: draft.look,
          locale: tab,
        }),
      }).then(
        (r) => n === seq.current && setPreview(r),
        () => {},
      );
    }, 400);
    return () => clearTimeout(timer);
  }, [previewKey]);

  if (loadFailed) return <p className="et-alert et-alert-error">{t.failed}</p>;
  if (!draft) return <p className="et-muted">{t.loading}</p>;

  const issueAt = (path: string) => issues.find((i) => i.path === path)?.code;
  const tabHasIssue = (l: string) => issues.some((i) => i.path.endsWith(`.${l}`));
  const set = (patch: Partial<Draft>) => {
    edits.current += 1;
    setDraft({ ...draft, ...patch });
    if (status === "saved") setStatus("idle");
  };
  const setText = (field: keyof EmailLocaleText, value: string) =>
    set({ texts: { ...draft.texts, [tab]: { ...(draft.texts[tab] ?? emptyText()), [field]: value } } });
  const setLook = (patch: Partial<TemplateLook>) => set({ look: { ...draft.look, ...patch } });
  const text = draft.texts[tab] ?? emptyText();
  const canSwitchOff = draft.system ? draft.system.canSwitchOff : true;

  const save = async () => {
    const editsAtStart = edits.current;
    setStatus("saving");
    setIssues([]);
    try {
      const body = JSON.stringify({
        category: draft.category,
        name: draft.name,
        enabled: draft.enabled,
        texts: draft.texts,
        look: draft.look,
        expectedRev: draft.rev,
      });
      const r = await api<{ id: string; rev: number }>(draft.id ? `/templates/${draft.id}` : "/templates", {
        method: draft.id ? "PUT" : "POST",
        body,
      });
      setStatus(edits.current === editsAtStart ? "saved" : "idle");
      if (!draft.id) go(r.id);
      // only the new revision: words typed while the save was on its way stay in the draft
      else setDraft((d) => (d ? { ...d, rev: r.rev } : d));
    } catch (err) {
      if (err instanceof ApiError && err.code === "invalid") {
        setIssues(err.issues);
        setStatus("invalid");
        const first = err.issues.find((i) => i.path.includes("."));
        const l = first?.path.split(".")[1];
        if (l && catalog.locales.includes(l)) setTab(l);
      } else setStatus(err instanceof ApiError && err.code === "stale" ? "stale" : "failed");
    }
  };

  const archive = async () => {
    try {
      await api(`/templates/${draft.id}/archive`, { method: "POST", body: "{}" });
      go(null);
    } catch {
      setConfirming(false);
      setStatus("failed");
    }
  };

  const upload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const form = new FormData();
    form.set("file", file);
    setUploading(true);
    try {
      const img = await api<EmailImageSummary>("/images", { method: "POST", body: form });
      edits.current += 1;
      setImages((list) => [img, ...list.filter((i) => i.id !== img.id)]);
      // onto the draft as it is now, not as it was when the upload started
      setDraft((d) => (d ? { ...d, look: { ...d.look, logoMode: "custom", logoImageId: img.id } } : d));
      setStatus((st) => (st === "saved" ? "idle" : st));
    } catch {
      setStatus("failed");
    } finally {
      setUploading(false);
    }
  };

  const variables = draft.system?.variables ?? ["name"];
  const fallbackName = LOCALE_NAMES[catalog.fallbackLocale] ?? catalog.fallbackLocale;

  return (
    <section className="et-editor">
      <header className="et-header">
        <a
          href="#"
          className="et-back"
          onClick={(e) => {
            e.preventDefault();
            go(null);
          }}
        >
          ← {t.back}
        </a>
        <h1 className="et-title">{draft.name || t.newEmail}</h1>
      </header>

      <div className="et-editor-grid">
        <form
          className="et-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {status === "invalid" && <p className="et-alert et-alert-error">{t.fix}</p>}
          {status === "failed" && <p className="et-alert et-alert-error">{t.failed}</p>}
          {status === "stale" && (
            <p className="et-alert et-alert-error">
              {t.stale}{" "}
              <button type="button" className="et-button" onClick={() => void load()}>
                {t.reload}
              </button>
            </p>
          )}
          {status === "saved" && <p className="et-alert et-alert-ok">{t.saved}</p>}

          <fieldset className="et-fieldset" disabled={status === "saving" && !draft.id}>
            <legend className="et-legend">{t.about}</legend>
            <Field label={t.name} issue={issueAt("name")} t={t}>
              <input
                className="et-input"
                value={draft.name}
                maxLength={catalog.limits.name}
                onChange={(e) => set({ name: e.target.value })}
                required
              />
            </Field>
            {draft.systemKey ? (
              <p className="et-muted">
                <strong>{t.when}:</strong> {draft.system?.when}
              </p>
            ) : (
              <Field label={t.category} issue={issueAt("category")} t={t}>
                <select className="et-input" value={draft.category} onChange={(e) => set({ category: e.target.value })}>
                  {catalog.categories
                    .filter((c) => c !== "system")
                    .map((c) => (
                      <option key={c} value={c}>
                        {t.categories[c as keyof Copy["categories"]] ?? c}
                      </option>
                    ))}
                </select>
              </Field>
            )}
            {canSwitchOff ? (
              <label className="et-check">
                <input type="checkbox" checked={draft.enabled} onChange={(e) => set({ enabled: e.target.checked })} />{" "}
                {t.enabled}
              </label>
            ) : (
              <p className="et-muted">{t.alwaysOn}</p>
            )}
            <div className="et-values">
              <span className="et-label">{t.values}</span>
              <ul className="et-chips">
                {variables.map((v) => (
                  <li key={v} className="et-chip" title={catalog.variables[v]?.description ?? ""}>
                    <code>{`{{${v}}}`}</code>
                    {draft.system?.required.includes(v) ? " *" : ""}
                  </li>
                ))}
              </ul>
            </div>
          </fieldset>

          <fieldset className="et-fieldset" disabled={status === "saving" && !draft.id}>
            <legend className="et-legend">{t.look}</legend>
            <Field label={t.tone} t={t}>
              <select
                className="et-input"
                value={draft.look.tone}
                onChange={(e) => setLook({ tone: e.target.value as TemplateLook["tone"] })}
              >
                {catalog.tones.map((x) => (
                  <option key={x} value={x}>
                    {t.tones[x as keyof Copy["tones"]] ?? x}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t.logo} issue={issueAt("logoImageId")} t={t}>
              <select
                className="et-input"
                value={
                  draft.look.logoMode === "custom" ? `custom:${draft.look.logoImageId ?? ""}` : draft.look.logoMode
                }
                onChange={(e) => {
                  const v = e.target.value;
                  if (v.startsWith("custom:")) setLook({ logoMode: "custom", logoImageId: v.slice(7) || null });
                  else setLook({ logoMode: v as TemplateLook["logoMode"], logoImageId: null });
                }}
              >
                {catalog.hasDefaultLogo && <option value="default">{t.logoModes.default}</option>}
                {images.map((i) => (
                  <option key={i.id} value={`custom:${i.id}`}>
                    {t.logoModes.custom}: {i.filename}
                  </option>
                ))}
                <option value="none">{t.logoModes.none}</option>
              </select>
            </Field>
            <label className="et-field">
              <span className="et-label">{t.upload}</span>
              <input
                className="et-file"
                type="file"
                accept="image/png,image/jpeg,image/gif"
                disabled={uploading}
                onChange={upload}
              />
            </label>
            {draft.look.logoMode !== "none" && (
              <Field label={`${t.logoSize}: ${draft.look.logoSize}px`} t={t}>
                <input
                  type="range"
                  min={catalog.logoSize.min}
                  max={catalog.logoSize.max}
                  step={catalog.logoSize.step}
                  value={draft.look.logoSize}
                  onChange={(e) => setLook({ logoSize: Number(e.target.value) })}
                />
              </Field>
            )}
            {draft.look.logoMode === "custom" && draft.look.logoImageId && (
              <img
                className="et-logo-thumb"
                alt=""
                src={`${trimSlashes(apiBase)}/images/${draft.look.logoImageId}`}
                height={draft.look.logoSize}
              />
            )}
          </fieldset>

          <fieldset className="et-fieldset" disabled={status === "saving" && !draft.id}>
            <legend className="et-legend">{t.words}</legend>
            <div role="tablist" className="et-tabs">
              {catalog.locales.map((l) => (
                <button
                  key={l}
                  type="button"
                  role="tab"
                  aria-selected={tab === l}
                  className={`et-tab${tab === l ? " et-tab-active" : ""}${tabHasIssue(l) ? " et-tab-invalid" : ""}`}
                  onClick={() => setTab(l)}
                >
                  {LOCALE_NAMES[l] ?? l}
                </button>
              ))}
            </div>
            <div role="tabpanel" lang={tab} className="et-tabpanel">
              {tab !== catalog.fallbackLocale && <p className="et-hint">{t.fallback(fallbackName)}</p>}
              <Field label={t.subject} issue={issueAt(`subject.${tab}`)} t={t}>
                <input
                  className="et-input"
                  value={text.subject}
                  maxLength={catalog.limits.subject}
                  onChange={(e) => setText("subject", e.target.value)}
                />
              </Field>
              <Field label={t.preheader} issue={issueAt(`preheader.${tab}`)} t={t}>
                <input
                  className="et-input"
                  value={text.preheader}
                  maxLength={catalog.limits.preheader}
                  onChange={(e) => setText("preheader", e.target.value)}
                />
              </Field>
              <Field label={t.heading} issue={issueAt(`heading.${tab}`)} t={t}>
                <input
                  className="et-input"
                  value={text.heading}
                  maxLength={catalog.limits.heading}
                  onChange={(e) => setText("heading", e.target.value)}
                />
              </Field>
              <Field label={t.body} issue={issueAt(`body.${tab}`)} t={t} hint={t.bodyHelp}>
                <textarea
                  className="et-input et-textarea"
                  rows={10}
                  value={text.body}
                  maxLength={catalog.limits.body}
                  onChange={(e) => setText("body", e.target.value)}
                />
              </Field>
              <div className="et-row-fields">
                <Field label={t.buttonText} issue={issueAt(`buttonText.${tab}`)} t={t}>
                  <input
                    className="et-input"
                    value={text.buttonText}
                    maxLength={catalog.limits.buttonText}
                    onChange={(e) => setText("buttonText", e.target.value)}
                  />
                </Field>
                <Field label={t.buttonUrl} issue={issueAt(`buttonUrl.${tab}`)} t={t}>
                  <input
                    className="et-input"
                    value={text.buttonUrl}
                    maxLength={catalog.limits.buttonUrl}
                    placeholder="https://…"
                    onChange={(e) => setText("buttonUrl", e.target.value)}
                  />
                </Field>
              </div>
            </div>
          </fieldset>

          <div className="et-actions">
            <button type="submit" className="et-button et-button-primary" disabled={status === "saving" || uploading}>
              {status === "saving" ? t.saving : t.save}
            </button>
            {draft.id && !draft.systemKey && !confirming && (
              <button type="button" className="et-button et-button-danger" onClick={() => setConfirming(true)}>
                {t.archive}
              </button>
            )}
          </div>
          {confirming && (
            <div role="alertdialog" aria-modal="false" className="et-confirm">
              <p>{t.archiveConfirm}</p>
              <div className="et-actions">
                <button type="button" className="et-button et-button-danger" onClick={() => void archive()}>
                  {t.confirm}
                </button>
                <button type="button" className="et-button" onClick={() => setConfirming(false)}>
                  {t.cancel}
                </button>
              </div>
            </div>
          )}
        </form>

        <aside className="et-preview" aria-label={t.preview}>
          <h2 className="et-subtitle">{t.preview}</h2>
          {preview && (
            <>
              <p className="et-preview-subject">
                <strong>{preview.subject}</strong> <span className="et-muted">{preview.preheader}</span>
              </p>
              {/* sandbox="": no script, no same-origin access; the mail is static HTML */}
              <iframe className="et-preview-frame" title={t.preview} sandbox="" srcDoc={preview.html} />
            </>
          )}
        </aside>
      </div>
    </section>
  );
}
