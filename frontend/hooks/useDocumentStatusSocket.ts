/**
 * Live document updates over the backend's Socket.IO `/documents` namespace
 * (#1642, #1643).
 *
 * Auth is the httpOnly cookie (`withCredentials`). After connecting the hook
 * emits `subscribe:document` for the document, then forwards the server's
 * `document:status-changed` and `verification:status-changed` events. The
 * connection is closed on unmount or when the document id changes.
 */
import { useEffect, useRef } from "react";
import { io, type Socket } from "socket.io-client";
import { getApiOrigin } from "@/lib/api-config";

/** Payload the server sends for both status event types. */
export interface DocumentStatusEvent {
  documentId: string;
  status: string;
  // Present when the server knows the prior state; may be null or absent.
  previousStatus?: string | null;
  // Server-side time of the change (likely an ISO string).
  timestamp?: string;
}

/** Optional callbacks; supply only the events you care about. */
export interface DocumentStatusHandlers {
  /** Fired on `document:status-changed`. */
  onStatus?: (event: DocumentStatusEvent) => void;
  /** Fired on `verification:status-changed`. */
  onVerification?: (event: DocumentStatusEvent) => void;
}

/**
 * Subscribes to live status updates for a single document.
 *
 * @param documentId - Document to watch. If null/undefined, no socket is opened.
 * @param handlers - Event callbacks. They may change on every render without
 *   causing a reconnect (see `handlersRef` below).
 * @param baseUrl - API origin to connect to. Defaults to the configured origin;
 *   passing null disables the connection (useful in tests or SSR).
 */
export function useDocumentStatusSocket(
  documentId: string | null | undefined,
  handlers: DocumentStatusHandlers,
  baseUrl: string | null = getApiOrigin(),
): void {
  // Keep the latest handlers in a ref so the socket listeners always call the
  // current callbacks. Without this, inline handlers (new identity each
  // render) would have to be effect dependencies and would tear down and
  // recreate the connection on every render.
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    // Nothing to subscribe to yet, or no server to talk to.
    if (!documentId || !baseUrl) return;

    // Connect to the `/documents` namespace. WebSocket-only skips the HTTP
    // long-polling fallback, and withCredentials sends the httpOnly auth cookie.
    const socket: Socket = io(`${baseUrl}/documents`, {
      transports: ["websocket"],
      withCredentials: true,
    });

    // Subscribe inside `connect` rather than right after io(), so the request
    // is also re-sent after an automatic reconnect (the server-side room
    // membership is lost when the connection drops).
    socket.on("connect", () => {
      socket.emit("subscribe:document", { documentId });
    });

    // Forward server events to whichever handlers the caller provided.
    socket.on("document:status-changed", (event: DocumentStatusEvent) =>
      handlersRef.current.onStatus?.(event),
    );
    socket.on("verification:status-changed", (event: DocumentStatusEvent) =>
      handlersRef.current.onVerification?.(event),
    );

    // Cleanup runs on unmount and whenever documentId/baseUrl changes.
    return () => {
      // Tell the server we're done so it can leave the room promptly.
      socket.emit("unsubscribe:document", { documentId });
      // Remove all listeners first so no late event fires into a stale handler.
      socket.off();
      socket.disconnect();
    };
  }, [documentId, baseUrl]);
}
