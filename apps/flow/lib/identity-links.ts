/**
 * Links into Identity for the person in the browser. OIDC_ISSUER is Identity's public origin (sign-out sends the
 * browser there too), and the client id is the one Flow signs in as.
 */
const issuer = () => (process.env.OIDC_ISSUER ?? "http://localhost:4010").replace(/\/+$/, "");
const clientId = () => process.env.ASAFARIM_APP_ID ?? "flow";

/** The person's ASafariM account. */
export const accountHref = (): string => `${issuer()}/account`;

/** Identity's request form, opened with Flow ticked: the person adds a note and an administrator decides. */
export const askForAccessHref = (): string => `${issuer()}/account?ask=${encodeURIComponent(clientId())}#ask`;
