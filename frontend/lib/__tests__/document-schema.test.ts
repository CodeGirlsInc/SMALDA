import {
  DOCUMENT_STATUS_HINTS,
  DOCUMENT_STATUS_LABELS,
  documentStatusSchema,
  normalizeDocumentStatus,
} from "@/lib/schemas/document";

describe("document status schema", () => {
  it("accepts failed_analysis and exposes its label and retry hint", () => {
    expect(documentStatusSchema.parse("failed_analysis")).toBe("failed_analysis");
    expect(DOCUMENT_STATUS_LABELS.failed_analysis).toBe("failed_analysis");
    expect(DOCUMENT_STATUS_HINTS.failed_analysis).toBe("failed_analysis_hint");
  });

  it("normalizes backend status casing to the shared status values", () => {
    expect(normalizeDocumentStatus("FAILED_ANALYSIS")).toBe("failed_analysis");
    expect(normalizeDocumentStatus("unknown")).toBe("pending");
  });
});
