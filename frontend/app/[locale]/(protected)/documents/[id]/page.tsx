"use client";

import { useDocumentStatusSocket } from "@/hooks/useDocumentStatusSocket";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { Link, useRouter } from "@/i18n/navigation";
import { useDateFormatting } from "@/i18n/formatting";
import { ApiError, request } from "@/lib/api-client";
import { riskUrl } from "@/lib/risk-url";
import { apiUrl } from "@/lib/api-config";
import {
  DOCUMENT_STATUS_HINTS,
  DOCUMENT_STATUS_LABELS,
  normalizeDocumentStatus,
  type DocumentStatus,
} from "@/lib/schemas/document";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

// ─────────────────────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────────────────────


// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

interface DocumentDetail {
  id: string;
  title: string;
  fileHash: string;
  status: DocumentStatus;
  uploadedAt: string;
  updatedAt: string;
  latitude: number | null;
  longitude: number | null;
}

type DocumentDetailResponse = Omit<DocumentDetail, "status"> & {
  status: string;
};

interface RiskFlag {
  name: string;
  weight: number;
  detected: boolean;
  contribution: number;
}

interface RiskData {
  score: number;
  flags: RiskFlag[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function truncateHash(hash: string, chars = 12): string {
  if (hash.length <= chars * 2) return hash;
  return `${hash.slice(0, chars)}…${hash.slice(-chars)}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Status colour helpers
// ─────────────────────────────────────────────────────────────────────────────

const STATUS_BADGE: Record<DocumentStatus, string> = {
  pending: "bg-yellow-100 text-yellow-800",
  analyzing: "bg-blue-100 text-blue-800",
  analyzed: "bg-teal-100 text-teal-800",
  verified: "bg-green-100 text-green-800",
  flagged: "bg-orange-100 text-orange-800",
  rejected: "bg-red-100 text-red-800",
  revoked: "bg-gray-200 text-gray-700",
  failed_analysis: "bg-red-100 text-red-800",
};

const RISK_COLOUR = (score: number) => {
  if (score < 30) return { stroke: "#22c55e", text: "text-green-600" };
  if (score < 60) return { stroke: "#f59e0b", text: "text-amber-500" };
  return { stroke: "#ef4444", text: "text-red-600" };
};

// ─────────────────────────────────────────────────────────────────────────────
// Sub-components
// ─────────────────────────────────────────────────────────────────────────────

function StatusBadge({ status }: { status: DocumentStatus }) {
  const t = useTranslations("documents.status");
  return (
    <div>
      <span
        title={
          DOCUMENT_STATUS_HINTS[status]
            ? t(DOCUMENT_STATUS_HINTS[status])
            : undefined
        }
        className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_BADGE[status]}`}
      >
        {t(DOCUMENT_STATUS_LABELS[status])}
      </span>
      {DOCUMENT_STATUS_HINTS[status] && (
        <p className="mt-1 text-xs text-red-700">
          {t(DOCUMENT_STATUS_HINTS[status])}
        </p>
      )}
    </div>
  );
}

/** Circular SVG gauge showing the risk score (0-100). */
function RiskGauge({ score }: { score: number }) {
  const t = useTranslations("documentDetail.risk");
  const R = 52;
  const circumference = 2 * Math.PI * R;
  const offset = circumference - (score / 100) * circumference;
  const { stroke, text } = RISK_COLOUR(score);

  return (
    <div className="flex flex-col items-center gap-2">
      <svg width="128" height="128" viewBox="0 0 128 128" aria-label={t("gaugeLabel", { score })} role="img">
        <circle cx="64" cy="64" r={R} fill="none" stroke="#e5e7eb" strokeWidth="12" />
        <circle
          cx="64"
          cy="64"
          r={R}
          fill="none"
          stroke={stroke}
          strokeWidth="12"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          transform="rotate(-90 64 64)"
          style={{ transition: "stroke-dashoffset 0.6s ease" }}
        />
        <text x="64" y="60" textAnchor="middle" dominantBaseline="middle" className="text-2xl font-bold" fill="currentColor" style={{ fontSize: 26, fontWeight: 700 }}>
          {score}
        </text>
        <text x="64" y="84" textAnchor="middle" dominantBaseline="middle" fill="#6b7280" style={{ fontSize: 11 }}>
          {t("outOf")}
        </text>
      </svg>
      <p className={`text-sm font-semibold ${text}`}>
        {score < 30 ? t("low") : score < 60 ? t("medium") : t("high")}
      </p>
    </div>
  );
}

/** Card for a single risk flag. */
function FlagCard({ flag }: { flag: RiskFlag }) {
  const t = useTranslations("documentDetail.risk");
  return (
    <div className={`rounded-xl border p-4 ${flag.detected ? "border-red-200 bg-red-50" : "border-gray-200 bg-white"}`}>
      <div className="flex items-center justify-between">
        <span className="text-sm font-medium text-gray-800">{flag.name}</span>
        <span className={`text-lg ${flag.detected ? "text-red-500" : "text-green-500"}`} aria-label={flag.detected ? t("detected") : t("notDetected")}>
          {flag.detected ? "✗" : "✓"}
        </span>
      </div>
      <div className="mt-2 flex items-center justify-between text-xs text-gray-500">
        <span>{t("weight", { value: (flag.weight * 100).toFixed(0) })}</span>
        <span>{t("contribution", { value: flag.contribution.toFixed(1) })}</span>
      </div>
    </div>
  );
}

const STATUS_ORDER: DocumentStatus[] = ["pending", "analyzing", "analyzed", "verified"];

/** Vertical status timeline. */
function StatusTimeline({ status }: { status: DocumentStatus }) {
  const t = useTranslations("documentDetail");
  const tStatus = useTranslations("documents.status");
  const steps = STATUS_ORDER;
  // These replace the last step of the timeline instead of "verified".
  const isFinalOverride =
    status === "flagged" || status === "rejected" || status === "revoked";
  const currentIdx =
    status === "failed_analysis"
      ? steps.indexOf("analyzing")
      : steps.indexOf(isFinalOverride ? "verified" : status);

  return (
    <ol className="relative ml-3 border-l border-gray-200" aria-label={t("timelineLabel")}>
      {steps.map((step, i) => {
        const done = i < currentIdx || (status === "verified" && step === "verified");
        const active =
          i === currentIdx ||
          (status === "failed_analysis" && step === "analyzing") ||
          (isFinalOverride && step === "verified");
        const label =
          status === "failed_analysis" && step === "analyzing"
            ? "failed_analysis"
            : step === "verified" && isFinalOverride
              ? status
              : step;

        return (
          <li key={step} className="mb-6 ml-6">
            <span
              className={`absolute -left-3 flex h-6 w-6 items-center justify-center rounded-full ring-4 ring-white text-xs font-bold
                ${done ? "bg-green-500 text-white" : active ? "bg-blue-500 text-white" : "bg-gray-200 text-gray-500"}`}
              aria-current={active ? "step" : undefined}
            >
              {done ? "✓" : i + 1}
            </span>
            <p className={`text-sm font-semibold ${active ? "text-blue-700" : done ? "text-gray-700" : "text-gray-400"}`}>
              {tStatus(DOCUMENT_STATUS_LABELS[label as DocumentStatus])}
            </p>
          </li>
        );
      })}
    </ol>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Skeleton loader
// ─────────────────────────────────────────────────────────────────────────────

function Skeleton() {
  const t = useTranslations("documentDetail");
  return (
    <main className="mx-auto max-w-4xl space-y-6 px-4 py-8 sm:px-6" aria-busy="true" aria-label={t("loading")}>
      {[1, 2, 3].map((i) => (
        <div key={i} className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
          <div className="space-y-3">
            <div className="h-5 w-1/3 animate-pulse rounded bg-gray-200" />
            <div className="h-4 w-2/3 animate-pulse rounded bg-gray-100" />
            <div className="h-4 w-1/2 animate-pulse rounded bg-gray-100" />
          </div>
        </div>
      ))}
    </main>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Share modal
// ─────────────────────────────────────────────────────────────────────────────

function ShareModal({ docId }: { docId: string }) {
  const t = useTranslations("documentDetail");
  const tShare = useTranslations("documentDetail.share");
  const shareUrl = `${typeof window !== "undefined" ? window.location.origin : ""}/documents/${docId}`;
  const [copied, setCopied] = useState(false);

  function handleCopy() {
    navigator.clipboard.writeText(shareUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  return (
    <Dialog>
      <DialogTrigger asChild>
        <button className="inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500">
          {t("actions.share")}
        </button>
      </DialogTrigger>
      <DialogContent size="sm" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{tShare("title")}</DialogTitle>
        </DialogHeader>
        <div className="flex items-center gap-2 rounded-lg border border-gray-300 bg-gray-50 px-3 py-2 text-sm">
          <span className="flex-1 truncate text-gray-600">{shareUrl}</span>
          <button
            onClick={handleCopy}
            className="shrink-0 rounded-md bg-blue-600 px-3 py-1 text-xs font-medium text-white hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            {copied ? tShare("copied") : tShare("copy")}
          </button>
        </div>
        <DialogClose asChild>
          <button className="mt-4 w-full rounded-lg border border-gray-200 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
            {tShare("close")}
          </button>
        </DialogClose>
      </DialogContent>
    </Dialog>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Page
// ─────────────────────────────────────────────────────────────────────────────

export default function DocumentDetailPage() {
  const t = useTranslations("documentDetail");
  const locale = useLocale();
  const { formatDateTime } = useDateFormatting();
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const docId = params.id;

  const [doc, setDoc] = useState<DocumentDetail | null>(null);
  const [risk, setRisk] = useState<RiskData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [latitudeInput, setLatitudeInput] = useState("");
  const [longitudeInput, setLongitudeInput] = useState("");
  const [savingLocation, setSavingLocation] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);

  // ── Fetch document + risk data ─────────────────────────────────────────
  const fetchData = useCallback(async () => {
    if (!docId) return;
    setLoading(true);
    setError(null);
    try {
      const path = `/documents/${encodeURIComponent(docId)}`;
      const [docData, riskData] = await Promise.all([
        request<DocumentDetailResponse>(apiUrl(path)),
        // Risk data is optional; a missing endpoint must not fail the page.
        request<RiskData>(riskUrl(path, locale)).catch(() => null),
      ]);
      setDoc({
        ...docData,
        status: normalizeDocumentStatus(docData.status),
      });
      setLatitudeInput(docData.latitude == null ? "" : String(docData.latitude));
      setLongitudeInput(docData.longitude == null ? "" : String(docData.longitude));
      setRisk(riskData);
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 404
          ? t("notFound")
          : t("loadError"),
      );
    } finally {
      setLoading(false);
    }
  }, [docId, t, locale]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // ── Live status updates over Socket.IO (#1643) ──────────────────────────
  // The detail page updates without a reload when the backend moves the
  // document through PENDING -> ANALYZING -> VERIFIED/FLAGGED, and refetches
  // the risk data on every change.
  useDocumentStatusSocket(docId, {
    onStatus: (event) => {
      setDoc((prev) =>
        prev ? { ...prev, status: normalizeDocumentStatus(event.status) } : prev,
      );
      void fetchData();
    },
  });

  // ── Verify on Stellar ──────────────────────────────────────────────────
  async function handleVerify() {
    if (!docId) return;
    setVerifying(true);
    try {
      await request(apiUrl(`/documents/${encodeURIComponent(docId)}/verify`), {
        method: "POST",
      });
      // Navigate to verify page to show progress + result
      router.push(`/documents/${docId}/verify`);
    } catch {
      setError(t("verifyError"));
    } finally {
      setVerifying(false);
    }
  }

  async function handleSaveLocation() {
    if (!docId) return;
    const latitude = latitudeInput.trim();
    const longitude = longitudeInput.trim();
    const parsedLatitude = Number(latitude);
    const parsedLongitude = Number(longitude);
    if (
      !latitude ||
      !longitude ||
      !Number.isFinite(parsedLatitude) ||
      !Number.isFinite(parsedLongitude) ||
      parsedLatitude < -90 ||
      parsedLatitude > 90 ||
      parsedLongitude < -180 ||
      parsedLongitude > 180
    ) {
      setLocationError(t("location.invalid"));
      return;
    }

    setSavingLocation(true);
    setLocationError(null);
    try {
      await request(apiUrl(`/documents/${encodeURIComponent(docId)}/location`), {
        method: "PATCH",
        body: { latitude: parsedLatitude, longitude: parsedLongitude },
      });
      await fetchData();
    } catch {
      setLocationError(t("location.error"));
    } finally {
      setSavingLocation(false);
    }
  }

  // ── Render ─────────────────────────────────────────────────────────────
  if (loading) return <Skeleton />;

  if (error || !doc) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-8">
        <div className="rounded-2xl border border-red-200 bg-red-50 p-6">
          <p className="text-sm text-red-700">{error ?? t("notFound")}</p>
          <button
            onClick={fetchData}
            className="mt-3 text-sm underline text-red-700 hover:no-underline"
          >
            {t("retry")}
          </button>
        </div>
      </main>
    );
  }

  const canVerify = doc.status === "analyzed" || doc.status === "flagged";

  return (
    <main className="mx-auto max-w-4xl space-y-6 px-4 py-8 sm:px-6">
      {/* ── Header ── */}
      <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold text-gray-900">{doc.title}</h1>
            <p className="mt-1 font-mono text-xs text-gray-500" title={doc.fileHash}>
              {truncateHash(doc.fileHash)}
            </p>
            <p className="mt-1 text-xs text-gray-500">{t("uploaded", { date: formatDateTime(doc.uploadedAt) })}</p>
          </div>
          <StatusBadge status={doc.status} />
        </div>
      </div>

      {/* ── Risk panel ── */}
      {risk ? (
        <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
          <h2 className="mb-4 text-base font-semibold text-gray-900">{t("risk.title")}</h2>
          <div className="flex flex-wrap items-start gap-8">
            <RiskGauge score={risk.score} />
            <div className="flex-1 grid grid-cols-1 gap-3 sm:grid-cols-2">
              {risk.flags.map((flag) => (
                <FlagCard key={flag.name} flag={flag} />
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="rounded-2xl border border-gray-100 bg-gray-50 p-6">
          <p className="text-sm text-gray-500">{t("risk.unavailable")}</p>
        </div>
      )}

      <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
        <h2 className="mb-4 text-base font-semibold text-gray-900">{t("location.title")}</h2>
        <p className="text-sm text-gray-600">
          {doc.latitude == null || doc.longitude == null
            ? t("location.missing")
            : t("location.current", {
                latitude: doc.latitude,
                longitude: doc.longitude,
              })}
        </p>
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="text-xs font-medium text-gray-700">
            {t("location.latitude")}
            <input
              type="number"
              step="any"
              min={-90}
              max={90}
              value={latitudeInput}
              onChange={(e) => setLatitudeInput(e.target.value)}
              className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:border-blue-500 focus:outline-none"
            />
          </label>
          <label className="text-xs font-medium text-gray-700">
            {t("location.longitude")}
            <input
              type="number"
              step="any"
              min={-180}
              max={180}
              value={longitudeInput}
              onChange={(e) => setLongitudeInput(e.target.value)}
              className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:border-blue-500 focus:outline-none"
            />
          </label>
        </div>
        <button
          onClick={handleSaveLocation}
          disabled={savingLocation}
          className="mt-4 inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
        >
          {savingLocation ? t("location.saving") : t("location.save")}
        </button>
        {locationError && <p className="mt-2 text-xs text-red-600">{locationError}</p>}
      </div>

      {/* ── Status timeline + Actions ── */}
      <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
        <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
          <h2 className="mb-4 text-base font-semibold text-gray-900">{t("timelineTitle")}</h2>
          <StatusTimeline status={doc.status} />
        </div>

        <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
          <h2 className="mb-4 text-base font-semibold text-gray-900">{t("actions.title")}</h2>
          <div className="flex flex-col gap-3">
            {canVerify && (
              <button
                onClick={handleVerify}
                disabled={verifying}
                aria-busy={verifying}
                className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50 focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                {verifying && (
                  <svg className="h-4 w-4 animate-spin" fill="none" viewBox="0 0 24 24" aria-hidden="true">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
                  </svg>
                )}
                {t("actions.verify")}
              </button>
            )}

            <Link
              href={`/documents/${docId}/report`}
              className="inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              {t("actions.downloadReport")}
            </Link>

            <Link
              href={`/documents/${docId}/dispute`}
              className="inline-flex items-center justify-center rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              {t("actions.fileDispute")}
            </Link>

            <ShareModal docId={docId} />
          </div>
        </div>
      </div>
    </main>
  );
}
