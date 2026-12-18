"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { FileText } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useRouter, usePathname } from "@/i18n/navigation";
import { EmptyState } from "@/components/EmptyState";
import { apiUrl } from "@/lib/api-config";
import { getAccessToken } from "@/lib/session";
import {
  DOCUMENT_STATUS_HINTS,
  DOCUMENT_STATUS_LABELS,
  DOCUMENT_STATUS_VALUES,
  normalizeDocumentStatus,
  type DocumentStatus,
} from "@/lib/schemas/document";

// ---------------------------------------------------------------------------
// Types matching the backend Document entity + User owner
// ---------------------------------------------------------------------------

interface AdminDocument {
  id: string;
  title: string;
  status: DocumentStatus;
  riskScore?: number | null;
  riskFlags?: string[] | null;
  createdAt: string;
  owner: {
    id: string;
    email: string;
    fullName: string;
  };
}

interface PaginatedResponse {
  data: AdminDocument[];
  total: number;
  page: number;
  pageSize: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function riskColor(score?: number | null): string {
  if (score == null) return "text-gray-400";
  if (score >= 0.7) return "text-red-600 font-semibold";
  if (score >= 0.4) return "text-yellow-600 font-semibold";
  return "text-green-600 font-semibold";
}

function statusBadge(status: DocumentStatus): string {
  const base = "inline-block px-2 py-0.5 rounded text-xs font-medium";
  switch (status) {
    case "verified":
      return `${base} bg-green-100 text-green-800`;
    case "flagged":
      return `${base} bg-red-100 text-red-800`;
    case "rejected":
    case "revoked":
      return `${base} bg-gray-200 text-gray-700`;
    case "analyzed":
      return `${base} bg-teal-100 text-teal-800`;
    case "analyzing":
      return `${base} bg-blue-100 text-blue-800`;
    case "failed_analysis":
      return `${base} bg-red-100 text-red-800`;
    default:
      return `${base} bg-yellow-100 text-yellow-800`;
  }
}

// ---------------------------------------------------------------------------
// Filter state
// ---------------------------------------------------------------------------

interface Filters {
  status: string;
  ownerEmail: string;
  riskMin: number;
  riskMax: number;
  dateFrom: string;
  dateTo: string;
}

const DEFAULT_FILTERS: Filters = {
  status: "",
  ownerEmail: "",
  riskMin: 0,
  riskMax: 1,
  dateFrom: "",
  dateTo: "",
};

/** Reads filters + page out of the URL so an admin view can be shared via its link. */
function filtersFromSearchParams(params: URLSearchParams): {
  filters: Filters;
  page: number;
} {
  const riskMin = Number(params.get("riskMin"));
  const riskMax = Number(params.get("riskMax"));
  return {
    filters: {
      status: params.get("status") ?? DEFAULT_FILTERS.status,
      ownerEmail: params.get("ownerEmail") ?? DEFAULT_FILTERS.ownerEmail,
      riskMin: Number.isFinite(riskMin) && params.has("riskMin") ? riskMin : DEFAULT_FILTERS.riskMin,
      riskMax: Number.isFinite(riskMax) && params.has("riskMax") ? riskMax : DEFAULT_FILTERS.riskMax,
      dateFrom: params.get("dateFrom") ?? DEFAULT_FILTERS.dateFrom,
      dateTo: params.get("dateTo") ?? DEFAULT_FILTERS.dateTo,
    },
    page: Math.max(1, Number(params.get("page")) || 1),
  };
}

function searchParamsFromFilters(f: Filters, page: number): URLSearchParams {
  const params = new URLSearchParams();
  if (page > 1) params.set("page", String(page));
  if (f.status) params.set("status", f.status);
  if (f.ownerEmail) params.set("ownerEmail", f.ownerEmail);
  if (f.riskMin > 0) params.set("riskMin", String(f.riskMin));
  if (f.riskMax < 1) params.set("riskMax", String(f.riskMax));
  if (f.dateFrom) params.set("dateFrom", f.dateFrom);
  if (f.dateTo) params.set("dateTo", f.dateTo);
  return params;
}

// ---------------------------------------------------------------------------
// Page component
// ---------------------------------------------------------------------------

export default function AdminDocumentsPage() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const t = useTranslations("documents");
  const tCommon = useTranslations("common");

  const initial = filtersFromSearchParams(searchParams);
  const [documents, setDocuments] = useState<AdminDocument[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(initial.page);
  const PAGE_SIZE = 20;

  const [filters, setFilters] = useState<Filters>(initial.filters);
  const [appliedFilters, setAppliedFilters] =
    useState<Filters>(initial.filters);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const didMount = useRef(false);

  // Keep the URL in sync so an admin's filtered + paginated view can be shared.
  useEffect(() => {
    if (!didMount.current) {
      didMount.current = true;
      return;
    }
    const params = searchParamsFromFilters(appliedFilters, page);
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appliedFilters, page]);

  const fetchDocuments = useCallback(
    async (currentPage: number, f: Filters) => {
      setLoading(true);
      setError(null);
      setAccessDenied(false);

      const params = new URLSearchParams({
        page: String(currentPage),
        pageSize: String(PAGE_SIZE),
      });

      if (f.status) params.set("status", f.status);
      if (f.ownerEmail) params.set("ownerEmail", f.ownerEmail);
      if (f.riskMin > 0) params.set("riskMin", String(f.riskMin));
      if (f.riskMax < 1) params.set("riskMax", String(f.riskMax));
      if (f.dateFrom) params.set("dateFrom", f.dateFrom);
      if (f.dateTo) params.set("dateTo", f.dateTo);

      try {
        const token = getAccessToken();

        const res = await fetch(apiUrl("/admin/documents", params), {
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        });

        if (res.status === 403) {
          // FE-44 admin guard — non-admins must not see the listing.
          setAccessDenied(true);
          return;
        }
        if (!res.ok) {
          throw new Error(`Request failed: ${res.status}`);
        }

        const json: PaginatedResponse = await res.json();
        setDocuments(json.data);
        setTotal(json.total);
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : t("loadError"));
      } finally {
        setLoading(false);
      }
    },
    [t]
  );

  useEffect(() => {
    fetchDocuments(page, appliedFilters);
  }, [page, appliedFilters, fetchDocuments]);

  const handleApplyFilters = () => {
    setPage(1);
    setAppliedFilters({ ...filters });
  };

  const handleResetFilters = () => {
    setFilters(DEFAULT_FILTERS);
    setAppliedFilters(DEFAULT_FILTERS);
    setPage(1);
  };

  const handleDownload = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const token = getAccessToken();

    try {
      const res = await fetch(apiUrl(`/documents/${id}/export/pdf`), {
        credentials: "include",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error("Download failed");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `document-${id}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      alert(t("downloadError"));
    }
  };

  const totalPages = Math.ceil(total / PAGE_SIZE);

  if (accessDenied) {
    return (
      <main className="p-6 space-y-6">
        <h1 className="text-2xl font-bold">{t("title")}</h1>
        <div className="rounded-xl border border-red-200 bg-red-50 p-6">
          <p className="font-medium text-red-800">Admin access required</p>
          <p className="mt-1 text-sm text-red-700">
            You need an administrator account to review documents.
          </p>
        </div>
      </main>
    );
  }

  return (
    <main className="p-6 space-y-6">
      <h1 className="text-2xl font-bold">{t("title")}</h1>

      {/* ── Filters ─────────────────────────────────────────────────────── */}
      <section
        aria-label={t("filters.legend")}
        className="bg-white border rounded-lg p-4 space-y-4"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {/* Status */}
          <div>
            <label
              htmlFor="status-filter"
              className="block text-sm font-medium text-gray-700 mb-1"
            >
              {t("filters.status")}
            </label>
            <select
              id="status-filter"
              value={filters.status}
              onChange={(e) =>
                setFilters((f) => ({ ...f, status: e.target.value }))
              }
              className="w-full border border-gray-300 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              <option value="">{t("filters.allStatuses")}</option>
              {DOCUMENT_STATUS_VALUES.map((status) => (
                <option key={status} value={status}>
                  {t(`status.${DOCUMENT_STATUS_LABELS[status]}`)}
                </option>
              ))}
            </select>
          </div>

          {/* Owner email */}
          <div>
            <label
              htmlFor="owner-filter"
              className="block text-sm font-medium text-gray-700 mb-1"
            >
              {t("filters.ownerEmail")}
            </label>
            <input
              id="owner-filter"
              type="text"
              placeholder={t("filters.ownerEmailPlaceholder")}
              value={filters.ownerEmail}
              onChange={(e) =>
                setFilters((f) => ({ ...f, ownerEmail: e.target.value }))
              }
              className="w-full border border-gray-300 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {/* Date from */}
          <div>
            <label
              htmlFor="date-from"
              className="block text-sm font-medium text-gray-700 mb-1"
            >
              {t("filters.uploadedFrom")}
            </label>
            <input
              id="date-from"
              type="date"
              value={filters.dateFrom}
              onChange={(e) =>
                setFilters((f) => ({ ...f, dateFrom: e.target.value }))
              }
              className="w-full border border-gray-300 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {/* Date to */}
          <div>
            <label
              htmlFor="date-to"
              className="block text-sm font-medium text-gray-700 mb-1"
            >
              {t("filters.uploadedTo")}
            </label>
            <input
              id="date-to"
              type="date"
              value={filters.dateTo}
              onChange={(e) =>
                setFilters((f) => ({ ...f, dateTo: e.target.value }))
              }
              className="w-full border border-gray-300 rounded px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {/* Risk score range */}
          <div className="sm:col-span-2">
            <label className="block text-sm font-medium text-gray-700 mb-1">
              {t("filters.riskRange")}:{" "}
              <span className="text-blue-600">
                {filters.riskMin.toFixed(1)} – {filters.riskMax.toFixed(1)}
              </span>
            </label>
            <div className="flex items-center gap-3">
              <span className="text-xs text-gray-500">0</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.1}
                value={filters.riskMin}
                aria-label="Minimum risk score"
                onChange={(e) =>
                  setFilters((f) => ({
                    ...f,
                    riskMin: Math.min(Number(e.target.value), f.riskMax),
                  }))
                }
                className="flex-1"
              />
              <input
                type="range"
                min={0}
                max={1}
                step={0.1}
                value={filters.riskMax}
                aria-label="Maximum risk score"
                onChange={(e) =>
                  setFilters((f) => ({
                    ...f,
                    riskMax: Math.max(Number(e.target.value), f.riskMin),
                  }))
                }
                className="flex-1"
              />
              <span className="text-xs text-gray-500">1</span>
            </div>
          </div>
        </div>

        <div className="flex gap-3">
          <button
            onClick={handleApplyFilters}
            className="bg-blue-600 text-white px-4 py-2 rounded text-sm hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            {t("filters.apply")}
          </button>
          <button
            onClick={handleResetFilters}
            className="border border-gray-300 text-gray-700 px-4 py-2 rounded text-sm hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-gray-400"
          >
            {t("filters.reset")}
          </button>
        </div>
      </section>

      {/* ── Table ───────────────────────────────────────────────────────── */}
      {loading && (
        <p className="text-sm text-gray-500" role="status">
          {t("loading")}
        </p>
      )}

      {error && (
        <p className="text-sm text-red-600" role="alert">
          {error}
        </p>
      )}

      {!loading && !error && documents.length === 0 && (
        <EmptyState
          title={t("empty")}
          description={t("emptyHint")}
          icon={<FileText className="h-10 w-10" aria-hidden="true" />}
        />
      )}

      {!loading && documents.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-gray-200">
          <table className="min-w-full divide-y divide-gray-200 text-sm">
            <thead className="bg-gray-50">
              <tr>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-medium text-gray-600"
                >
                  {t("table.name")}
                </th>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-medium text-gray-600"
                >
                  {t("table.owner")}
                </th>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-medium text-gray-600"
                >
                  {t("table.status")}
                </th>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-medium text-gray-600"
                >
                  {t("table.riskScore")}
                </th>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-medium text-gray-600"
                >
                  {t("table.uploaded")}
                </th>
                <th
                  scope="col"
                  className="px-4 py-3 text-left font-medium text-gray-600"
                >
                  {t("table.flags")}
                </th>
                <th scope="col" className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 bg-white">
              {documents.map((doc) => (
                <tr
                  key={doc.id}
                  onClick={() => router.push(`/documents/${doc.id}`)}
                  className="cursor-pointer hover:bg-gray-50 transition-colors"
                >
                  <td className="px-4 py-3 font-medium text-gray-900 max-w-[200px] truncate">
                    {doc.title}
                  </td>
                  <td className="px-4 py-3 text-gray-700">
                    <div>{doc.owner?.fullName ?? "—"}</div>
                    <div className="text-xs text-gray-500">
                      {doc.owner?.email}
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={statusBadge(normalizeDocumentStatus(doc.status))}
                      title={
                        DOCUMENT_STATUS_HINTS[normalizeDocumentStatus(doc.status)]
                          ? t(
                              `status.${DOCUMENT_STATUS_HINTS[normalizeDocumentStatus(doc.status)]}`,
                            )
                          : undefined
                      }
                    >
                      {t(
                        `status.${DOCUMENT_STATUS_LABELS[normalizeDocumentStatus(doc.status)]}`,
                      )}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <span className={riskColor(doc.riskScore)}>
                      {doc.riskScore != null
                        ? doc.riskScore.toFixed(2)
                        : "—"}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-gray-600 whitespace-nowrap">
                    {new Date(doc.createdAt).toLocaleDateString()}
                  </td>
                  <td className="px-4 py-3 text-gray-600 max-w-[160px]">
                    {doc.riskFlags && doc.riskFlags.length > 0 ? (
                      <ul className="list-disc list-inside text-xs space-y-0.5">
                        {doc.riskFlags.slice(0, 3).map((flag) => (
                          <li key={flag}>{flag}</li>
                        ))}
                        {doc.riskFlags.length > 3 && (
                          <li className="text-gray-400">
                            {t("table.moreFlags", {
                              count: doc.riskFlags.length - 3,
                            })}
                          </li>
                        )}
                      </ul>
                    ) : (
                      <span className="text-gray-400 text-xs">
                        {t("table.noFlags")}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <button
                      onClick={(e) => handleDownload(doc.id, e)}
                      className="text-xs text-blue-600 hover:text-blue-800 underline focus:outline-none focus:ring-1 focus:ring-blue-500 rounded"
                      aria-label={t("table.downloadLabel", { title: doc.title })}
                    >
                      {t("table.download")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Pagination ──────────────────────────────────────────────────── */}
      {totalPages > 1 && (
        <nav
          aria-label="Pagination"
          className="flex items-center justify-between text-sm"
        >
          <p className="text-gray-600">
            {t("pagination.summary", {
              from: (page - 1) * PAGE_SIZE + 1,
              to: Math.min(page * PAGE_SIZE, total),
              total,
            })}
          </p>
          <div className="flex gap-2">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page === 1}
              className="px-3 py-1 border rounded disabled:opacity-40 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              {tCommon("previous")}
            </button>
            <span className="px-3 py-1 text-gray-700">
              {page} / {totalPages}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page === totalPages}
              className="px-3 py-1 border rounded disabled:opacity-40 hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-blue-500"
            >
              {tCommon("next")}
            </button>
          </div>
        </nav>
      )}
    </main>
  );
}