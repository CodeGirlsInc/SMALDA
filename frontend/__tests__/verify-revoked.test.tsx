import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
let originalCryptoDescriptor: PropertyDescriptor | undefined;

afterEach(() => {
  if (originalCryptoDescriptor) {
    Object.defineProperty(globalThis, "crypto", originalCryptoDescriptor);
    originalCryptoDescriptor = undefined;
  } else {
    Reflect.deleteProperty(globalThis, "crypto");
  }
});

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

  it("hashes a dropped file locally and verifies its SHA-256", async () => {
    const digest = jest.fn().mockResolvedValue(new Uint8Array(32).buffer);
    originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: { subtle: { digest } },
    });
    mockRequest.mockResolvedValue({ verified: false });

    renderPage();
    await waitFor(() => expect(mockRequest).toHaveBeenCalledTimes(1));
    mockRequest.mockClear();

    const file = new File(["deed contents"], "deed.pdf", {
      type: "application/pdf",
    });
    Object.defineProperty(file, "arrayBuffer", {
      value: jest.fn().mockResolvedValue(new ArrayBuffer(13)),
    });
    const dropZone = screen.getByText("Verify using a document file").parentElement;
    fireEvent.drop(dropZone!, { dataTransfer: { files: [file] } });

    await waitFor(() =>
      expect(mockRequest).toHaveBeenCalledWith(
        expect.stringContaining("0".repeat(64)),
        { anonymous: true },
      ),
    );
    expect(digest).toHaveBeenCalledWith("SHA-256", expect.any(ArrayBuffer));
    expect(screen.getByText(`SHA-256: ${"0".repeat(64)}`)).toBeInTheDocument();
  });
});
