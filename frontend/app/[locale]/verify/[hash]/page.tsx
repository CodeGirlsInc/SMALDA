"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { request } from "@/lib/api-client";
import { apiUrl } from "@/lib/api-config";
import { stellarTxUrl } from "@/lib/stellar";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface VerificationResult {
  verified: boolean;
  revoked?: boolean;
  message?: string;
  revokedAt?: string | null;
  verificationStatus?: string | null;
  documentStatus?: string | null;
  stellarTxHash?: string;
  stellarLedger?: number;
  anchoredAt?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const HASH_REGEX = /^[a-fA-F0-9]{64}$/;

/** Simple client-side SHA-256 hash validation (64 hex chars). */
function isMalformedHash(hash: string): boolean {
  return !HASH_REGEX.test(hash.trim());
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function PublicVerifyPage() {
  const params = useParams<{ hash: string }>();
  const hash = params.hash;
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [invalid, setInvalid] = useState(false);
  const [loading, setLoading] = useState(true);
  const [hashing, setHashing] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [displayHash, setDisplayHash] = useState(hash);
  const [result, setResult] = useState<VerificationResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const verify = useCallback(async (hashToVerify: string) => {
    if (!hashToVerify) return;
    const trimmed = hashToVerify.trim();

    // Reject malformed hashes client-side before hitting the API.
    if (isMalformedHash(trimmed)) {
      setInvalid(true);
      setLoading(false);
      setResult(null);
      return;
    }
    setInvalid(false);
    setLoading(true);
    setError(null);
    setResult(null);

    try {
      // Public endpoint — no authentication required (BE-107).
      const data = await request<VerificationResult>(
        apiUrl(`/verify/${trimmed}`),
        { anonymous: true },
      );
      setResult(data);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Verification service unavailable.",
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void verify(hash);
  }, [verify, hash]);

  async function handleFile(file: File | undefined) {
    if (!file) return;
    setHashing(true);
    setError(null);
    setResult(null);

    try {
      const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      const fileHash = Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      setDisplayHash(fileHash);
      await verify(fileHash);
    } catch {
      setError("This file could not be hashed in your browser. Try again in a secure browser context.");
      setLoading(false);
    } finally {
      setHashing(false);
    }
  }

  function handleDrop(event: React.DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setIsDragOver(false);
    void handleFile(event.dataTransfer.files[0]);
  }

  const shareableUrl =
    typeof window !== "undefined" ? window.location.href : "";

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(shareableUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard unavailable — ignore
    }
  }

  return (
    <main className="mx-auto max-w-xl px-4 py-10">
      <div className="text-center">
        <h1 className="text-2xl font-bold text-gray-900">Document verification</h1>
        <p className="mt-2 text-sm text-gray-500">
          Check whether a document has been recorded on the Stellar blockchain.
        </p>
      </div>

      <div className="mt-8 rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
        <div
          onDragOver={(event) => {
            event.preventDefault();
            setIsDragOver(true);
          }}
          onDragLeave={() => setIsDragOver(false)}
          onDrop={handleDrop}
          className={`rounded-lg border-2 border-dashed p-5 text-center ${
            isDragOver ? "border-blue-500 bg-blue-50" : "border-gray-300 bg-gray-50"
          }`}
        >
          <p className="text-sm font-medium text-gray-800">Verify using a document file</p>
          <p className="mt-1 text-xs text-gray-600">
            Drop a file here or choose one. It is hashed in your browser and never uploaded.
          </p>
          <input
            ref={fileInputRef}
            type="file"
            className="sr-only"
            aria-label="Choose a document to verify"
            onChange={(event) => {
              void handleFile(event.currentTarget.files?.[0]);
              event.currentTarget.value = "";
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={hashing}
            className="mt-3 rounded-md bg-gray-800 px-3 py-2 text-sm font-medium text-white hover:bg-gray-700 disabled:opacity-50"
          >
            {hashing ? "Hashing file…" : "Choose file"}
          </button>
          {displayHash && displayHash !== hash && (
            <p className="mt-3 break-all font-mono text-xs text-gray-600" aria-live="polite">
              SHA-256: {displayHash}
            </p>
          )}
        </div>

        {/* Malformed hash — client-side message before hitting the API */}
        {invalid && (
          <div role="alert" className="rounded-lg bg-red-50 p-4 text-sm text-red-700">
            <p className="font-medium">Invalid hash format</p>
            <p className="mt-1">
              A document hash must be a 64-character hexadecimal SHA-256 value
              (characters 0-9 and a-f).
            </p>
          </div>
        )}

        {(loading || hashing) && (
          <p role="status" aria-live="polite" className="text-sm text-gray-500">
            {hashing ? "Hashing file locally…" : "Checking the Stellar ledger…"}
          </p>
        )}

        {error && !invalid && (
          <div role="alert" className="rounded-lg bg-red-50 p-4 text-sm text-red-700">
            <p>{error}</p>
            <button
              onClick={() => void verify(displayHash)}
              className="mt-2 text-sm font-medium text-red-700 underline"
            >
              Retry
            </button>
          </div>
        )}

        {result && !invalid && !error && (
          <div>
            {result.revoked || result.documentStatus === "revoked" || result.documentStatus === "rejected" ? (
              <div className="text-center" data-testid="revoked-result">
                <span
                  aria-hidden="true"
                  className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-amber-100 text-amber-600"
                >
                  <svg
                    className="h-8 w-8"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M12 9v4m0 4h.01M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z"
                    />
                  </svg>
                </span>
                <h2 className="mt-3 text-lg font-bold text-amber-700">
                  Revoked
                </h2>
                <p className="mt-1 text-sm text-gray-500">
                  {result.message ??
                    "This document was previously recorded but verification has been revoked."}
                </p>
                {result.revokedAt && (
                  <p className="mt-2 text-xs text-gray-500">
                    Revoked on {new Date(result.revokedAt).toLocaleString()}
                  </p>
                )}
              </div>
            ) : result.verified ? (
              <div className="text-center">
                <span
                  aria-hidden="true"
                  className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-green-100 text-green-600"
                >
                  <svg
                    className="h-8 w-8"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={2.5}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M5 13l4 4L19 7"
                    />
                  </svg>
                </span>
                <h2 className="mt-3 text-lg font-bold text-green-700">
                  Verified on Stellar
                </h2>
                <p className="mt-1 text-sm text-gray-500">
                  This document hash has a confirmed record on the Stellar
                  blockchain.
                </p>

                <dl className="mt-6 space-y-3 text-left">
                  {result.stellarTxHash && (
                    <div>
                      <dt className="text-xs font-medium text-gray-500">
                        Stellar transaction hash
                      </dt>
                      <dd>
                        <a
                          href={stellarTxUrl(result.stellarTxHash)}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="font-mono text-sm text-blue-600 underline break-all hover:text-blue-800"
                        >
                          {result.stellarTxHash}
                        </a>
                      </dd>
                    </div>
                  )}
                  {result.stellarLedger != null && (
                    <div>
                      <dt className="text-xs font-medium text-gray-500">Ledger</dt>
                      <dd className="text-sm text-gray-800">
                        #{result.stellarLedger}
                      </dd>
                    </div>
                  )}
                  {result.anchoredAt && (
                    <div>
                      <dt className="text-xs font-medium text-gray-500">
                        Anchored at
                      </dt>
                      <dd className="text-sm text-gray-800">
                        {new Date(result.anchoredAt).toLocaleString()}
                      </dd>
                    </div>
                  )}
                </dl>
              </div>
            ) : (
              <div className="text-center">
                <span
                  aria-hidden="true"
                  className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-gray-100 text-gray-500"
                >
                  <svg
                    className="h-8 w-8"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M6 18L18 6M6 6l12 12"
                    />
                  </svg>
                </span>
                <h2 className="mt-3 text-lg font-bold text-gray-700">
                  Not verified
                </h2>
                <p className="mt-1 text-sm text-gray-500">
                  {result.message ??
                    "No on-chain record was found for this document hash."}
                </p>
              </div>
            )}

            {/* Copyable / shareable URL */}
            <div className="mt-6 border-t border-gray-100 pt-4">
              <p className="text-xs font-medium text-gray-500">
                Share this verification
              </p>
              <div className="mt-2 flex items-center gap-2">
                <input
                  readOnly
                  value={shareableUrl}
                  aria-label="Shareable verification URL"
                  className="flex-1 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 font-mono text-xs text-gray-700"
                />
                <button
                  onClick={handleCopy}
                  className="shrink-0 rounded-lg bg-gray-200 px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-300"
                >
                  {copied ? "✓" : "Copy"}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Plain-language explanation for non-technical visitors */}
      <div className="mt-6 rounded-xl border border-blue-100 bg-blue-50 p-5">
        <h3 className="text-sm font-semibold text-blue-800">
          What does &ldquo;verified on Stellar&rdquo; mean?
        </h3>
        <p className="mt-2 text-sm leading-relaxed text-blue-700">
          When a document is verified, a cryptographic fingerprint (hash) of it
          was permanently written to the Stellar blockchain — a public,
          tamper-proof ledger that anyone can inspect. This lets a third party,
          such as a bank officer or buyer, independently confirm that the
          document&rsquo;s contents have not been altered since it was
          registered.
        </p>
      </div>
    </main>
  );
}
