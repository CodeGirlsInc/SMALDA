import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import ApiKeysPage from "@/app/[locale]/(protected)/settings/api-keys/page";

const mockRequest = jest.fn();

jest.mock("@/lib/api-client", () => ({
  ApiError: class ApiError extends Error {
    backendMessage?: string;
  },
  request: (...args: unknown[]) => mockRequest(...args),
}));

describe("ApiKeysPage", () => {
  beforeEach(() => mockRequest.mockReset());

  it("lists keys without rendering hashes or owner ids", async () => {
    mockRequest.mockResolvedValue([
      {
        id: "k1",
        name: "CI key",
        prefix: "smalda_abcdef",
        keyHash: "SECRET-HASH-VALUE",
        userId: "user-123",
        scopes: ["verify"],
        lastUsedAt: null,
        expiresAt: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ]);

    const { container } = render(<ApiKeysPage />);

    await waitFor(() => expect(screen.getByText("CI key")).toBeInTheDocument());
    expect(screen.getByText("smalda_abcdef")).toBeInTheDocument();
    expect(screen.getByText("verify")).toBeInTheDocument();
    expect(screen.getByText("Active")).toBeInTheDocument();
    expect(container.innerHTML).not.toContain("SECRET-HASH-VALUE");
    expect(container.innerHTML).not.toContain("user-123");
    expect(String(mockRequest.mock.calls[0][0])).toContain("/users/me/api-keys");
  });

  it("creates an export-scoped key and sends an optional ISO expiry", async () => {
    mockRequest
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({
        id: "k2",
        name: "Automation",
        prefix: "smalda_123456",
        key: "smalda_secret",
        scopes: ["export"],
        expiresAt: "2030-01-02T23:59:59.999Z",
        createdAt: "2026-01-01T00:00:00.000Z",
      });

    render(<ApiKeysPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Generate new key" }));

    fireEvent.change(screen.getByLabelText("Key name"), {
      target: { value: "Automation" },
    });
    fireEvent.change(screen.getByLabelText("Expiry date (optional)"), {
      target: { value: "2030-01-02" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Generate" }));

    await waitFor(() =>
      expect(mockRequest).toHaveBeenLastCalledWith(
        expect.stringContaining("/users/me/api-keys"),
        {
          method: "POST",
          body: {
            name: "Automation",
            scopes: ["export"],
            expiresAt: "2030-01-02T23:59:59.999Z",
          },
        },
      ),
    );
    expect(await screen.findByText("Active")).toBeInTheDocument();
  });
});
