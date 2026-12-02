/** Helpers for `hooks.refreshAuthorization` (#443). No dependencies. */
import type { ProviderClaims } from "./types.js";

const MAX_ROLES = 256;
const MAX_ROLE_LENGTH = 200;

/**
 * A role list claim, or `[]` (no privilege) when it is missing or malformed. Malformed means not an array, an element that
 * is not a non-empty string, an over-long element, or too many elements: the whole claim is then refused, never filtered,
 * so a damaged answer can't keep a subset of privileges.
 */
export function rolesClaim(claims: ProviderClaims, name = "roles"): string[] {
  const value = claims[name];
  if (!Array.isArray(value) || value.length > MAX_ROLES) return [];
  for (const r of value) if (typeof r !== "string" || r.length === 0 || r.length > MAX_ROLE_LENGTH) return [];
  return [...new Set(value as string[])];
}
