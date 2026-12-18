import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import SecuritySettingsPage from "@/app/[locale]/(protected)/settings/security/page";

const mockRequest = jest.fn();

jest.mock("@/lib/api-client", () => ({
  ApiError: class ApiError extends Error {},
  clearSession: jest.fn(),
  invalidateRefresh: jest.fn(),
  request: (...args: unknown[]) => mockRequest(...args),
}));

jest.mock("@/lib/api-config", () => ({
  apiUrl: (path: string) => path,
}));

jest.mock("@/i18n/navigation", () => ({
  Link: "a",
}));

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

describe("SecuritySettingsPage", () => {
  beforeEach(() => {
    mockRequest.mockReset();
  });

  it("marks the session the backend reports as current as this device", async () => {
    mockRequest.mockImplementation((path: string) => {
      if (path === "/auth/sessions") {
        return Promise.resolve([
          {
            id: "current-session",
            userAgent: "Current browser",
            ipAddress: "127.0.0.1",
            createdAt: "2026-01-01T00:00:00.000Z",
            lastUsedAt: null,
            current: true,
          },
          {
            id: "other-session",
            userAgent: "Other browser",
            ipAddress: "127.0.0.2",
            createdAt: "2026-01-01T00:00:00.000Z",
            lastUsedAt: null,
            current: false,
          },
        ]);
      }
      return Promise.resolve({});
    });

    render(<SecuritySettingsPage />);

    await waitFor(() =>
      expect(screen.getAllByText("This device")).toHaveLength(1),
    );
    expect(mockRequest).toHaveBeenCalledWith("/auth/sessions");
  });
});
