"use client";

import React, { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { SearchX } from "lucide-react";
import { EmptyState } from "@/components/EmptyState";
import { request, requestBlobWithFilename } from "@/lib/api-client";
import { apiUrl } from "@/lib/api-config";
import {
  DOCUMENT_STATUS_HINTS,
  DOCUMENT_STATUS_LABELS,
  DOCUMENT_STATUS_VALUES,
  normalizeDocumentStatus,
  type DocumentStatus,
} from "@/lib/schemas/document";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

type StatusFilter = DocumentStatus | "all";

interface Document {
  id: string;
  title: string;
  status: DocumentStatus;
  fileHash: string;
  createdAt: string;
  updatedAt: string;
}

type DownloadState = "idle" | "loading" | "done" | "error";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

const LAST_EXPORT_KEY = "reports_last_export";

function readLastExport(): string | null {
  if (typeof window === "undefined") return null;
  return localStorage.getItem(LAST_EXPORT_KEY);
}

function saveLastExport(): void {
  localStorage.setItem(LAST_EXPORT_KEY, new Date().toISOString());
}

// ─────────────────────────────────────────────────────────────────────────────
// Sub-components
// ─────────────────────────────────────────────────────────────────────────────

function SectionCard({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
      <h2 className="text-base font-semibold text-gray-900">{title}</h2>
      {description && (
        <p className="mt-1 text-sm text-gray-500">{description}</p>
      )}
      <div className="mt-4">{children}</div>
    </section>
  );
}

function StatusBadge({ status }: { status: DocumentStatus }) {
  const t = useTranslations("documents.status");
  const styles: Record<DocumentStatus, string> = {
    verified: "bg-green-100 text-green-800",
    pending: "bg-yellow-100 text-yellow-800",
    analyzing: "bg-blue-100 text-blue-800",
    flagged: "bg-orange-100 text-orange-800",
    rejected: "bg-red-100 text-red-800",
    analyzed: "bg-teal-100 text-teal-800",
    revoked: "bg-gray-200 text-gray-700",
    failed_analysis: "bg-red-100 text-red-800",
  };
  return (
    <span
      title={DOCUMENT_STATUS_HINTS[status] ? t(DOCUMENT_STATUS_HINTS[status]) : undefined}
      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${styles[status]}`}
    >
      {t(DOCUMENT_STATUS_LABELS[status])}
    </span>
  );
}

function DownloadButton({
  label,
  state,
  onClick,
}: {
  label: string;
  state: DownloadState;
  onClick: () => void;
}) {
  const isLoading = state === "loading";
  return (
    <button
      onClick={onClick}
      disabled={isLoading}
      aria-busy={isLoading}
      className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 ${
        isLoading
          ? "cursor-not-allowed bg-gray-100 text-gray-400"
          : "bg-blue-600 text-white hover:bg-blue-700 active:bg-blue-800"
      }`}
    >
      {isLoading && (
        <svg
          className="h-4 w-4 animate-spin"
          xmlns="http://www.w3.org/2000/svg"
          fill="none"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <circle
            className="opacity-25"
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            strokeWidth="4"
          />
          <path
            className="opacity-75"
            fill="currentColor"
            d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z"
          />
        </svg>
      )}
      {label}
    </button>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Portfolio Export Section
// ─────────────────────────────────────────────────────────────────────────────

function PortfolioExport({
  dateFrom,
  dateTo,
  status,
}: {
  dateFrom: string;
  dateTo: string;
  status: StatusFilter;
}) {
  const [excelState, setExcelState] = useState<DownloadState>("idle");
  const [pdfState, setPdfState] = useState<DownloadState>("idle");
  const [excelError, setExcelError] = useState<string | null>(null);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [lastExport, setLastExport] = useState<string | null>(null);

  useEffect(() => {
    setLastExport(readLastExport());
  }, []);

  function buildQueryParams() {
    const params = new URLSearchParams();
    if (dateFrom) params.set("dateFrom", dateFrom);
    if (dateTo) params.set("dateTo", dateTo);
    if (status !== "all") params.set("status", status);
    return params.toString();
  }

  async function handleExcelDownload() {
    setExcelState("loading");
    setExcelError(null);
    try {
      const qs = buildQueryParams();
      const { blob, filename } = await requestBlobWithFilename(
        apiUrl(`/documents/export/excel${qs ? `?${qs}` : ""}`),
      );
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href;
      a.download =
        filename ?? `documents-export-${new Date().toISOString().slice(0, 10)}.xlsx`;
      a.click();
      URL.revokeObjectURL(href);
      saveLastExport();
      setLastExport(new Date().toISOString());
      setExcelState("done");
    } catch (err) {
      setExcelError(err instanceof Error ? err.message : "Export failed");
      setExcelState("error");
    }
  }

  async function handlePdfDownload() {
    setPdfState("loading");
    setPdfError(null);
    try {
      const qs = buildQueryParams();
      const { blob, filename } = await requestBlobWithFilename(
        apiUrl(`/documents/export/pdf${qs ? `?${qs}` : ""}`),
      );
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href;
      a.download =
        filename ?? `documents-export-${new Date().toISOString().slice(0, 10)}.pdf`;
      a.click();
      URL.revokeObjectURL(href);
      saveLastExport();
      setLastExport(new Date().toISOString());
      setPdfState("done");
    } catch (err) {
      setPdfError(err instanceof Error ? err.message : "PDF export failed");
      setPdfState("error");
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-3">
        <div>
          <DownloadButton
            label="Download as Excel (.xlsx)"
            state={excelState}
            onClick={handleExcelDownload}
          />
          {excelError && (
            <p className="mt-1 text-xs text-red-600" role="alert">
              {excelError}
            </p>
          )}
        </div>

        <div>
          <DownloadButton
            label="Download as PDF"
            state={pdfState}
            onClick={handlePdfDownload}
          />
          {pdfError && (
            <p className="mt-1 text-xs text-red-600" role="alert">
              {pdfError}
            </p>
          )}
        </div>
      </div>

      {lastExport && (
        <p className="text-xs text-gray-500">
          Last export: {new Date(lastExport).toLocaleString()}
        </p>
      )}
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Individual Document Table Row
// ─────────────────────────────────────────────────────────────────────────────

function DocumentRow({ doc }: { doc: Document }) {
  const [dlState, setDlState] = useState<DownloadState>("idle");
  const [dlError, setDlError] = useState<string | null>(null);

  async function handleDownloadReport() {
    setDlState("loading");
    setDlError(null);
    try {
      const { blob, filename } = await requestBlobWithFilename(
        apiUrl(`/documents/${doc.id}/export/pdf`),
      );
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href;
      a.download = filename ?? `report-${doc.id}.pdf`;
      a.click();
      URL.revokeObjectURL(href);
      setDlState("done");
    } catch (err) {
      setDlError(err instanceof Error ? err.message : "Download failed");
      setDlState("error");
    }
  }

  return (
    <tr className="border-b border-gray-100 last:border-0">
      <td className="py-3 pr-4 text-sm font-medium text-gray-900 max-w-[200px] truncate">
        {doc.title}
      </td>
      <td className="py-3 pr-4">
        <StatusBadge status={doc.status} />
      </td>
      <td className="py-3 pr-4 text-sm text-gray-500 font-mono text-xs truncate max-w-[140px]">
        {doc.fileHash.slice(0, 16)}…
      </td>
      <td className="py-3 pr-4 text-sm text-gray-500">
        {formatDate(doc.createdAt)}
      </td>
      <td className="py-3">
        <button
          onClick={handleDownloadReport}
          disabled={dlState === "loading"}
          className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-1 ${
            dlState === "loading"
              ? "cursor-not-allowed bg-gray-100 text-gray-400"
              : dlState === "error"
              ? "bg-red-50 text-red-700 hover:bg-red-100"
              : "bg-gray-100 text-gray-700 hover:bg-gray-200"
          }`}
          aria-label={`Download report for ${doc.title}`}
        >
          {dlState === "loading" ? (
            <>
              <svg
                className="h-3 w-3 animate-spin"
                fill="none"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
              </svg>
              Generating…
            </>
          ) : dlState === "error" ? (
            "Retry"
          ) : (
            "Download Report"
          )}
        </button>
        {dlError && (
          <p className="mt-1 text-xs text-red-600" role="alert">
            {dlError}
          </p>
        )}
      </td>
    </tr>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Individual Documents Section
// ─────────────────────────────────────────────────────────────────────────────

function DocumentsTable({
  dateFrom,
  dateTo,
  status,
}: {
  dateFrom: string;
  dateTo: string;
  status: StatusFilter;
}) {
  const [docs, setDocs] = useState<Document[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchDocs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (dateFrom) params.set("dateFrom", dateFrom);
      if (dateTo) params.set("dateTo", dateTo);
      if (status !== "all") params.set("status", status);
      const qs = params.toString();

      const data = await request<Document[] | { documents: Document[] }>(
        apiUrl(`/documents${qs ? `?${qs}` : ""}`),
      );
      const receivedDocuments = Array.isArray(data) ? data : data.documents ?? [];
      setDocs(
        receivedDocuments.map((document) => ({
          ...document,
          status: normalizeDocumentStatus(document.status),
        })),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load documents");
    } finally {
      setLoading(false);
    }
  }, [dateFrom, dateTo, status]);

  useEffect(() => {
    fetchDocs();
  }, [fetchDocs]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-gray-500 py-4" role="status">
        <svg className="h-4 w-4 animate-spin" fill="none" viewBox="0 0 24 24" aria-hidden="true">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
        </svg>
        Loading documents…
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg bg-red-50 p-4 text-sm text-red-700" role="alert">
        <strong>Error:</strong> {error}
        <button
          onClick={fetchDocs}
          className="ml-3 underline hover:no-underline"
        >
          Retry
        </button>
      </div>
    );
  }

  if (docs.length === 0) {
    return (
      <EmptyState
        title="No documents match these filters"
        description="Adjust the date range, status, or both to broaden the search."
        icon={<SearchX className="h-10 w-10" aria-hidden="true" />}
        variant="no-match"
      />
    );
  }

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left">
        <thead>
          <tr className="border-b border-gray-200 text-xs font-semibold uppercase tracking-wide text-gray-500">
            <th className="pb-3 pr-4">Title</th>
            <th className="pb-3 pr-4">Status</th>
            <th className="pb-3 pr-4">Hash</th>
            <th className="pb-3 pr-4">Date</th>
            <th className="pb-3">Report</th>
          </tr>
        </thead>
        <tbody>
          {docs.map((doc) => (
            <DocumentRow key={doc.id} doc={doc} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Filter Bar
// ─────────────────────────────────────────────────────────────────────────────

function FilterBar({
  dateFrom,
  dateTo,
  status,
  onDateFromChange,
  onDateToChange,
  onStatusChange,
}: {
  dateFrom: string;
  dateTo: string;
  status: StatusFilter;
  onDateFromChange: (v: string) => void;
  onDateToChange: (v: string) => void;
  onStatusChange: (v: StatusFilter) => void;
}) {
  const t = useTranslations("documents.status");
  return (
    <div className="flex flex-wrap items-end gap-4">
      <div>
        <label
          htmlFor="dateFrom"
          className="block text-xs font-medium text-gray-700 mb-1"
        >
          From
        </label>
        <input
          id="dateFrom"
          type="date"
          value={dateFrom}
          onChange={(e) => onDateFromChange(e.target.value)}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
        />
      </div>

      <div>
        <label
          htmlFor="dateTo"
          className="block text-xs font-medium text-gray-700 mb-1"
        >
          To
        </label>
        <input
          id="dateTo"
          type="date"
          value={dateTo}
          onChange={(e) => onDateToChange(e.target.value)}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
        />
      </div>

      <div>
        <label
          htmlFor="statusFilter"
          className="block text-xs font-medium text-gray-700 mb-1"
        >
          Status
        </label>
        <select
          id="statusFilter"
          value={status}
          onChange={(e) => onStatusChange(e.target.value as StatusFilter)}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
        >
          <option value="all">All statuses</option>
          {DOCUMENT_STATUS_VALUES.map((documentStatus) => (
            <option key={documentStatus} value={documentStatus}>
              {t(DOCUMENT_STATUS_LABELS[documentStatus])}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Page
// ─────────────────────────────────────────────────────────────────────────────

export default function ReportsPage() {
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");

  return (
    <main className="mx-auto max-w-5xl space-y-8 px-4 py-8 sm:px-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Reports</h1>
        <p className="mt-1 text-sm text-gray-500">
          Generate and download your document portfolio exports as Excel or PDF.
        </p>
      </div>

      {/* Shared filter bar */}
      <SectionCard
        title="Filters"
        description="Scope your exports and the document list by date range and status."
      >
        <FilterBar
          dateFrom={dateFrom}
          dateTo={dateTo}
          status={status}
          onDateFromChange={setDateFrom}
          onDateToChange={setDateTo}
          onStatusChange={setStatus}
        />
      </SectionCard>

      {/* Portfolio export */}
      <SectionCard
        title="Portfolio Export"
        description="Download your entire document portfolio as a single file. Filters above are applied to the export."
      >
        <PortfolioExport dateFrom={dateFrom} dateTo={dateTo} status={status} />
      </SectionCard>

      {/* Individual documents */}
      <SectionCard
        title="Individual Document Reports"
        description="Download a per-document PDF report. Filters above narrow the list."
      >
        <DocumentsTable dateFrom={dateFrom} dateTo={dateTo} status={status} />
      </SectionCard>
    </main>
  );
}
