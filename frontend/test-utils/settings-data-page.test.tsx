import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import SettingsDataPage from "@/app/[locale]/(protected)/settings/data/page";

const mockRequest = jest.fn();
const mockRequestBlob = jest.fn();
const mockClearSession = jest.fn();

jest.mock("@/lib/api-client", () => ({
  clearSession: (...args: unknown[]) => mockClearSession(...args),
  request: (...args: unknown[]) => mockRequest(...args),
  requestBlob: (...args: unknown[]) => mockRequestBlob(...args),
}));

describe("SettingsDataPage", () => {
  const originalLocation = window.location;

  beforeEach(() => {
    mockRequest.mockReset();
    mockRequestBlob.mockReset();
    mockClearSession.mockReset();
    mockClearSession.mockReturnValue({ ok: true, value: undefined });
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, href: "http://localhost/" },
    });
  });

  afterAll(() => {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: originalLocation,
    });
  });

  it("erases data with password confirmation and signs out", async () => {
    mockRequest.mockResolvedValue(undefined);
    render(<SettingsDataPage />);

    expect(screen.getByText(/Access logs are retained/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Erase my data…" }));
    fireEvent.change(screen.getByLabelText(/Type DELETE to confirm/), {
      target: { value: "DELETE" },
    });
    fireEvent.change(screen.getByLabelText("Current password"), {
      target: { value: "correct horse battery staple" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Erase my data" }));

    await waitFor(() =>
      expect(mockRequest).toHaveBeenCalledWith(
        expect.stringContaining("/users/me/data"),
        {
          method: "DELETE",
          body: { password: "correct horse battery staple" },
        },
      ),
    );
    expect(mockClearSession).toHaveBeenCalledWith({ revoke: false });
    expect(window.location.href).toBe("/login");
  });
});
