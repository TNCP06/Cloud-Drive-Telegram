import "server-only";
import { cookies } from "next/headers";
import { getDriveItemById, getDriveShell, getDriveViewItems } from "./items";
import { parseLayoutPrefs, PREFS_COOKIE, type LayoutPrefs } from "./layoutPrefs";
import type { DriveFile, DriveScopeResponse, DriveShell, DriveSpace, DriveView } from "./types";

export type RawSearchParams = Record<string, string | string[] | undefined>;

const VALID_VIEWS = new Set<DriveView>(["all", "recent", "watched", "starred", "trash", "tag"]);

function firstParam(sp: RawSearchParams, key: string): string | undefined {
  const v = sp[key];
  return Array.isArray(v) ? v[0] : v;
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function decodeCookiePrefs(raw: string | undefined): LayoutPrefs {
  if (!raw) return parseLayoutPrefs(null);
  try {
    return parseLayoutPrefs(decodeURIComponent(raw));
  } catch {
    return parseLayoutPrefs(raw);
  }
}

export interface InitialDrivePageData {
  initialShell: DriveShell;
  initialScope: DriveScopeResponse;
  initialView: DriveView;
  initialFolderId: number | null;
  initialTag: number | null;
  initialQuery: string;
  initialPreviewId: number | null;
  initialPreviewItem: DriveFile | null;
  initialPrefs: LayoutPrefs;
}

export async function loadInitialDrivePage(
  space: DriveSpace,
  defaultView: DriveView,
  searchParams: RawSearchParams
): Promise<InitialDrivePageData> {
  const jar = await cookies();
  const initialPrefs = decodeCookiePrefs(jar.get(PREFS_COOKIE)?.value);

  const rawView = firstParam(searchParams, "view") as DriveView | undefined;
  const rawTag = parsePositiveInt(firstParam(searchParams, "tag"));
  let initialView: DriveView = defaultView;
  if (defaultView !== "trash") {
    if (rawView && VALID_VIEWS.has(rawView)) initialView = rawView;
    else if (rawTag != null) initialView = "tag";
  }

  let initialFolderId =
    initialView === "all" || initialView === "trash"
      ? parsePositiveInt(firstParam(searchParams, "folder"))
      : null;
  const initialTag = initialView === "tag" ? rawTag : null;
  const initialQuery = (firstParam(searchParams, "q") ?? "").trim();
  const initialPreviewId = parsePositiveInt(firstParam(searchParams, "preview"));

  const layoutKey = initialView === "all" ? String(initialFolderId ?? "root") : initialView;
  const folderSort = initialPrefs.folderSorts[layoutKey];
  const defaultSortForView =
    initialView === "watched" ? "watched" : initialView === "recent" ? "modified" : initialPrefs.sort;
  const defaultOrderForView =
    initialView === "watched" || initialView === "recent" ? "desc" : initialPrefs.sortOrder;
  const sort = folderSort?.sort || defaultSortForView;
  const sortOrder = folderSort?.sortOrder || defaultOrderForView;

  const [initialShell, fetchedScope] = await Promise.all([
    getDriveShell(space),
    getDriveViewItems({
      space,
      view: initialView,
      folderId: initialFolderId,
      tagId: initialTag,
      query: initialQuery,
      sort,
      sortOrder,
    }),
  ]);
  let initialScope = fetchedScope;

  if (initialFolderId != null) {
    const expectTrash = initialView === "trash";
    const valid = initialShell.folders.some(
      (f) => f.id === initialFolderId && f.trashed === expectTrash
    );
    if (!valid) {
      initialFolderId = null;
      initialScope = await getDriveViewItems({
        space,
        view: initialView,
        folderId: null,
        tagId: initialTag,
        query: initialQuery,
        sort,
        sortOrder,
      });
    }
  }

  let initialPreviewItem: DriveFile | null = null;
  if (initialPreviewId != null && !initialScope.files.some((f) => f.id === initialPreviewId)) {
    initialPreviewItem = await getDriveItemById(initialPreviewId, space);
  }

  return {
    initialShell,
    initialScope,
    initialView,
    initialFolderId,
    initialTag,
    initialQuery,
    initialPreviewId,
    initialPreviewItem,
    initialPrefs,
  };
}
