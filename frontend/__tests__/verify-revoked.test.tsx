import React from "react";
import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import messages from "@/messages/en.json";
import PublicVerifyPage from "@/app/[locale]/verify/[hash]/page";
import { request } from "@/lib/api-client";

jest.mock("next/navigation", () => ({
  useParams: () => ({ hash: "a".repeat(64) }),
}));

jest.mock("@/lib/api-client", () => ({
  request: jest.fn(),
}));

const mockRequest = jest.mocked(request);

function renderPage() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <PublicVerifyPage />
    </NextIntlClientProvider>,
  );
}

describe("PublicVerifyPage revoked state", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("renders a revoked result instead of verified", async () => {
    mockRequest.mockResolvedValueOnce({
      verified: false,
      revoked: true,
      message: "Document verification has been revoked",
      revokedAt: "2025-06-02T00:00:00.000Z",
      verificationStatus: "confirmed",
      documentStatus: "revoked",
      stellarTxHash: "tx-hash",
    });

    renderPage();

    expect(await screen.findByText("Revoked")).toBeInTheDocument();
    expect(screen.queryByText("Verified on Stellar")).not.toBeInTheDocument();
    expect(
      screen.getByText("Document verification has been revoked"),
    ).toBeInTheDocument();
  });
});
