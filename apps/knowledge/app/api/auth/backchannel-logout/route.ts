/**
 * OIDC back-channel logout (P2b, AUTH-P2-R01 § 3): identity POSTs a signed `logout_token` here when an ASafariM
 * session ends. The shared handler validates it and revokes the matching Knowledge session in the same store the
 * app's sessions use, before answering 200. No browser session or CSRF token: the request is signed by identity.
 *
 * Statuses (no reason in any body, `Cache-Control: no-store`): 200 applied; 400 invalid, replayed or no single token;
 * 405 any other method; 413 a body over 16 KiB; 429 refused by a budget; 503 identity's keys or the store unavailable.
 *
 * Registered with identity only by the owner (`backchannel_logout_uri` in the production clients file); until then
 * this route is not known to be called in production, and `revalidateMs` stays 1.
 */
import { backchannelLogout } from "@/lib/auth";

export const POST = backchannelLogout;
// Every other method answers the handler's own 405 (with `Allow: POST` and `no-store`), not Next's default.
export const GET = backchannelLogout;
export const PUT = backchannelLogout;
export const PATCH = backchannelLogout;
export const DELETE = backchannelLogout;
