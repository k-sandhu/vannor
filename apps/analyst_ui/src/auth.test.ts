import { beforeEach, describe, expect, it, vi } from "vitest";

function keycloakMock(overrides: Partial<{
  token: string;
  updateToken: ReturnType<typeof vi.fn>;
  login: ReturnType<typeof vi.fn>;
}> = {}) {
  return {
    token: overrides.token ?? "tok-123",
    tokenParsed: {},
    init: vi.fn(),
    logout: vi.fn(),
    updateToken: overrides.updateToken ?? vi.fn(async () => true),
    login: overrides.login ?? vi.fn(async () => undefined),
  };
}

async function loadApiWithKeycloak(
  instance: ReturnType<typeof keycloakMock>,
  authEnabled = "true",
) {
  vi.resetModules();
  vi.stubEnv("VITE_AUTH_ENABLED", authEnabled);
  vi.doMock("keycloak-js", () => ({
    // vitest 4's mocker requires a `function`/`class` implementation to be
    // constructable. An arrow function has no [[Construct]], so `new Keycloak()`
    // (auth.ts) threw "() => instance is not a constructor" under vitest 4.
    default: vi.fn(function () {
      return instance;
    }),
  }));
  return import("./api");
}

describe("freshToken API integration", () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("does not fetch with a stale bearer token when Keycloak refresh fails", async () => {
    const keycloak = keycloakMock({
      token: "expired-token",
      updateToken: vi.fn(async () => {
        throw new Error("refresh failed");
      }),
    });
    const api = await loadApiWithKeycloak(keycloak);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ dataset: "all", total: 0, hits: [] }),
      text: async () => "",
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.screen({ name: "X" })).rejects.toThrow(/login/i);

    expect(keycloak.updateToken).toHaveBeenCalledWith(30);
    expect(keycloak.login).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps auth-disabled requests unauthenticated", async () => {
    const keycloak = keycloakMock();
    const api = await loadApiWithKeycloak(keycloak, "false");
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ dataset: "all", total: 0, hits: [] }),
      text: async () => "",
    }));
    vi.stubGlobal("fetch", fetchMock);

    await api.screen({ name: "X" });

    expect(keycloak.updateToken).not.toHaveBeenCalled();
    const [, opts] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((opts.headers as Record<string, string>).Authorization).toBeUndefined();
  });
});
