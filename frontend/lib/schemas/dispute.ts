import { z } from "zod";
import { apiContracts } from "@/lib/api-contracts";

const disputeContract = apiContracts.dispute;

function contractUuidSchema(format: string, message?: string) {
  if (format !== "uuid") {
    throw new Error(`Unsupported UUID format: ${format}`);
  }
  return message ? z.string().uuid({ message }) : z.string().uuid();
}

export const DISPUTE_DESCRIPTION_UX_MIN_LENGTH =
  disputeContract.description.minLength;
export const DISPUTE_DESCRIPTION_MAX_LENGTH = disputeContract.description.maxLength;
export const disputeStatusValues = disputeContract.statuses;
export const disputeResolutionValues = [
  "UPHELD",
  "REJECTED",
  "WITHDRAWN",
] as const;
export type DisputeResolution = (typeof disputeResolutionValues)[number];

export type DisputeStatus =
  | "open"
  | "in_review"
  | "resolved"
  | "dismissed";

export const disputeStatusSchema = z.custom<DisputeStatus>(
  (value) =>
    typeof value === "string" && disputeStatusValues.includes(value),
  { message: "errors.dispute.status" },
);

export const createDisputeSchema = z.object({
  documentId: contractUuidSchema(
    disputeContract.documentId.format,
    "errors.dispute.documentIdUuid",
  ),
  description: z
    .string()
    .min(disputeContract.description.minLength, {
      message: "errors.dispute.descriptionRequired",
    })
    .max(disputeContract.description.maxLength, {
      message: "errors.dispute.descriptionTooLong",
    }),
});

export const disputeReasonSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1),
});

export const disputeResponseSchema = z.object({
  id: z.string().uuid(),
  documentId: contractUuidSchema(disputeContract.documentId.format),
  documentTitle: z.string().nullable().optional(),
  // Responses stay lenient: disputes filed before the limits may be shorter.
  description: z.string().min(1),
  reason: disputeReasonSchema.nullable(),
  status: disputeStatusSchema,
  filedBy: z.string().uuid(),
  createdAt: z.string(),
});

export const disputeListResponseSchema = z.object({
  data: z.array(disputeResponseSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive().optional(),
  limit: z.number().int().positive().optional(),
  totalPages: z.number().int().nonnegative().optional(),
});

export type DisputeReason = z.infer<typeof disputeReasonSchema>;
export type DisputeResponse = z.infer<typeof disputeResponseSchema>;
export type DisputeListResponse = z.infer<typeof disputeListResponseSchema>;
export type CreateDisputeInput = z.infer<typeof createDisputeSchema>;
