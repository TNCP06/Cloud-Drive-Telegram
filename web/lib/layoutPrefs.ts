// Layout & view preferences for the drive grid (Windows-Explorer-style "View" menu).
// Persisted to localStorage (full map) AND mirrored in a compact cookie so SSR renders
// the exact saved layout/sort/sidebar state on the very first byte without layout flash.

import type { GroupKey } from "./driveView";

export type LayoutMode =
  | "xl" // Extra large icons
  | "large" // Large icons
  | "medium" // Medium icons (default)
  | "small" // Small icons
  | "list" // List (compact, column-flow names)
  | "details" // Details (sortable table)
  | "tiles" // Tiles (horizontal icon + name + type/size)
  | "content"; // Content (wide rows with metadata)

export type SortOrder = "asc" | "desc";

export interface FolderSort {
  sort: string;
  sortOrder: SortOrder;
}

export interface LayoutPrefs {
  layout: LayoutMode;
  /** Show the left navigation sidebar (desktop). */
  showSidebar: boolean;
  /** Denser spacing (smaller rows/cards/gaps). */
  compact: boolean;
  /** Always show item check boxes (vs reveal on hover). */
  showCheckboxes: boolean;
  /** Append the file extension to the displayed (title-based) name. */
  showExtensions: boolean;
  /** Wrap file and folder names across multiple lines in grid/tiles (like Windows Explorer). */
  wrapNames: boolean;
  /** Show per-card detail items (size/date/tags). Off = name only. */
  showDetailItems: boolean;
  /** Show the persistent right-hand details pane. */
  detailsPane: boolean;
  /** Active sort comparator key (one of `SORTS` in driveView). */
  sort: string;
  /** Sort direction for the active comparator. */
  sortOrder: SortOrder;
  /** Windows-Explorer-style section grouping. */
  groupBy: GroupKey;
  /** Collapse same-family archive versions into one representative card. */
  groupVersions: boolean;
  /** Per-folder layout preferences. Key is the folder ID (or 'root'), value is the layout mode. */
  folderLayouts: Record<string, LayoutMode>;
  /** Per-folder/page sort preferences. Key is the folder ID (or 'root', 'recent', 'starred', 'trash'). */
  folderSorts: Record<string, FolderSort>;
  /** Per-folder/page grouping preferences. Key is the folder ID (or 'root', 'recent', 'starred', 'trash'). */
  folderGroups: Record<string, GroupKey>;
}

export const DEFAULT_PREFS: LayoutPrefs = {
  layout: "medium",
  showSidebar: true,
  compact: false,
  showCheckboxes: false,
  showExtensions: false,
  wrapNames: true,
  showDetailItems: true,
  detailsPane: false,
  sort: "modified",
  sortOrder: "desc",
  groupBy: "none",
  groupVersions: true,
  folderLayouts: {},
  folderSorts: {},
  folderGroups: {},
};

const VALID_GROUPS: GroupKey[] = ["none", "name", "type", "tag", "modified", "size"];
const VALID_SORTS = ["modified", "added", "name", "size", "kind"];

const KEY = "tcd_layout";
export const PREFS_COOKIE = "tcd_prefs";
const MAX_COOKIE_FOLDER_OVERRIDES = 40;

const VALID_LAYOUTS: LayoutMode[] = [
  "xl", "large", "medium", "small", "list", "details", "tiles", "content",
];

/** Parse serialized preferences safely; safe for both SSR cookies and client localStorage. */
export function parseLayoutPrefs(raw: string | null | undefined): LayoutPrefs {
  if (!raw) return DEFAULT_PREFS;
  try {
    const parsed = JSON.parse(raw) as Partial<LayoutPrefs>;
    const merged: LayoutPrefs = {
      ...DEFAULT_PREFS,
      ...parsed,
      folderLayouts: { ...(parsed.folderLayouts || {}) },
      folderSorts: { ...(parsed.folderSorts || {}) },
      folderGroups: { ...(parsed.folderGroups || {}) },
    };
    if (!VALID_LAYOUTS.includes(merged.layout)) merged.layout = DEFAULT_PREFS.layout;
    if (typeof merged.wrapNames !== "boolean") merged.wrapNames = DEFAULT_PREFS.wrapNames;
    if (typeof merged.showSidebar !== "boolean") merged.showSidebar = DEFAULT_PREFS.showSidebar;
    if (typeof merged.compact !== "boolean") merged.compact = DEFAULT_PREFS.compact;
    if (typeof merged.showCheckboxes !== "boolean") merged.showCheckboxes = DEFAULT_PREFS.showCheckboxes;
    if (typeof merged.showExtensions !== "boolean") merged.showExtensions = DEFAULT_PREFS.showExtensions;
    if (typeof merged.showDetailItems !== "boolean") merged.showDetailItems = DEFAULT_PREFS.showDetailItems;
    if (typeof merged.detailsPane !== "boolean") merged.detailsPane = DEFAULT_PREFS.detailsPane;
    if (typeof merged.groupVersions !== "boolean") merged.groupVersions = DEFAULT_PREFS.groupVersions;
    if (!VALID_GROUPS.includes(merged.groupBy)) merged.groupBy = DEFAULT_PREFS.groupBy;
    if (!VALID_SORTS.includes(merged.sort)) merged.sort = DEFAULT_PREFS.sort;
    if (merged.sortOrder !== "asc" && merged.sortOrder !== "desc") merged.sortOrder = DEFAULT_PREFS.sortOrder;

    for (const [k, v] of Object.entries(merged.folderLayouts)) {
      if (!VALID_LAYOUTS.includes(v)) delete merged.folderLayouts[k];
    }
    for (const [k, v] of Object.entries(merged.folderSorts)) {
      if (!v || !VALID_SORTS.includes(v.sort) || (v.sortOrder !== "asc" && v.sortOrder !== "desc")) {
        delete merged.folderSorts[k];
      }
    }
    for (const [k, v] of Object.entries(merged.folderGroups)) {
      if (!v || !VALID_GROUPS.includes(v)) {
        delete merged.folderGroups[k];
      }
    }
    return merged;
  } catch {
    return DEFAULT_PREFS;
  }
}

function tailEntries<T>(rec: Record<string, T>, max: number): Record<string, T> {
  const entries = Object.entries(rec);
  if (entries.length <= max) return rec;
  return Object.fromEntries(entries.slice(-max));
}

function writePrefsCookie(prefs: LayoutPrefs): void {
  if (typeof document === "undefined") return;
  try {
    const compact: LayoutPrefs = {
      ...prefs,
      folderLayouts: tailEntries(prefs.folderLayouts, MAX_COOKIE_FOLDER_OVERRIDES),
      folderSorts: tailEntries(prefs.folderSorts, MAX_COOKIE_FOLDER_OVERRIDES),
      folderGroups: tailEntries(prefs.folderGroups, MAX_COOKIE_FOLDER_OVERRIDES),
    };
    const encoded = encodeURIComponent(JSON.stringify(compact));
    if (encoded.length <= 3600) {
      document.cookie = `${PREFS_COOKIE}=${encoded}; path=/; max-age=31536000; SameSite=Lax`;
    }
  } catch {
    /* ignore cookie failures */
  }
}

/** Read saved prefs (merged over defaults). Returns defaults on SSR / parse error. */
export function loadPrefs(): LayoutPrefs {
  if (typeof window === "undefined") return DEFAULT_PREFS;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULT_PREFS;
    const prefs = parseLayoutPrefs(raw);
    if (!document.cookie.includes(`${PREFS_COOKIE}=`)) {
      writePrefsCookie(prefs);
    }
    return prefs;
  } catch {
    return DEFAULT_PREFS;
  }
}

/** Best-effort persist (ignores quota / private-mode failures). */
export function savePrefs(prefs: LayoutPrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    /* ignore storage failures */
  }
  writePrefsCookie(prefs);
}

/** Menu icon shown on the topbar "View" button for the active layout. */
export const LAYOUT_ICON: Record<LayoutMode, string> = {
  xl: "iconsXl",
  large: "iconsLg",
  medium: "iconsMd",
  small: "iconsSm",
  list: "viewList",
  details: "viewDetails",
  tiles: "viewTiles",
  content: "viewContent",
};

export const LAYOUT_LABEL: Record<LayoutMode, string> = {
  xl: "Gallery",
  large: "Large icons",
  medium: "Medium icons",
  small: "Small icons",
  list: "List",
  details: "Details",
  tiles: "Tiles",
  content: "Content",
};
