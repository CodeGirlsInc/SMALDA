import React from "react";
import { render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import messages from "@/messages/en.json";
import DocumentDetailPage from "@/app/[locale]/(protected)/documents/[id]/page";
import { request } from "@/lib/api-client";

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "doc-123" }),
}));

jest.mock("@/i18n/navigation", () => ({
  Link: ({
    children,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a>,
  useRouter: () => ({ push: jest.fn() }),
}));

jest.mock("@/hooks/useDocumentStatusSocket", () => ({
  useDocumentStatusSocket: jest.fn(),
}));

jest.mock("@/lib/api-client", () => ({
  ApiError: class ApiError extends Error {
    status = 500;
  },
  request: jest.fn(),
}));

const mockRequest = jest.mocked(request);

function renderPage() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <DocumentDetailPage />
    </NextIntlClientProvider>,
  );
}

describe("DocumentDetailPage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("normalizes a lowercase API status on initial load and shows Verify", async () => {
    mockRequest
      .mockResolvedValueOnce({
        id: "doc-123",
        title: "Land Title",
        fileHash: "a".repeat(64),
        status: "analyzed",
        uploadedAt: "2026-07-28T00:00:00.000Z",
        updatedAt: "2026-07-28T00:00:00.000Z",
        latitude: null,
        longitude: null,
      })
      .mockResolvedValueOnce(null);

    renderPage();

    expect(
      await screen.findByRole("button", { name: "Verify on Stellar" }),
    ).toBeInTheDocument();

    const timeline = screen.getByRole("list", {
      name: "Document status timeline",
    });
    const activeStep = within(timeline).getByText("Analyzed").closest("li");
    expect(activeStep?.querySelector('[aria-current="step"]')).toBeInTheDocument();
  });
});
