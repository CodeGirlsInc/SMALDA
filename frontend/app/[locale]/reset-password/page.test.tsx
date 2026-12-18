import React from "react";
import { NextIntlClientProvider } from "next-intl";
import { fireEvent, render, screen } from "@testing-library/react";
import messages from "@/messages/en.json";
import ResetPasswordPage from "@/app/[locale]/reset-password/page";

const mockRequest = jest.fn();

jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("token=valid-token"),
}));

jest.mock("@/i18n/navigation", () => ({
  Link: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props}>{children}</a>
  ),
  useRouter: () => ({ push: jest.fn() }),
}));

jest.mock("@/lib/api-client", () => ({
  ApiError: class ApiError extends Error {
    status: number | null;

    constructor({ status }: { status: number | null }) {
      super("api error");
      this.status = status;
    }
  },
  request: (...args: unknown[]) => mockRequest(...args),
}));

describe("ResetPasswordPage", () => {
  beforeEach(() => {
    mockRequest.mockReset();
  });

  it("rejects passwords that do not meet the registration policy", () => {
    render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <ResetPasswordPage />
      </NextIntlClientProvider>,
    );

    fireEvent.change(screen.getByLabelText("New password"), {
      target: { value: "aaaaaaaa" },
    });
    fireEvent.change(screen.getByLabelText("Confirm new password"), {
      target: { value: "aaaaaaaa" },
    });

    expect(
      screen.getByRole("list", { name: "Password requirements" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reset password" }));

    expect(
      screen.getByRole("alert"),
    ).toHaveTextContent("Password must include an uppercase letter");
    expect(mockRequest).not.toHaveBeenCalled();
  });
});
