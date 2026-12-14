import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { isAppAuthenticated } from "@/lib/apiAuth";
import { canReadSpace } from "@/lib/resourceAuth";

// Cover thumbnail (first part) of an item, served as a CACHEABLE image instead of being
// embedded as base64 in the main page payload. The grid now ships only a tiny URL per item, so
// the initial load stays small no matter how large the library grows; the browser then HTTP-caches
// each thumbnail and — combined with native lazy-loading on the <img> — fetches only the covers
// actually scrolled into view. Auth is enforced upstream by middleware (this path isn't excluded).
export const runtime = "nodejs";

// Quantized variants only: prevents arbitrary ?w= cache-busting / CPU DoS while keeping
// PreviewDrawer and DetailsPane on the untouched full-resolution DB image (no ?w=).
const ALLOWED_WIDTHS = new Set([128, 400]);
const MAX_CACHE_ENTRIES = 256;
const MAX_CACHE_BYTES = 6 * 1024 * 1024;
const WEBP_QUALITY = 74;
const WEBP_EFFORT = 2;

type CachedThumb = { buf: Uint8Array; mime: string };

const variantCache = new Map<string, CachedThumb>();
let variantCacheBytes = 0;
const inflight = new Map<string, Promise<CachedThumb>>();
let resizeChain: Promise<void> = Promise.resolve();

type SharpFn = typeof import("sharp")["default"];
let sharpPromise: Promise<SharpFn | null> | null = null;

async function getSharp(): Promise<SharpFn | null> {
  if (!sharpPromise) {
    sharpPromise = import("sharp")
      .then((mod) => {
        const fn = (mod.default ?? (mod as unknown as SharpFn)) as SharpFn;
        // Keep libvips strictly single-threaded with internal memory cache disabled so
        // 2-vCPU / 2GB hosts never starve SSR, streaming, or PostgreSQL.
        fn.concurrency(1);
        fn.cache(false);
        return fn;
      })
      .catch(() => null);
  }
  return sharpPromise;
}

function cacheGet(key: string): CachedThumb | null {
  const hit = variantCache.get(key);
  if (!hit) return null;
  variantCache.delete(key);
  variantCache.set(key, hit);
  return hit;
}

function cacheSet(key: string, val: CachedThumb): void {
  const existing = variantCache.get(key);
  if (existing) {
    variantCacheBytes -= existing.buf.byteLength;
    variantCache.delete(key);
  }
  if (val.buf.byteLength > MAX_CACHE_BYTES / 4) return;
  variantCache.set(key, val);
  variantCacheBytes += val.buf.byteLength;
  while (variantCache.size > MAX_CACHE_ENTRIES || variantCacheBytes > MAX_CACHE_BYTES) {
    const oldest = variantCache.keys().next().value;
    if (oldest === undefined) break;
    const evicted = variantCache.get(oldest);
    variantCache.delete(oldest);
    if (evicted) variantCacheBytes -= evicted.buf.byteLength;
  }
}

function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const task = resizeChain.then(fn, fn);
  resizeChain = task.then(
    () => undefined,
    () => undefined
  );
  return task;
}

async function getResizedVariant(
  key: string,
  origBase64: string,
  origMime: string,
  width: number
): Promise<CachedThumb> {
  const cached = cacheGet(key);
  if (cached) return cached;

  const pending = inflight.get(key);
  if (pending) return pending;

  const job = runSerialized(async (): Promise<CachedThumb> => {
    const recheck = cacheGet(key);
    if (recheck) return recheck;

    const origBuf = Buffer.from(origBase64, "base64");
    const fallback: CachedThumb = { buf: new Uint8Array(origBuf), mime: origMime };
    const sharp = await getSharp();
    if (!sharp) return fallback;

    try {
      const meta = await sharp(origBuf).metadata();
      const srcW = meta.width ?? 0;
      const srcH = meta.height ?? 0;
      if (srcW > 0 && srcH > 0 && srcW <= width && srcH <= width) {
        cacheSet(key, fallback);
        return fallback;
      }
      const out = await sharp(origBuf)
        .resize({ width, height: width, fit: "inside", withoutEnlargement: true })
        .webp({ quality: WEBP_QUALITY, effort: WEBP_EFFORT })
        .toBuffer();
      const result: CachedThumb = { buf: new Uint8Array(out), mime: "image/webp" };
      cacheSet(key, result);
      return result;
    } catch {
      return fallback;
    }
  }).finally(() => {
    inflight.delete(key);
  });

  inflight.set(key, job);
  return job;
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ itemId: string }> }
) {
  if (!(await isAppAuthenticated())) return new NextResponse("Unauthorized", { status: 401 });
  const { itemId } = await params;
  const id = Number(itemId);
  if (!Number.isInteger(id) || id <= 0) {
    return new NextResponse("Bad request", { status: 400 });
  }

  const rawW = Number(req.nextUrl.searchParams.get("w"));
  const width = ALLOWED_WIDTHS.has(rawW) ? rawW : null;

  // Cover = thumbnail of the item's FIRST part (album = smallest channel_msg_id).
  // Combined with authorization check in a single query to eliminate pool lock contention.
  const rs = await db.execute({
    sql: `SELECT i.is_private AS is_private, i.deleted_at AS deleted_at, t.mime AS mime, t.source AS source, t.data AS data
          FROM items i
          JOIN parts p ON p.item_id = i.id
          JOIN thumbnails t ON t.part_id = p.id
          WHERE i.id = ?
          ORDER BY p.channel_msg_id
          LIMIT 1`,
    args: [id],
  });
  const row = rs.rows[0];
  if (!row || !row.data || row.deleted_at != null) {
    return new NextResponse("Not found", { status: 404 });
  }

  const isPrivate = Number(row.is_private ?? 0);
  if (!(await canReadSpace(isPrivate))) {
    return new NextResponse("Not found", { status: 404 });
  }

  const dataStr = String(row.data);
  const source = String(row.source ?? "t");
  const origMime = String(row.mime || "image/jpeg");
  const etagBase = `thumb-${id}-${source}-${dataStr.length}`;
  const etag = width ? `"${etagBase}-w${width}"` : `"${etagBase}"`;
  const cacheControl = isPrivate === 1
    ? "private, max-age=86400, stale-while-revalidate=604800"
    : "public, max-age=604800, stale-while-revalidate=2592000";

  // Fast 304 response if the client already has this exact thumbnail version in cache
  const ifNoneMatch = req.headers.get("if-none-match");
  if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}` || ifNoneMatch === "*")) {
    return new NextResponse(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": cacheControl,
      },
    });
  }

  if (width) {
    const variant = await getResizedVariant(`${etagBase}:w${width}`, dataStr, origMime, width);
    return new NextResponse(Buffer.from(variant.buf), {
      status: 200,
      headers: {
        "Content-Type": variant.mime,
        ETag: etag,
        "Cache-Control": cacheControl,
      },
    });
  }

  const body = new Uint8Array(Buffer.from(dataStr, "base64"));
  return new NextResponse(body, {
    status: 200,
    headers: {
      "Content-Type": origMime,
      ETag: etag,
      "Cache-Control": cacheControl,
    },
  });
}
