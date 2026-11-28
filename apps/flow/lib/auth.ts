import { endSessionUrl, visitorOrigin } from "@asafarim/app-sdk";
import { headers } from "next/headers";
import { asafarimCentralAuthConfig, centralAuth } from "@asafarim/app-sdk/central-auth";
/** Sign-in through core/identity (Auth.js generic OIDC, via @asafarim/app-sdk). */
import NextAuth from "next-auth";

const issuer = process.env.OIDC_ISSUER ?? "http://localhost:4010";

const nextAuth = NextAuth(
  asafarimCentralAuthConfig({
    origin: "https://flow.asafarim.site",
    issuer,
    clientId: process.env.ASAFARIM_APP_ID ?? "flow",
    clientSecret: process.env.OIDC_CLIENT_SECRET || undefined,
    secret: process.env.AUTH_SECRET,
  }),
);

export const { handlers, signIn, signOut } = nextAuth;
export const auth = centralAuth(() => nextAuth.auth());

export async function endSessionHref(): Promise<string> {
  const origin = visitorOrigin(await headers());
  return endSessionUrl({
    issuer,
    clientId: process.env.ASAFARIM_APP_ID ?? "flow",
    postLogoutRedirectUri: origin ? `${origin}/` : null,
  });
}
