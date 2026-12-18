"use client";

import { useTranslations } from "next-intl";
import {
  DOCUMENT_STATUS_HINTS,
  DOCUMENT_STATUS_LABELS,
  type DocumentStatus,
} from "@/lib/schemas/document";

interface StatusBadgeProps {
  status: DocumentStatus;
}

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

export function StatusBadge({ status }: StatusBadgeProps) {
  const t = useTranslations("documents.status");
  const hint = DOCUMENT_STATUS_HINTS[status];
  return (
    <span
      title={hint ? t(hint) : undefined}
      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${STATUS_BADGE[status]}`}
    >
      {t(DOCUMENT_STATUS_LABELS[status])}
    </span>
  );
}
