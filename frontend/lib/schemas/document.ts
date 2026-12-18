import { z } from "zod";
import { apiContracts } from "@/lib/api-contracts";

export const documentUploadConstraints = apiContracts.documentUpload;

export const documentUploadSchema = z.object({
  fileSize: z
    .number()
    .int()
    .positive()
    .max(documentUploadConstraints.fileSize.max, {
      message: "errors.document.fileSize",
    }),
  mimeType: z.string().refine(
    (value) => documentUploadConstraints.mimeTypes.includes(value),
    { message: "errors.document.mimeFormat" },
  ),
});

export type DocumentUploadInput = z.infer<typeof documentUploadSchema>;

export const documentStatusSchema = z.enum([
  "pending",
  "analyzing",
  "analyzed",
  "verified",
  "flagged",
  "rejected",
  "revoked",
  "failed_analysis",
]);
export type DocumentStatus = z.infer<typeof documentStatusSchema>;
export const DOCUMENT_STATUS_VALUES = documentStatusSchema.options;

export const DOCUMENT_STATUS_LABELS = {
  pending: "pending",
  analyzing: "analyzing",
  analyzed: "analyzed",
  verified: "verified",
  flagged: "flagged",
  rejected: "rejected",
  revoked: "revoked",
  failed_analysis: "failed_analysis",
} as const satisfies Record<DocumentStatus, string>;

export const DOCUMENT_STATUS_HINTS: Partial<Record<DocumentStatus, string>> = {
  failed_analysis: "failed_analysis_hint",
};

export function normalizeDocumentStatus(value: unknown): DocumentStatus {
  const status = typeof value === "string" ? value.toLowerCase() : "";
  const parsed = documentStatusSchema.safeParse(status);
  return parsed.success ? parsed.data : "pending";
}

export interface DocumentListItem {
  id: string;
  title: string;
  status: string;
  riskScore: number | null;
  riskFlags: string[] | null;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentListResponse {
  data: DocumentListItem[];
  total: number;
  page: number;
  limit: number;
}
