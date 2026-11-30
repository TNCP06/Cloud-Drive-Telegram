"use client";

import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

type Options = {
  /** Debounce window for coalescing bursty events (default 400ms). */
  debounceMs?: number;
  /**
   * Extra gate for a refresh (e.g. skip while an optimistic mutation is mid-flight so it can't
   * clobber in-progress client state). Returning false skips the refresh; absent = always allow.
   */
  canRefresh?: () => boolean;
  /** While true, incoming events are queued and flushed automatically when unpaused. */
  paused?: boolean;
};

/**
 * Subscribe to the shared `/api/events` SSE stream and `router.refresh()` on the named event, so
 * writes from the bot / history-index / other browser sessions appear live without polling.
 *
 * Hardened for flaky and mobile networks — the source of the console's `ERR_QUIC_PROTOCOL_ERROR`
 * (`QUIC_NETWORK_IDLE_TIMEOUT` / `QUIC_TOO_MANY_RTOS`) and `ERR_NAME_NOT_RESOLVED` spam on
 * `/api/events`:
 *   - Holds a connection ONLY while the tab is visible AND the device is online. A backgrounded
 *     tab closes its socket and an offline tab opens none.
 *   - Compares server sequence numbers on reconnect/`ready` so missed notifications during a brief
 *     alt-tab (e.g. switching to Telegram to upload a file for 5s) trigger an immediate catch-up
 *     refresh, while idle tab switches trigger zero wasted RSC requests.
 *   - Queues events received while `paused` (e.g. while PreviewDrawer is open) and flushes once
 *     resumed.
 */
export function useLiveRefresh(
  eventName: string,
  { debounceMs = 400, canRefresh, paused = false }: Options = {},
) {
  const router = useRouter();
  const canRefreshRef = useRef(canRefresh);
  canRefreshRef.current = canRefresh;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const lastSeenSeqRef = useRef<number | null>(null);
  const pendingRefreshRef = useRef(false);

  useEffect(() => {
    if (!paused && pendingRefreshRef.current && document.visibilityState === "visible") {
      if (canRefreshRef.current?.() ?? true) {
        pendingRefreshRef.current = false;
        router.refresh();
      }
    }
  }, [paused, router]);

  useEffect(() => {
    let es: EventSource | null = null;
    let debounce: ReturnType<typeof setTimeout> | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let stopped = false;
    let disconnectedAt = 0;

    const isVisible = () => document.visibilityState === "visible";
    const allowed = () => !pausedRef.current && (canRefreshRef.current?.() ?? true);

    const runOrQueueRefresh = () => {
      if (isVisible() && allowed()) {
        pendingRefreshRef.current = false;
        router.refresh();
      } else {
        pendingRefreshRef.current = true;
      }
    };

    const refreshSoon = () => {
      if (debounce) return;
      debounce = setTimeout(() => {
        debounce = null;
        runOrQueueRefresh();
      }, debounceMs);
    };

    const closeStream = () => {
      if (es) {
        es.close();
        es = null;
        disconnectedAt = Date.now();
      }
      if (retry) {
        clearTimeout(retry);
        retry = null;
      }
    };

    const connect = () => {
      if (stopped || es || retry) return;
      if (!isVisible()) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      try {
        es = new EventSource("/api/events");
      } catch {
        return;
      }
      es.addEventListener("open", () => {
        attempt = 0;
      });
      es.addEventListener("ready", (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data || "{}") as Record<string, unknown>;
          const seqKey = eventName === "upload" ? "upload" : "drive";
          const serverSeq = Number(parsed[seqKey]);
          if (Number.isFinite(serverSeq) && serverSeq > 0) {
            if (lastSeenSeqRef.current !== null && serverSeq !== lastSeenSeqRef.current) {
              runOrQueueRefresh();
            }
            lastSeenSeqRef.current = serverSeq;
          }
        } catch {
          /* ignore non-JSON ready payloads */
        }
      });
      es.addEventListener(eventName, (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data || "{}") as Record<string, unknown>;
          const serverSeq = Number(parsed.seq);
          if (Number.isFinite(serverSeq) && serverSeq > 0) {
            lastSeenSeqRef.current = serverSeq;
          }
        } catch {
          /* plain payload */
        }
        refreshSoon();
      });
      es.addEventListener("error", () => {
        if (es) {
          es.close();
          es = null;
          disconnectedAt = Date.now();
        }
        if (stopped || retry) return;
        const delay = Math.min(30000, 1000 * 2 ** attempt) + Math.random() * 1000;
        attempt += 1;
        retry = setTimeout(() => {
          retry = null;
          connect();
        }, delay);
      });
    };

    const onVisibility = () => {
      if (isVisible()) {
        if (
          lastSeenSeqRef.current === null &&
          disconnectedAt > 0 &&
          Date.now() - disconnectedAt > 60000
        ) {
          runOrQueueRefresh();
        }
        disconnectedAt = 0;
        attempt = 0;
        connect();
      } else {
        closeStream();
      }
    };
    const onOnline = () => {
      attempt = 0;
      connect();
    };

    connect();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", closeStream);

    return () => {
      stopped = true;
      closeStream();
      if (debounce) clearTimeout(debounce);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", closeStream);
    };
  }, [router, eventName, debounceMs]);
}
