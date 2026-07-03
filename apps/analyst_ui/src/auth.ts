import Keycloak from "keycloak-js";

// Auth can be disabled for local dev without Keycloak (keep in sync with the
// gateway's AUTH_ENABLED). Default ON for the real end-to-end flow.
export const authEnabled =
  (import.meta.env.VITE_AUTH_ENABLED ?? "true") !== "false";

const keycloak = new Keycloak({
  url: import.meta.env.VITE_KEYCLOAK_URL || "http://localhost:8081",
  realm: import.meta.env.VITE_KEYCLOAK_REALM || "aml-demo",
  clientId: import.meta.env.VITE_KEYCLOAK_CLIENT || "analyst-ui",
});

/** Redirects to Keycloak if not logged in. Returns true once authenticated. */
export async function initAuth(): Promise<boolean> {
  if (!authEnabled) return true;
  return keycloak.init({
    onLoad: "login-required",
    pkceMethod: "S256",
    checkLoginIframe: false,
  });
}

export function username(): string {
  if (!authEnabled) return "dev";
  return (keycloak.tokenParsed?.preferred_username as string) ?? "user";
}

export function roles(): string[] {
  // Mirror the gateway's permissive dev stub (auth.py _DEV_USER) so role-gated
  // screens — incl. the admin console — are reachable when running without Keycloak.
  if (!authEnabled) return ["analyst_l1", "manager_l2", "auditor", "admin"];
  return (keycloak.tokenParsed?.realm_access?.roles as string[]) ?? [];
}

export function logout(): void {
  if (authEnabled) keycloak.logout();
}

export class AuthRefreshError extends Error {
  constructor() {
    super("Session expired; redirecting to login");
    this.name = "AuthRefreshError";
  }
}

/** Returns a non-expired access token, refreshing if needed. */
export async function freshToken(): Promise<string | undefined> {
  if (!authEnabled) return undefined;
  try {
    await keycloak.updateToken(30);
  } catch {
    void keycloak.login().catch(() => undefined);
    throw new AuthRefreshError();
  }
  return keycloak.token;
}

export default keycloak;
