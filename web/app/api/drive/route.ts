import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { isAppAuthenticated } from "@/lib/apiAuth";
import { canReadSpace } from "@/lib/resourceAuth";
import { DRIVE_PAGE_SIZE, getDriveShell, getDriveViewItems } from "@/lib/items";
import type { DriveSpace, DriveView } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_VIEWS = new Set<DriveView>(["all", "recent", "watched", "starred", "trash", "tag"]);
const VALID_SORTS = new Set(["modified", "watched", "added", "name", "size", "kind"]);

function parsePositiveInt(raw: string | null): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function GET(req: NextRequest) {
  if (!(await isAppAuthenticated())) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  const sp = req.nextUrl.searchParams;
  const space: DriveSpace = sp.get("space") === "private" ? "private" : "main";
  if (space === "private" && !(await canReadSpace(1))) {
    return NextResponse.json({ error: "Forbidden." }, { status: 403 });
  }

  const rawView = sp.get("view") as DriveView | null;
  const view: DriveView = rawView && VALID_VIEWS.has(rawView) ? rawView : "all";
  const folderId = parsePositiveInt(sp.get("folder"));
  const tagId = parsePositiveInt(sp.get("tag"));
  const query = (sp.get("q") ?? "").trim();
  const rawSort = sp.get("sort") ?? "modified";
  const sort = VALID_SORTS.has(rawSort) ? rawSort : "modified";
  const sortOrder = sp.get("order") === "asc" ? "asc" : "desc";
  const offset = Math.max(0, Number(sp.get("offset") ?? "0") || 0);
  const limit = Math.max(1, Math.min(1000, Number(sp.get("limit") ?? DRIVE_PAGE_SIZE) || DRIVE_PAGE_SIZE));
  const withShell = sp.get("withShell") === "1";

  const [scope, shell] = await Promise.all([
    getDriveViewItems({ space, view, folderId, tagId, query, sort, sortOrder, offset, limit }),
    withShell ? getDriveShell(space) : Promise.resolve(undefined),
  ]);

  return NextResponse.json(
    { ...scope, ...(shell ? { shell } : {}) },
    { headers: { "Cache-Control": "no-store, must-revalidate" } }
  );
}
