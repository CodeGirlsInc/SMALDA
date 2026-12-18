import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import messages from "@/messages/en.json";
import DisputeDetailPage from "@/app/[locale]/(protected)/disputes/[id]/page";
import { request } from "@/lib/api-client";

const mockPush = jest.fn();
const mockToast = jest.fn();

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "dispute-1" }),
}));

jest.mock("@/i18n/navigation", () => ({
  Link: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props}>{children}</a>
  ),
  useRouter: () => ({ push: mockPush }),
}));

jest.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

jest.mock("@/lib/api-client", () => ({
  ApiError: class ApiError extends Error {
    status = 500;
    kind = "unknown";
  },
  request: jest.fn(),
}));

const mockRequest = jest.mocked(request);
const originalConfirm = window.confirm;

function renderPage() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <DisputeDetailPage />
    </NextIntlClientProvider>,
  );
}

function dispute(status: string, filedBy = "filer-1") {
  return {
    id: "dispute-1",
    documentId: "document-1",
    description: "The document information is incorrect.",
    reason: null,
    status,
    filedBy,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function mockDispute(status: string, currentUser: { id: string; role: string }) {
  mockRequest.mockImplementation((input) => {
    const url = String(input);
    if (url.includes("/auth/me")) return Promise.resolve(currentUser);
    return Promise.resolve(dispute(status));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  window.confirm = jest.fn(() => true);
});

afterEach(() => {
  cleanup();
  window.confirm = originalConfirm;
});

describe("DisputeDetailPage", () => {
  it("allows the filer to withdraw an open dispute after confirmation", async () => {
    mockRequest.mockImplementation((input, options) => {
      const url = String(input);
      if (url.includes("/auth/me")) {
        return Promise.resolve({ id: "filer-1", role: "user" });
      }
      if (options?.method === "DELETE") return Promise.resolve({});
      return Promise.resolve(dispute("open"));
    });

    renderPage();
    const withdrawButton = await screen.findByRole("button", {
      name: "Withdraw Dispute",
    });
    fireEvent.click(withdrawButton);

    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith(
        expect.stringContaining("/disputes/dispute-1"),
        { method: "DELETE" },
      );
    });
    expect(window.confirm).toHaveBeenCalled();
    expect(mockPush).toHaveBeenCalledWith("/disputes");
  });

  it("hides withdrawal from users who did not file an open dispute", async () => {
    mockDispute("open", { id: "another-user", role: "user" });

    renderPage();

    await screen.findByText("Reason for Dispute");
    expect(
      screen.queryByRole("button", { name: "Withdraw Dispute" }),
    ).not.toBeInTheDocument();
  });

  it("hides withdrawal for a filer once the dispute is no longer open", async () => {
    mockDispute("resolved", { id: "filer-1", role: "user" });

    renderPage();

    await screen.findByText("Reason for Dispute");
    expect(
      screen.queryByRole("button", { name: "Withdraw Dispute" }),
    ).not.toBeInTheDocument();
  });

  it("sends the selected resolution separately from the free-text note", async () => {
    mockDispute("open", { id: "admin-1", role: "admin" });

    renderPage();

    fireEvent.change(await screen.findByLabelText("Update Status"), {
      target: { value: "resolved" },
    });
    fireEvent.change(await screen.findByLabelText("Resolution"), {
      target: { value: "UPHELD" },
    });
    fireEvent.change(screen.getByLabelText("Resolution Notes"), {
      target: { value: "The document was verified." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith(
        expect.stringContaining("/disputes/dispute-1/status"),
        {
          method: "PATCH",
          body: {
            status: "resolved",
            resolution: "UPHELD",
            resolutionNote: "The document was verified.",
          },
        },
      );
    });
  });

  it("omits empty resolution and note fields from admin updates", async () => {
    mockDispute("open", { id: "admin-1", role: "admin" });

    renderPage();

    await screen.findByLabelText("Resolution Notes");
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));

    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledWith(
        expect.stringContaining("/disputes/dispute-1/status"),
        { method: "PATCH", body: { status: "open" } },
      );
    });
  });
});
