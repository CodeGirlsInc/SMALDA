import React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import messages from "@/messages/en.json";
import DisputesPage from "@/app/[locale]/(protected)/disputes/page";
import { request } from "@/lib/api-client";

jest.mock("@/i18n/navigation", () => ({
  Link: ({
    children,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a>,
}));

jest.mock("@/components/disputes/FileDisputeModal", () => ({
  FileDisputeModal: () => <div>Dispute modal</div>,
}));

jest.mock("@/lib/api-client", () => ({
  request: jest.fn(),
}));

const mockRequest = jest.mocked(request);

const dispute = {
  id: "11111111-1111-4111-8111-111111111111",
  documentId: "22222222-2222-4222-8222-222222222222",
  documentTitle: "Land Deed",
  description: "Signature does not match",
  reason: null,
  status: "open",
  filedBy: "33333333-3333-4333-8333-333333333333",
  createdAt: "2025-06-01T00:00:00.000Z",
};

function renderPage() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <DisputesPage />
    </NextIntlClientProvider>,
  );
}

describe("DisputesPage pagination", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequest.mockResolvedValue({
      data: [dispute],
      total: 40,
      page: 1,
      limit: 20,
      totalPages: 2,
    });
  });

  it("loads only a page of disputes and does not fetch all documents", async () => {
    renderPage();

    expect(await screen.findByText("Land Deed")).toBeInTheDocument();
    expect(screen.getByText("Page 1 of 2")).toBeInTheDocument();

    await waitFor(() => {
      expect(mockRequest).toHaveBeenCalledTimes(1);
    });
    expect(mockRequest.mock.calls[0][0]).toContain("page=1");
    expect(mockRequest.mock.calls[0][0]).toContain("limit=20");
    expect(
      mockRequest.mock.calls.some(([url]) => url.includes("/documents")),
    ).toBe(false);
  });
});
