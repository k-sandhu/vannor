/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Gateway API origin for the dev proxy (vite.config.ts). */
  readonly VITE_GATEWAY_URL?: string;
  /** Keycloak realm/server config (auth.ts, Integration page). */
  readonly VITE_AUTH_ENABLED?: string;
  readonly VITE_KEYCLOAK_URL?: string;
  readonly VITE_KEYCLOAK_REALM?: string;
  readonly VITE_KEYCLOAK_CLIENT?: string;
  /** Base URL of the self-hosted Metabase for the Executive BI link-out
   *  (pages/BI.tsx, issue #34). DEV ONLY default http://localhost:3000. */
  readonly VITE_METABASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
