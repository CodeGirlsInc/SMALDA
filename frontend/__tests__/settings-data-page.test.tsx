import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import SettingsDataPage from "@/app/[locale]/(protected)/settings/data/page";

const mockRequest = jest.fn();
const mockRequestBlob = jest.fn();
const mockLogoutSession = jest.fn();

jest.mock("@/lib/api-client", () => ({
  ApiError: class ApiError extends Error {
    constructor(readonly status: number) {
      super("api error");
    }
  },
  request: (...args: unknown[]) => mockRequest(...args),
  requestBlob: (...args: unknown[]) => mockRequestBlob(...args),
}));

jest.mock("@/lib/session", () => ({
  logoutSession: (...args: unknown[]) => mockLogoutSession(...args),
}));

describe("SettingsDataPage", () => {
  const originalLocation = window.location;

  beforeEach(() => {
    mockRequest.mockReset();
    mockRequestBlob.mockReset();
    mockLogoutSession.mockReset();
    mockLogoutSession.mockResolvedValue(undefined);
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
    await waitFor(() => expect(window.location.href).toBe("/login"));
    expect(mockLogoutSession).toHaveBeenCalledTimes(1);
  });

  it("explains a wrong password and keeps the user signed in", async () => {
    const { ApiError } = jest.requireMock("@/lib/api-client");
    mockRequest.mockRejectedValue(new ApiError(403));
    render(<SettingsDataPage />);

    fireEvent.click(screen.getByRole("button", { name: "Erase my data…" }));
    fireEvent.change(screen.getByLabelText(/Type DELETE to confirm/), {
      target: { value: "DELETE" },
    });
    fireEvent.change(screen.getByLabelText("Current password"), {
      target: { value: "wrong" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Erase my data" }));

    expect(
      await screen.findByText(/Your password is incorrect/),
    ).toBeInTheDocument();
    expect(mockLogoutSession).not.toHaveBeenCalled();
  });
});
