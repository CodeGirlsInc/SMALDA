import {
  hasStoredSession,
  resolvePostLoginPath,
  storeSession,
} from "./auth-session";
import { getAccessToken, setAccessToken } from "./session";

const store: Record<string, string> = {};
const localStorageMock = {
  getItem: jest.fn((key: string) => store[key] ?? null),
  setItem: jest.fn((key: string, value: string) => {
    store[key] = value;
  }),
  removeItem: jest.fn((key: string) => {
    delete store[key];
  }),
  clear: jest.fn(() => {
    Object.keys(store).forEach((key) => delete store[key]);
  }),
  get length() {
    return Object.keys(store).length;
  },
  key: jest.fn((index: number) => Object.keys(store)[index] ?? null),
};

function createJwt(): string {
  const payload = btoa(JSON.stringify({ sub: "user-1" }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return `header.${payload}.signature`;
}

beforeEach(() => {
  Object.keys(store).forEach((key) => delete store[key]);
  setAccessToken("");
  Object.defineProperty(window, "localStorage", {
    value: localStorageMock,
    configurable: true,
  });
});

describe("auth-session", () => {
  it("keeps the access token in memory and clears legacy persisted tokens", () => {
    store["auth-token"] = "old-access-token";
    store["refresh-token"] = "old-refresh-token";
    const accessToken = createJwt();

    expect(
      storeSession({
        access_token: accessToken,
        refresh_token: createJwt(),
      }),
    ).toEqual({ ok: true, value: undefined });
    expect(getAccessToken()).toBe(accessToken);
    expect(hasStoredSession()).toBe(true);
    expect(store).toEqual({});
    expect(localStorageMock.setItem).not.toHaveBeenCalled();
  });

  it("rejects a response without an access token", () => {
    expect(storeSession({ access_token: "" })).toEqual({
      ok: false,
      error: { code: "unauthenticated" },
    });
    expect(getAccessToken()).toBeNull();
  });

  it("strips the active locale before locale-aware navigation", () => {
    expect(resolvePostLoginPath("/fr/settings/security")).toBe(
      "/settings/security",
    );
    expect(resolvePostLoginPath("/fr?next=1")).toBe("/?next=1");
    expect(resolvePostLoginPath("//evil.example")).toBe("/");
    expect(resolvePostLoginPath("/\\evil.example")).toBe("/");
    expect(resolvePostLoginPath(null)).toBe("/");
  });
});
