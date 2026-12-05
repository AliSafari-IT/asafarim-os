/**
 * The QA strip: a slim bar fixed along the bottom of every page of a non-production copy of an app, so nobody
 * mistakes it for the live site, with a link to production.
 *
 * It is server-rendered (no hooks, no client script) and carries its own styles, so an app needs no CSS import and
 * no build change: render `<EnvironmentBanner {...banner} />` at the end of <body> when `environmentBanner()` returns
 * something. Production renders nothing, because production never sets ASAFARIM_ENVIRONMENT.
 *
 * While the strip shows, `:root` gets `--asafarim-env-banner-height` and <body> gets that much bottom padding, so the
 * strip never covers the end of a page. Anything else fixed to the bottom edge (a toast stack, a scroll button) or a
 * full-height layout can add `var(--asafarim-env-banner-height, 0px)`; it is undefined (0) everywhere else.
 */

/** The non-production environments the strip knows. Any other value (production included) shows nothing. */
export type BannerEnvironment = "qa" | "staging";

export interface EnvironmentBannerProps {
  environment: BannerEnvironment;
  /** The product's name as people know it: "ASafariM Knowledge", "Testora". */
  appName: string;
  /** The live site, `https://…`. Without one the strip still shows, with no link. */
  productionUrl?: string;
}

/** What the deployment says about itself: the env variables the strip reads. */
export interface BannerEnv {
  /** `qa` or `staging` on a non-production copy; unset (or `production`) on the live site. */
  ASAFARIM_ENVIRONMENT?: string;
  /** The live site's address, linked from the strip. */
  ASAFARIM_PRODUCTION_URL?: string;
  [key: string]: string | undefined;
}

const ENVIRONMENTS: readonly BannerEnvironment[] = ["qa", "staging"];

/** The props for `<EnvironmentBanner>` from the deployment's env, or null where it must not show. */
export function environmentBanner(
  env: BannerEnv,
  options: {
    appName: string;
    /** This deployment's own public origin: if it is the production address, nothing shows. */
    publicOrigin?: string;
    /** The live site when ASAFARIM_PRODUCTION_URL is unset (an app that knows its own primary domain). */
    productionUrl?: string;
  },
): EnvironmentBannerProps | null {
  const environment = env.ASAFARIM_ENVIRONMENT?.trim().toLowerCase();
  if (!environment || !(ENVIRONMENTS as readonly string[]).includes(environment)) return null;
  const productionUrl = httpsUrl(env.ASAFARIM_PRODUCTION_URL) ?? httpsUrl(options.productionUrl);
  // A copy of production's env file on production itself must not label the live site as QA.
  const here = httpsUrl(options.publicOrigin);
  if (productionUrl && here && new URL(productionUrl).host === new URL(here).host) return null;
  return {
    environment: environment as BannerEnvironment,
    appName: options.appName,
    ...(productionUrl ? { productionUrl } : {}),
  };
}

/** `value` as a normalized https URL, or undefined for anything else (http, javascript:, garbage). */
function httpsUrl(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** "https://testora.cloud/" → "testora.cloud": what the link says. */
export function displayHost(url: string): string {
  const { host, pathname } = new URL(url);
  return pathname === "/" ? host : `${host}${pathname.replace(/\/$/, "")}`;
}

const LABEL: Record<BannerEnvironment, string> = { qa: "QA", staging: "Staging" };

export function EnvironmentBanner({ environment, appName, productionUrl }: EnvironmentBannerProps) {
  const label = LABEL[environment];
  return (
    <>
      <style>{BANNER_CSS}</style>
      <aside
        className="asafarim-env-banner"
        aria-label={`${label} environment`}
        data-environment={environment}
        data-testid="env-banner"
      >
        <span className="asafarim-env-banner__badge">{label}</span>
        <span className="asafarim-env-banner__text">
          <span className="asafarim-env-banner__long">
            This is the {label} copy of {appName}. Everything here is test data and may be reset.
          </span>
          <span className="asafarim-env-banner__short">Test copy, data may be reset</span>
        </span>
        {productionUrl ? (
          <a className="asafarim-env-banner__link" href={productionUrl}>
            <span className="asafarim-env-banner__long">Use the live site: </span>
            <strong>{displayHost(productionUrl)}</strong>
            <span aria-hidden="true"> →</span>
          </a>
        ) : null}
      </aside>
    </>
  );
}

/**
 * The strip's look. Amber reads as "careful" in light and dark alike, and differs from both the charcoal ASafariM top
 * bar and Testora's dark UI; a caution-tape edge on top makes it unmistakable without shouting.
 */
export const BANNER_CSS = `
:root { --asafarim-env-banner-height: 2.5rem; }
body { padding-bottom: var(--asafarim-env-banner-height); }
.asafarim-env-banner {
  --eb-bg: #fef3c7; --eb-ink: #713f12; --eb-link: #92400e; --eb-badge: #b45309; --eb-badge-ink: #fff;
  --eb-tape-a: #f59e0b; --eb-tape-b: #292524;
  position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483000;
  box-sizing: border-box; height: var(--asafarim-env-banner-height);
  display: flex; align-items: center; gap: 0.75rem;
  padding: 4px max(1rem, env(safe-area-inset-right)) 0 max(1rem, env(safe-area-inset-left));
  background:
    repeating-linear-gradient(-45deg, var(--eb-tape-a) 0 8px, var(--eb-tape-b) 8px 16px) top / 100% 4px no-repeat,
    var(--eb-bg);
  color: var(--eb-ink);
  font: 500 0.8125rem/1.2 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  box-shadow: 0 -2px 12px rgba(0, 0, 0, 0.12);
}
.asafarim-env-banner__badge {
  flex: none; padding: 0.15rem 0.5rem; border-radius: 999px;
  background: var(--eb-badge); color: var(--eb-badge-ink);
  font-weight: 700; font-size: 0.6875rem; letter-spacing: 0.08em; text-transform: uppercase;
}
.asafarim-env-banner__text { flex: 1 1 0; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.asafarim-env-banner__short { display: none; }
.asafarim-env-banner__link {
  flex: 0 1 auto; min-width: 0; max-width: 55%; overflow: hidden; text-overflow: ellipsis;
  color: var(--eb-link); text-decoration: underline; text-underline-offset: 2px; white-space: nowrap;
}
.asafarim-env-banner__link:hover { text-decoration-thickness: 2px; }
.asafarim-env-banner__link:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; border-radius: 2px; }
[data-theme="dark"] .asafarim-env-banner, .dark .asafarim-env-banner {
  --eb-bg: #2b2108; --eb-ink: #fde68a; --eb-link: #fcd34d; --eb-badge: #f59e0b; --eb-badge-ink: #1c1917;
  --eb-tape-b: #1c1917;
  box-shadow: 0 -2px 12px rgba(0, 0, 0, 0.5);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]):not(.light) .asafarim-env-banner {
    --eb-bg: #2b2108; --eb-ink: #fde68a; --eb-link: #fcd34d; --eb-badge: #f59e0b; --eb-badge-ink: #1c1917;
    --eb-tape-b: #1c1917;
    box-shadow: 0 -2px 12px rgba(0, 0, 0, 0.5);
  }
}
@media (max-width: 640px) {
  .asafarim-env-banner { gap: 0.5rem; }
  .asafarim-env-banner__long { display: none; }
  .asafarim-env-banner__short { display: inline; }
}
@media (forced-colors: active) {
  .asafarim-env-banner { border-top: 2px solid CanvasText; }
}
@media print {
  :root { --asafarim-env-banner-height: 0px; }
  .asafarim-env-banner { display: none; }
}
`;
