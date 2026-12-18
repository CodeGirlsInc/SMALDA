"use client";

import React, { Suspense, useState } from "react";
import { useTranslations } from "next-intl";
import { useSearchParams } from "next/navigation";
import { Link, useRouter } from "@/i18n/navigation";
import { ApiError, request } from "@/lib/api-client";
import {
  getFailedPasswordRequirements,
  passwordPolicy,
  PASSWORD_MIN_LENGTH,
  PASSWORD_REQUIREMENTS,
} from "@/lib/schemas/auth";

function InvalidTokenNotice({
  title,
  description,
}: {
  title: string;
  description: string;
}) {
  const t = useTranslations("auth.resetPassword");
  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-12">
      <div className="w-full max-w-sm text-center">
        <h1 className="text-2xl font-bold text-gray-900">{title}</h1>
        <p className="mt-2 text-sm text-gray-600">{description}</p>
        <Link
          href="/forgot-password"
          className="mt-6 inline-block text-sm text-blue-600 hover:text-blue-800"
        >
          {t("requestNewLink")}
        </Link>
      </div>
    </main>
  );
}

function ResetPasswordForm() {
  const t = useTranslations("auth.resetPassword");
  const tRoot = useTranslations();
  const router = useRouter();
  const token = useSearchParams().get("token");

  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const failedRequirements = getFailedPasswordRequirements(password);
  const [tokenInvalid, setTokenInvalid] = useState(false);

  if (!token) {
    return (
      <InvalidTokenNotice
        title={t("errorInvalidToken")}
        description={t("missingToken")}
      />
    );
  }

  if (tokenInvalid) {
    return (
      <InvalidTokenNotice
        title={t("errorInvalidToken")}
        description={t("errorInvalidTokenDescription")}
      />
    );
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);

    if (!password || !confirmPassword) {
      setError(t("errorRequired"));
      return;
    }
    const passwordResult = passwordPolicy.safeParse(password);
    if (!passwordResult.success) {
      const [issue] = passwordResult.error.issues;
      setError(issue ? tRoot(issue.message) : t("errorGeneric"));
      return;
    }
    if (password !== confirmPassword) {
      setError(t("errorMismatch"));
      return;
    }

    setLoading(true);
    try {
      await request("/api/v1/auth/reset-password", {
        method: "POST",
        anonymous: true,
        body: { token, password },
      });
      router.push("/login?reset=success");
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.status === 400 || error.status === 401 || error.status === 410)
      ) {
        setTokenInvalid(true);
      } else {
        setError(t("errorGeneric"));
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-12">
      <div className="w-full max-w-sm">
        <div className="mb-8 text-center">
          <h1 className="text-2xl font-bold text-gray-900">{t("title")}</h1>
          <p className="mt-1 text-sm text-gray-500">{t("subtitle")}</p>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <label
              htmlFor="password"
              className="text-sm font-medium text-gray-700"
            >
              {t("passwordLabel")}
            </label>
            <input
              id="password"
              name="password"
              type="password"
              autoComplete="new-password"
              placeholder={t("passwordPlaceholder")}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <ul
              className="grid grid-cols-1 gap-1 text-xs sm:grid-cols-2"
              aria-label={tRoot("auth.register.requirementsLabel")}
            >
              {PASSWORD_REQUIREMENTS.map((requirement) => {
                const met = !failedRequirements.has(requirement.message);
                return (
                  <li
                    key={requirement.id}
                    className={met ? "text-green-700" : "text-gray-500"}
                  >
                    <span className="font-medium">
                      {met
                        ? tRoot("auth.register.requirementMet")
                        : tRoot("auth.register.requirementNeeded")}
                      :
                    </span>{" "}
                    {tRoot(`auth.register.requirements.${requirement.id}`, {
                      count: PASSWORD_MIN_LENGTH,
                    })}
                  </li>
                );
              })}
            </ul>
          </div>

          <div className="flex flex-col gap-1">
            <label
              htmlFor="confirmPassword"
              className="text-sm font-medium text-gray-700"
            >
              {t("confirmPasswordLabel")}
            </label>
            <input
              id="confirmPassword"
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              placeholder={t("confirmPasswordPlaceholder")}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {error && (
            <p
              role="alert"
              className="rounded-lg bg-red-50 p-3 text-sm text-red-700"
            >
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={loading}
            className="rounded-lg bg-blue-600 px-5 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
          >
            {loading ? t("submitting") : t("submit")}
          </button>
        </form>

        <p className="mt-6 text-center text-sm text-gray-500">
          <Link href="/login" className="text-blue-600 hover:text-blue-800">
            {t("backToLogin")}
          </Link>
        </p>
      </div>
    </main>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense fallback={null}>
      <ResetPasswordForm />
    </Suspense>
  );
}
