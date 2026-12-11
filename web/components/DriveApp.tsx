"use client";

import { useCallback, useEffect, useMemo, useOptimistic, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Image from "next/image";
import { useLiveRefresh } from "@/lib/useLiveRefresh";
import { Icon } from "@/lib/icons";
import { fmtSize, fmtDate, fmtDuration } from "@/lib/format";
import { TAG_COLORS } from "@/lib/kinds";
import type {
  DriveFile,
  DriveScopeResponse,
  DriveShell,
  DriveSpace,
  DriveView,
  Folder,
  FolderStat,
  Tag,
  WatchProgress,
} from "@/lib/types";
import { buildScopeKey } from "@/lib/driveScope";
import {
  type GroupKey,
  GROUP_OPTIONS,
  buildGroups,
  SORTS,
  fileReducer,
  folderReducer,
} from "@/lib/driveView";
import { parseMediaQuality, QUALITY_TOKEN } from "@/lib/version";
import { Sidebar, type Counts, type Storage } from "./Sidebar";
import {
  FileCard,
  FileRow,
  FileTile,
  FileContent,
  FileListItem,
  FolderCard,
  FolderRow,
  FileFolderCard,
  Menu,
  MenuItem,
} from "./FileViews";
import { fileTypeFor } from "@/lib/fileType";
import { PreviewDrawer } from "./PreviewDrawer";
import { TagManager } from "./TagManager";
import { ThemeToggle } from "./ThemeToggle";
import { ViewMenu } from "./ViewMenu";
import { DetailsPane } from "./DetailsPane";
import {
  type LayoutPrefs,
  type SortOrder,
  DEFAULT_PREFS,
  loadPrefs,
  savePrefs,
  LAYOUT_ICON,
} from "@/lib/layoutPrefs";
import { SHORTCUTS, withShortcut } from "@/lib/shortcuts";
import {
  ConfirmDelete,
  ConfirmBulkDelete,
  CreateFolderModal,
  RenameFolderModal,
  MoveToFolderModal,
  UnpackModal,
  FolderDetailsModal,
  EmptyState,
  ConfirmEmptyTrash,
  ConfirmClearWatch,
  ConfirmRestore,
  KeyboardShortcutsModal,
  PinPromptModal,
} from "./DriveDialogs";
import {
  toggleFavorite,
  softDelete,
  purgeNow,
  updateMetadata,
  unpackArchive,
  getUnpackStatus,
  getActiveUnpack,
  createFolder,
  renameFolder,
  deleteFolder,
  restoreFolder,
  purgeFolderNow,
  emptyTrash,
  moveItemsToFolder,
  moveFolderToFolder,
  moveItemsPrivacy,
  moveFolderPrivacy,
  lockPrivate,
  bulkToggleFavorite,
  bulkSoftDelete,
  bulkRestore,
  bulkPurgeNow
} from "@/app/actions";
import { useUpload } from "./UploadProvider";
import { DEFAULT_PART_MB } from "@/lib/uploadClient";

type View = DriveView;
const INITIAL_RENDER_BATCH = 60;

/* ---- Unified selection keys ----
   Files and folders share one selection model so they behave identically (Ctrl/Shift
   range, arrow-nav, Ctrl+A, the floating toolbar). Item and folder IDs live in
   different tables and can collide, so every selected entry is tagged: `i:<id>` for a
   file, `f:<id>` for a folder. */
type SelKey = string;
const ik = (id: number): SelKey => `i:${id}`;
const fk = (id: number): SelKey => `f:${id}`;
const isItemKey = (k: SelKey) => k.charCodeAt(0) === 105; // 'i'
const keyId = (k: SelKey) => Number(k.slice(2));

/** Recursive content counts for a folder (excludes trashed items). */
export type { FolderStat };

// Bot deep link for download (NEXT_PUBLIC_* is available on the client).
const BOT_USERNAME = process.env.NEXT_PUBLIC_BOT_USERNAME;
const deepLink = (slug: string): string | null =>
  BOT_USERNAME ? `https://t.me/${BOT_USERNAME}?start=${slug}` : null;

/**
 * If targetFolderId is an ancestor of fromFolderId, returns the immediate child
 * folder ID under targetFolderId along the path down to fromFolderId.
 */
function findChildUnderAncestor(
  targetFolderId: number | null,
  fromFolderId: number | null,
  folderById: Map<number, Folder>
): number | null {
  if (fromFolderId == null) return null;
  let cur: number | null = fromFolderId;
  const visited = new Set<number>();
  while (cur != null) {
    if (visited.has(cur)) break;
    visited.add(cur);
    const f = folderById.get(cur);
    if (!f) break;
    if (f.parentId === targetFolderId) {
      return f.id;
    }
    cur = f.parentId;
  }
  return null;
}

type ScopeState = {
  scopeKey: string;
  files: DriveFile[];
  hasMore: boolean;
  totalCount: number;
  sortKey: string;
};

export interface DriveAppProps {
  initialShell: DriveShell;
  initialScope: DriveScopeResponse;
  initialView?: View;
  initialFolderId?: number | null;
  initialTag?: number | null;
  initialQuery?: string;
  initialPreviewId?: number | null;
  initialPreviewItem?: DriveFile | null;
  initialPrefs?: LayoutPrefs;
  space?: DriveSpace;
  // Whether the current request already carries a valid Private unlock cookie (the
  // server checks it; this only decides whether the UI prompts for the PIN first).
  privUnlocked?: boolean;
}

export function DriveApp({
  initialShell,
  initialScope,
  initialView = "all",
  initialFolderId = null,
  initialTag = null,
  initialQuery = "",
  initialPreviewId = null,
  initialPreviewItem = null,
  initialPrefs = DEFAULT_PREFS,
  space = "main",
  privUnlocked = false,
}: DriveAppProps) {
  const router = useRouter();
  const isPrivate = space === "private";
  const [view, setView] = useState<View>(initialView);
  const [activeTag, setActiveTag] = useState<number | null>(initialTag);
  const [currentFolderId, setCurrentFolderId] = useState<number | null>(initialFolderId);
  const [searchInputValue, setSearchInputValue] = useState(initialQuery);
  const [query, setQuery] = useState(initialQuery);
  const [previewId, setPreviewId] = useState<number | null>(initialPreviewId);
  const [renderLimit, setRenderLimit] = useState(INITIAL_RENDER_BATCH);
  const [loadingScope, setLoadingScope] = useState(false);
  const [showScopeLoader, setShowScopeLoader] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  /* ---- layout & view preferences (persisted to localStorage + SSR cookie) ---- */
  const [prefs, setPrefs] = useState<LayoutPrefs>(initialPrefs);
  const [viewMenu, setViewMenu] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const saved = loadPrefs();
    setPrefs((prev) => (JSON.stringify(prev) === JSON.stringify(saved) ? prev : saved));
  }, []);
  const updatePrefs = (patch: Partial<LayoutPrefs> | ((prev: LayoutPrefs) => Partial<LayoutPrefs>)) =>
    setPrefs((p) => {
      const resolved = typeof patch === "function" ? patch(p) : patch;
      const next = { ...p, ...resolved };
      savePrefs(next);
      return next;
    });

  const currentLayoutKey = view === "all" ? (currentFolderId?.toString() || "root") : view;
  const layout = prefs.folderLayouts?.[currentLayoutKey] || prefs.layout;

  // Scoped sort & group: check per-folder/page override first, then fallback to view default or global prefs.
  const activeFolderSort = prefs.folderSorts?.[currentLayoutKey];
  const defaultSortForView = (v: View) => (v === "watched" ? "watched" : v === "recent" ? "modified" : prefs.sort);
  const defaultOrderForView = (v: View): SortOrder =>
    v === "watched" || v === "recent" ? "desc" : prefs.sortOrder;
  const sort = activeFolderSort?.sort || defaultSortForView(view);
  const sortOrder = activeFolderSort?.sortOrder || defaultOrderForView(view);

  const activeFolderGroup = prefs.folderGroups?.[currentLayoutKey];
  const groupBy = activeFolderGroup ?? (view === "recent" ? "modified" : prefs.groupBy);
  const groupVersions = prefs.groupVersions;

  const activeScopeKey = buildScopeKey({
    space,
    view,
    folderId: currentFolderId,
    tagId: activeTag,
    query,
  });
  const activeSortKey = `${sort}:${sortOrder}`;

  const [shellState, setShellState] = useState<DriveShell>(initialShell);
  const [scopeState, setScopeState] = useState<ScopeState>(() => ({
    scopeKey: initialScope.scopeKey,
    files: initialScope.files,
    hasMore: initialScope.hasMore,
    totalCount: initialScope.totalCount,
    sortKey: activeSortKey,
  }));

  // Render-time sync when Next.js Server Actions / router.refresh() deliver fresh server props.
  const [syncedProps, setSyncedProps] = useState({ shell: initialShell, scope: initialScope });
  if (syncedProps.shell !== initialShell || syncedProps.scope !== initialScope) {
    setSyncedProps({ shell: initialShell, scope: initialScope });
    setShellState(initialShell);
    if (initialScope.scopeKey === activeScopeKey) {
      setScopeState({
        scopeKey: initialScope.scopeKey,
        files: initialScope.files,
        hasMore: initialScope.hasMore,
        totalCount: initialScope.totalCount,
        sortKey: activeSortKey,
      });
      if (loadingScope) setLoadingScope(false);
    }
  }

  // Optimistic overlays — every downstream read of `files`/`folders` sees these.
  const [files, optimizeFiles] = useOptimistic(scopeState.files, fileReducer);
  const [folders, optimizeFolders] = useOptimistic(shellState.folders, folderReducer);
  const tags = shellState.tags;
  const tagMap = useMemo(() => new Map<number, Tag>(tags.map((t) => [t.id, t])), [tags]);
  const fileMap = useMemo(() => new Map<number, DriveFile>(files.map((f) => [f.id, f])), [files]);
  const folderMap = useMemo(() => new Map<number, Folder>(folders.map((f) => [f.id, f])), [folders]);

  const scopeCacheRef = useRef<Map<string, ScopeState>>(new Map());
  const scopeAbortRef = useRef<AbortController | null>(null);
  const activeScopeKeyRef = useRef(activeScopeKey);
  activeScopeKeyRef.current = activeScopeKey;
  const activeSortKeyRef = useRef(activeSortKey);
  activeSortKeyRef.current = activeSortKey;
  const navStateRef = useRef({ view, currentFolderId, activeTag, query, sort, sortOrder, previewId });
  navStateRef.current = { view, currentFolderId, activeTag, query, sort, sortOrder, previewId };

  // Avoid flashing a loading bar on fast (<120ms) folder switches.
  useEffect(() => {
    if (!loadingScope) {
      setShowScopeLoader(false);
      return;
    }
    const t = window.setTimeout(() => setShowScopeLoader(true), 120);
    return () => window.clearTimeout(t);
  }, [loadingScope]);

  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  const [sortMenu, setSortMenu] = useState<HTMLElement | null>(null);
  const [groupMenu, setGroupMenu] = useState<HTMLElement | null>(null);
  const [menu, setMenu] = useState<{ anchor: HTMLElement; item: DriveFile } | null>(null);
  const [manageTags, setManageTags] = useState(false);

  const syncUrl = useCallback(
    (
      next: {
        view: View;
        folderId: number | null;
        tagId: number | null;
        query: string;
        previewId: number | null;
      },
      mode: "push" | "replace" = "push"
    ) => {
      if (typeof window === "undefined") return;
      const url = new URL(window.location.href);
      const isTrashPage = url.pathname === "/trash";
      if (!isTrashPage && next.view !== "all") url.searchParams.set("view", next.view);
      else url.searchParams.delete("view");

      if ((next.view === "all" || next.view === "trash") && next.folderId != null) {
        url.searchParams.set("folder", String(next.folderId));
      } else {
        url.searchParams.delete("folder");
      }

      if (next.view === "tag" && next.tagId != null) url.searchParams.set("tag", String(next.tagId));
      else url.searchParams.delete("tag");

      if (next.query.trim()) url.searchParams.set("q", next.query.trim());
      else url.searchParams.delete("q");

      if (next.previewId != null) url.searchParams.set("preview", String(next.previewId));
      else url.searchParams.delete("preview");

      const state = {
        type: "drive",
        view: next.view,
        folderId: next.folderId,
        tagId: next.tagId,
        query: next.query,
        previewId: next.previewId,
      };
      if (mode === "push") window.history.pushState(state, "", url.toString());
      else window.history.replaceState(state, "", url.toString());
    },
    []
  );

  const fetchScope = useCallback(
    async (
      target: {
        view: View;
        folderId: number | null;
        tagId: number | null;
        query: string;
        sort: string;
        sortOrder: SortOrder;
      },
      opts?: { force?: boolean }
    ) => {
      const key = buildScopeKey({
        space,
        view: target.view,
        folderId: target.folderId,
        tagId: target.tagId,
        query: target.query,
      });
      const targetSortKey = `${target.sort}:${target.sortOrder}`;
      const cached = !opts?.force ? scopeCacheRef.current.get(key) : undefined;
      if (cached && (!cached.hasMore || cached.sortKey === targetSortKey)) {
        scopeAbortRef.current?.abort();
        setLoadingScope(false);
        setScopeState(cached);
        return;
      }

      scopeAbortRef.current?.abort();
      const ctl = new AbortController();
      scopeAbortRef.current = ctl;
      setLoadingScope(true);

      try {
        const qs = new URLSearchParams({
          space,
          view: target.view,
          sort: target.sort,
          order: target.sortOrder,
          offset: "0",
        });
        if (target.folderId != null) qs.set("folder", String(target.folderId));
        if (target.tagId != null) qs.set("tag", String(target.tagId));
        if (target.query.trim()) qs.set("q", target.query.trim());

        const res = await fetch(`/api/drive?${qs.toString()}`, {
          signal: ctl.signal,
          cache: "no-store",
        });
        if (res.status === 401) {
          window.location.href = `/login?from=${encodeURIComponent(window.location.pathname + window.location.search)}`;
          return;
        }
        if (!res.ok || ctl.signal.aborted) {
          if (!ctl.signal.aborted) setToast("Failed to load folder contents.");
          return;
        }
        const data = (await res.json()) as DriveScopeResponse;
        if (ctl.signal.aborted) return;

        const entry: ScopeState = {
          scopeKey: data.scopeKey,
          files: data.files,
          hasMore: data.hasMore,
          totalCount: data.totalCount,
          sortKey: targetSortKey,
        };
        const cache = scopeCacheRef.current;
        if (cache.size >= 24) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey !== undefined) cache.delete(oldestKey);
        }
        cache.set(data.scopeKey, entry);
        if (activeScopeKeyRef.current === data.scopeKey) {
          setScopeState(entry);
        }
      } catch (err) {
        if ((err as Error)?.name !== "AbortError") {
          setToast("Failed to load folder contents.");
        }
      } finally {
        if (scopeAbortRef.current === ctl) {
          setLoadingScope(false);
        }
      }
    },
    [space]
  );

  const fetchScopeRef = useRef(fetchScope);
  fetchScopeRef.current = fetchScope;

  const loadMoreServerItems = useCallback(async () => {
    if (loadingMore || !scopeState.hasMore) return;
    setLoadingMore(true);
    const cur = navStateRef.current;
    const expectedKey = activeScopeKeyRef.current;
    try {
      const qs = new URLSearchParams({
        space,
        view: cur.view,
        sort: cur.sort,
        order: cur.sortOrder,
        offset: String(scopeState.files.length),
      });
      if (cur.currentFolderId != null) qs.set("folder", String(cur.currentFolderId));
      if (cur.activeTag != null) qs.set("tag", String(cur.activeTag));
      if (cur.query.trim()) qs.set("q", cur.query.trim());

      const res = await fetch(`/api/drive?${qs.toString()}`, { cache: "no-store" });
      if (res.status === 401) {
        window.location.href = `/login?from=${encodeURIComponent(window.location.pathname + window.location.search)}`;
        return;
      }
      if (!res.ok || activeScopeKeyRef.current !== expectedKey) return;
      const data = (await res.json()) as DriveScopeResponse;
      if (activeScopeKeyRef.current !== expectedKey) return;

      setScopeState((prev) => {
        if (prev.scopeKey !== data.scopeKey) return prev;
        const seen = new Set(prev.files.map((f) => f.id));
        const merged = [...prev.files];
        for (const f of data.files) {
          if (!seen.has(f.id)) merged.push(f);
        }
        const nextEntry: ScopeState = {
          scopeKey: prev.scopeKey,
          files: merged,
          hasMore: data.hasMore,
          totalCount: data.totalCount,
          sortKey: prev.sortKey,
        };
        scopeCacheRef.current.set(prev.scopeKey, nextEntry);
        return nextEntry;
      });
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, scopeState.hasMore, scopeState.files.length, space]);

  // Seed / invalidate client cache whenever server props update (mutations or SSE drive_changed).
  useEffect(() => {
    scopeCacheRef.current.clear();
    scopeCacheRef.current.set(initialScope.scopeKey, {
      scopeKey: initialScope.scopeKey,
      files: initialScope.files,
      hasMore: initialScope.hasMore,
      totalCount: initialScope.totalCount,
      sortKey: activeSortKeyRef.current,
    });
    if (initialScope.scopeKey !== activeScopeKeyRef.current) {
      const cur = navStateRef.current;
      void fetchScopeRef.current(
        {
          view: cur.view,
          folderId: cur.currentFolderId,
          tagId: cur.activeTag,
          query: cur.query,
          sort: cur.sort,
          sortOrder: cur.sortOrder,
        },
        { force: true }
      );
    }
  }, [initialShell, initialScope]);

  // Debounce search query to keep typing at 60 FPS and avoid heavy O(N) re-sort/re-group on every keystroke.
  useEffect(() => {
    const curQ = navStateRef.current.query;
    if (searchInputValue === curQ) return;
    if (!searchInputValue) {
      setQuery("");
      setRenderLimit(INITIAL_RENDER_BATCH);
      const cur = navStateRef.current;
      syncUrl({ view: cur.view, folderId: cur.currentFolderId, tagId: cur.activeTag, query: "", previewId: cur.previewId }, "replace");
      void fetchScopeRef.current({
        view: cur.view,
        folderId: cur.currentFolderId,
        tagId: cur.activeTag,
        query: "",
        sort: cur.sort,
        sortOrder: cur.sortOrder,
      });
      return;
    }
    const timer = setTimeout(() => {
      setQuery(searchInputValue);
      setRenderLimit(INITIAL_RENDER_BATCH);
      const cur = navStateRef.current;
      syncUrl({ view: cur.view, folderId: cur.currentFolderId, tagId: cur.activeTag, query: searchInputValue, previewId: cur.previewId }, "replace");
      void fetchScopeRef.current({
        view: cur.view,
        folderId: cur.currentFolderId,
        tagId: cur.activeTag,
        query: searchInputValue,
        sort: cur.sort,
        sortOrder: cur.sortOrder,
      });
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInputValue, syncUrl]);

  const resetSearch = useCallback(() => {
    setSearchInputValue("");
    setQuery("");
  }, []);

  const setSort = (key: string, order?: SortOrder) => {
    const curKey = view === "all" ? (currentFolderId?.toString() || "root") : view;
    const nextOrder = order || prefs.folderSorts?.[curKey]?.sortOrder || (key === "name" || key === "kind" ? "asc" : "desc");
    updatePrefs((p) => ({
      sort: key,
      sortOrder: nextOrder,
      folderSorts: {
        ...(p.folderSorts || {}),
        [curKey]: { sort: key, sortOrder: nextOrder },
      },
    }));
    if (scopeState.hasMore) {
      void fetchScope({
        view,
        folderId: currentFolderId,
        tagId: activeTag,
        query,
        sort: key,
        sortOrder: nextOrder,
      }, { force: true });
    }
  };

  const setSortOrder = (next: "asc" | "desc" | ((o: "asc" | "desc") => "asc" | "desc")) => {
    const curKey = view === "all" ? (currentFolderId?.toString() || "root") : view;
    const curSort = prefs.folderSorts?.[curKey]?.sort || prefs.sort;
    const prevOrder = prefs.folderSorts?.[curKey]?.sortOrder || prefs.sortOrder;
    const nextOrder = typeof next === "function" ? next(prevOrder) : next;
    updatePrefs((p) => ({
      sortOrder: nextOrder,
      folderSorts: {
        ...(p.folderSorts || {}),
        [curKey]: { sort: curSort, sortOrder: nextOrder },
      },
    }));
    if (scopeState.hasMore) {
      void fetchScope({
        view,
        folderId: currentFolderId,
        tagId: activeTag,
        query,
        sort: curSort,
        sortOrder: nextOrder,
      }, { force: true });
    }
  };

  const setGroupBy = (key: GroupKey) =>
    updatePrefs((p) => {
      const curKey = view === "all" ? (currentFolderId?.toString() || "root") : view;
      return {
        groupBy: key,
        folderGroups: {
          ...(p.folderGroups || {}),
          [curKey]: key,
        },
      };
    });

  const [folderHistory, setFolderHistory] = useState<(number | null)[]>([]);
  const [showCreateFolder, setShowCreateFolder] = useState(false);

  // One-click upload (global queue from UploadProvider). The Upload button picks
  // files/folder and starts uploading immediately — no form. Big files (> ~2 GB) are
  // auto-split, everything else uploads as a single media file; titles/tags are filled
  // automatically from the filename + type.
  const { addFiles: addFilesCtx, runQueue } = useUpload();
  const [uploadMenu, setUploadMenu] = useState<HTMLElement | null>(null);
  const [showShortcutsModal, setShowShortcutsModal] = useState(false);
  const [storageOpen, setStorageOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const sortBtnRef = useRef<HTMLButtonElement>(null);
  const groupBtnRef = useRef<HTMLButtonElement>(null);
  const uploadBtnRef = useRef<HTMLButtonElement>(null);
  // Path of the folder currently open ("A/B/C"), so a one-click upload lands where the user
  // stands — the title prefix routes it through the server's folder resolution (upsert_item
  // splits titles on "/"), the same mechanism drive downloads use.
  const folderPathOf = (id: number | null): string => {
    const segs: string[] = [];
    let cur = id;
    while (cur != null) {
      const f = folderMap.get(cur);
      if (!f) break;
      segs.unshift(f.name);
      cur = f.parentId;
    }
    return segs.join("/");
  };
  const startUploadFiles = (list: FileList | null, folder: boolean) => {
    const picked = Array.from(list ?? []);
    if (!picked.length) return;
    addFilesCtx(picked, folder, {
      kind: "media",
      title: "",
      tags: "",
      partSize: DEFAULT_PART_MB,
      autoKind: true,
      folderPath: folderPathOf(currentFolderId),
    });
    runQueue();
  };
  const [showRenameFolder, setShowRenameFolder] = useState<Folder | null>(null);
  // Unified move target: any mix of items + folders (kebab → one entry; toolbar → the
  // whole selection). null = no move dialog open.
  const [moveTarget, setMoveTarget] = useState<{ itemIds: number[]; folderIds: number[] } | null>(null);
  // Cross-space moves need the Private unlock cookie; if it's absent we stash the move
  // here, ask for the PIN (PinPromptModal), and run it right after a successful unlock.
  const [privOk, setPrivOk] = useState(privUnlocked);
  const [pinMove, setPinMove] = useState<{ itemIds: number[]; folderIds: number[] } | null>(null);
  const [unpackTarget, setUnpackTarget] = useState<DriveFile | null>(null);
  // Live unpack progress pill: {itemId} drives polling; the rest is the latest status shown.
  const [unpackTrack, setUnpackTrack] = useState<
    { itemId: number; name: string; status: string; progress: number; message: string } | null
  >(null);
  const [folderMenu, setFolderMenu] = useState<{ anchor: HTMLElement; folder: Folder } | null>(null);
  // Standalone folder details popup (Alt+Enter / kebab Detail / toolbar Details).
  const [folderDetail, setFolderDetail] = useState<Folder | null>(null);

  // Private-space navigation: enter goes to the PIN-gated /private route; exit clears
  // the unlock cookie (so the PIN is required again next time) and returns to Main.
  const enterPrivate = () => router.push("/private");
  const exitPrivate = () =>
    startTransition(async () => {
      await lockPrivate();
      router.push("/");
    });

  // Keyboard navigation & roving tabindex cursor tracking
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const lastActiveElementRef = useRef<HTMLElement | null>(null);
  const lastFocusedKeyRef = useRef<string | null>(null);

  // Folder navigation focus memory: remembers the last focused entry per folder,
  // and tracks pending focus restoration when popping back up the folder tree.
  const folderMapRef = useRef(folderMap);
  folderMapRef.current = folderMap;
  const lastFolderFocusRef = useRef<Map<number | null, SelKey>>(new Map());
  const pendingRestoreKeyRef = useRef<SelKey | null>(null);

  // Type-ahead jump navigation buffer and timer
  const typeAheadBufferRef = useRef<string>("");
  const typeAheadTimeRef = useRef<number>(0);

  // Multi-select states. `selected` holds tagged keys (`i:<id>` / `f:<id>`) so files and
  // folders share one selection; the id arrays below are derived for the actions.
  const [selected, setSelected] = useState<SelKey[]>([]);
  // Anchor for Shift+click range selection (last entry single-clicked / ctrl-toggled).
  const [selectAnchor, setSelectAnchor] = useState<SelKey | null>(null);
  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const selectedItemIds = useMemo(() => selected.filter(isItemKey).map(keyId), [selected]);
  const selectedFolderIds = useMemo(
    () => selected.filter((k) => !isItemKey(k)).map(keyId),
    [selected]
  );
  const selectedAllStarred = useMemo(
    () => selectedItemIds.length > 0 && selectedItemIds.every((id) => fileMap.get(id)?.starred),
    [selectedItemIds, fileMap]
  );
  const clearSelection = () => {
    setSelected([]);
    setSelectAnchor(null);
    setFocusedKey(null);
    lastFocusedKeyRef.current = null;
  };

  const applyFolderTransition = (targetId: number | null, fromId: number | null) => {
    // 1. If transitioning up to an ancestor, restore focus to the exited child folder
    const childUnderAncestor = findChildUnderAncestor(targetId, fromId, folderMapRef.current);
    let restoreKey: SelKey | null = null;
    if (childUnderAncestor != null) {
      restoreKey = fk(childUnderAncestor);
    } else if (targetId !== fromId) {
      // 2. Otherwise check if we previously focused an item in targetId
      const lastKey = lastFolderFocusRef.current.get(targetId);
      if (lastKey) restoreKey = lastKey;
    }

    if (restoreKey) {
      pendingRestoreKeyRef.current = restoreKey;
      setFocusedKey(restoreKey);
      lastFocusedKeyRef.current = restoreKey;
      setSelected([restoreKey]);
      setSelectAnchor(restoreKey);
    } else {
      clearSelection();
    }
  };
  const applyFolderTransitionRef = useRef(applyFolderTransition);
  applyFolderTransitionRef.current = applyFolderTransition;
  const [confirmBulk, setConfirmBulk] = useState<{
    itemIds: number[];
    folderIds: number[];
    mode: "trash" | "purge";
  } | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<{
    itemIds: number[];
    folderIds: number[];
    itemName?: string;
  } | null>(null);
  const [confirmEmptyTrash, setConfirmEmptyTrash] = useState(false);
  const [confirmClearWatch, setConfirmClearWatch] = useState(false);

  // Preview options
  const [initialShowDetails, setInitialShowDetails] = useState(false);
  const [initialEditing, setInitialEditing] = useState(false);
  const [detailsOnly, setDetailsOnly] = useState(false);

  // Destructive-action confirmation. mode "trash" = move to Trash (reversible);
  // mode "purge" = delete from Telegram + DB now (irreversible).
  const [confirm, setConfirm] = useState<{ item: DriveFile; mode: "trash" | "purge" } | null>(null);
  // Transient error notification (e.g. permanent delete failed). Auto-dismisses.
  const [toast, setToast] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();
  // The "Saving…" pill appears only if a transition runs long enough to notice. Instant
  // optimistic actions (star/trash/move) update the UI immediately and finish in a blink,
  // so flashing a loading pill (or dimming the screen) for them just looks like lag.
  const [showSaving, setShowSaving] = useState(false);
  useEffect(() => {
    if (!isPending) {
      setShowSaving(false);
      return;
    }
    const t = window.setTimeout(() => setShowSaving(true), 600);
    return () => window.clearTimeout(t);
  }, [isPending]);

  /* ---- live updates: push via SSE, no polling ----
     Files indexed outside this tab (Bot Drop, history index, another session) land in
     Postgres directly. The server pushes a tiny signal over `/api/events` (Postgres
     NOTIFY → SSE) whenever the drive changes; we `router.refresh()` on each, which re-fetches
     the server data while preserving all client state (view/folder/selection) and rebases the
     optimistic overlay. The refresh is debounced (a bulk index emits many NOTIFYs) and skipped
     while a mutation transition is mid-flight (so it can't clobber an in-progress optimistic
     update). The connection itself is network-resilient — see lib/useLiveRefresh. */
  // Preview navigation is entirely client-side. Defer live RSC refreshes while the drawer or
  // an optimistic mutation is active so nothing disrupts playback or in-flight transitions;
  // any notification received while paused flushes automatically once resumed.
  useLiveRefresh("drive", {
    debounceMs: 400,
    paused: isPending || previewId != null,
  });

  const menuClosedTimeRef = useRef<number>(0);
  const previewClosedTimeRef = useRef<number>(0);
  const markMenuClosed = () => {
    menuClosedTimeRef.current = Date.now();
  };
  const closePreview = () => {
    previewClosedTimeRef.current = Date.now();
    setPreviewId(null);
    setDetailsOnly(false);
    syncUrl({ view, folderId: currentFolderId, tagId: activeTag, query, previewId: null }, "replace");
  };

  const closeMenu = () => {
    markMenuClosed();
    setTimeout(() => setMenu(null), 0);
  };
  const closeFolderMenu = () => {
    markMenuClosed();
    setTimeout(() => setFolderMenu(null), 0);
  };
  const closeSortMenu = () => {
    markMenuClosed();
    setTimeout(() => setSortMenu(null), 0);
  };
  const closeGroupMenu = () => {
    markMenuClosed();
    setTimeout(() => setGroupMenu(null), 0);
  };
  const closeViewMenu = () => {
    markMenuClosed();
    setTimeout(() => setViewMenu(null), 0);
  };
  const closeUploadMenu = () => {
    markMenuClosed();
    setTimeout(() => setUploadMenu(null), 0);
  };
  const [crumbMenuAnchor, setCrumbMenuAnchor] = useState<HTMLElement | null>(null);
  const closeCrumbMenu = () => {
    markMenuClosed();
    setTimeout(() => setCrumbMenuAnchor(null), 0);
  };

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 6000);
    return () => window.clearTimeout(t);
  }, [toast]);
  const searchRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // Latest-ref for the global keyboard handler: the window listener stays stable while
  // always seeing the current selection/state (assigned during render below).
  const keyNavRef = useRef<(e: KeyboardEvent) => void>(() => {});

  /* ---- keyboard: ⌘K focuses search ---- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /* ---- keyboard: Esc clears the selection (when no menu/preview is open) ---- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (previewId != null || menu || sortMenu || viewMenu || folderMenu) return;
      if (selected.length) clearSelection();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewId, menu, sortMenu, viewMenu, folderMenu, selected.length]);

  /* ---- keyboard: global arrow-key navigation + Ctrl/Cmd+A select-all ----
     Bound once on window so it works even before any file is clicked (delegates to the
     latest handler via keyNavRef). ---- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => keyNavRef.current(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /* ---- browser / hardware back button integration (popstate + URL sync) ---- */
  const previewIdRef = useRef(previewId);
  previewIdRef.current = previewId;
  const currentFolderIdRef = useRef(currentFolderId);
  currentFolderIdRef.current = currentFolderId;

  // Listen to browser / hardware Back button (popstate)
  useEffect(() => {
    const handlePopState = () => {
      const params = new URLSearchParams(window.location.search);
      const prevParam = params.get("preview");
      const folderParam = params.get("folder");
      const viewParam = params.get("view") as View | null;
      const tagParam = params.get("tag");
      const qParam = (params.get("q") ?? "").trim();

      // Preview state sync
      if (!prevParam && previewIdRef.current != null) {
        setPreviewId(null);
        setDetailsOnly(false);
      } else if (prevParam) {
        const pId = Number(prevParam);
        if (!isNaN(pId)) setPreviewId(pId);
      }

      const isTrashPage = window.location.pathname === "/trash";
      const nextTag = tagParam && !isNaN(Number(tagParam)) ? Number(tagParam) : null;
      const nextView: View = isTrashPage
        ? "trash"
        : viewParam && ["all", "recent", "watched", "starred", "trash", "tag"].includes(viewParam)
        ? viewParam
        : nextTag != null
        ? "tag"
        : "all";
      const targetFolderId =
        (nextView === "all" || nextView === "trash") && folderParam && !isNaN(Number(folderParam))
          ? Number(folderParam)
          : null;

      const prevNav = navStateRef.current;
      const scopeChanged =
        nextView !== prevNav.view ||
        targetFolderId !== prevNav.currentFolderId ||
        nextTag !== prevNav.activeTag ||
        qParam !== prevNav.query;

      if (nextView !== prevNav.view) setView(nextView);
      if (nextTag !== prevNav.activeTag) setActiveTag(nextTag);
      if (qParam !== prevNav.query) {
        setSearchInputValue(qParam);
        setQuery(qParam);
      }
      if (targetFolderId !== prevNav.currentFolderId) {
        const fromId = prevNav.currentFolderId;
        setCurrentFolderId(targetFolderId);
        applyFolderTransitionRef.current(targetFolderId, fromId);
      }
      if (scopeChanged) {
        setRenderLimit(INITIAL_RENDER_BATCH);
        void fetchScopeRef.current({
          view: nextView,
          folderId: targetFolderId,
          tagId: nextTag,
          query: qParam,
          sort: prevNav.sort,
          sortOrder: prevNav.sortOrder,
        });
      }
    };

    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  /* ---- mutations (server actions) ---- */
  const doStar = (item: DriveFile) =>
    startTransition(async () => {
      optimizeFiles({ type: "star", ids: [item.id], starred: !item.starred });
      await toggleFavorite(item.id, !item.starred);
    });
  // Run a confirmed destructive action, then dismiss the dialog (and the preview
  // drawer if it was showing the same item, since it may now be gone).
  const runConfirm = (targetIds?: number[]) => {
    if (!confirm) return;
    const ids = targetIds && targetIds.length > 0 ? targetIds : [confirm.item.id];
    if (confirm.mode === "purge") {
      startTransition(async () => {
        optimizeFiles({ type: "remove", ids });
        const r = ids.length === 1 ? await purgeNow(ids[0]) : await bulkPurgeNow(ids);
        if (!r.ok) setToast(r.error ?? "Failed to delete permanently.");
      });
    } else {
      startTransition(async () => {
        optimizeFiles({ type: "trash", ids });
        if (ids.length === 1) await softDelete(ids[0]);
        else await bulkSoftDelete(ids);
      });
    }
    if (previewId != null && ids.includes(previewId)) closePreview();
    setConfirm(null);
  };
  const doSave = (
    item: DriveFile,
    input: { title: string; kind: DriveFile["kind"]; tags: string; applyToAllVariants?: boolean }
  ) =>
    startTransition(async () => {
      if (input.applyToAllVariants && item.variants && item.variants.length > 1) {
        const newBase = parseMediaQuality(input.title, item.folderId).family;
        for (const v of item.variants) {
          let vTitle = input.title;
          if (v.id !== item.id) {
            const m = v.name.match(QUALITY_TOKEN);
            vTitle = m ? `${newBase}${m[0]}` : `${newBase} (${v.qualityLabel || v.quality || "alt"})`;
          }
          optimizeFiles({ type: "meta", id: v.id, title: vTitle, kind: input.kind });
          await updateMetadata(v.id, { title: vTitle, kind: input.kind, tags: input.tags });
        }
      } else {
        optimizeFiles({ type: "meta", id: item.id, title: input.title, kind: input.kind });
        await updateMetadata(item.id, input);
      }
    });
  const doUngroupVariant = (variant: DriveFile, newTitle: string) =>
    startTransition(async () => {
      const currentTags = variant.tags
        .map((tid) => tagMap.get(tid)?.name)
        .filter(Boolean)
        .join(", ");
      optimizeFiles({ type: "meta", id: variant.id, title: newTitle, kind: variant.kind });
      await updateMetadata(variant.id, {
        title: newTitle,
        kind: variant.kind,
        tags: currentTags,
      });
      setToast(`Separated "${newTitle}" as standalone card.`);
    });
  const doUnpack = (item: DriveFile, password: string) =>
    startTransition(async () => {
      const name = item.version ? item.family : item.name;
      setUnpackTarget(null);
      const r = await unpackArchive(item.id, password);
      if (r.ok) {
        setUnpackTrack({ itemId: item.id, name, status: "queued", progress: 0, message: "queued…" });
      } else {
        setToast(r.error ?? "Failed to start unpack.");
      }
    });

  // Move a selection across the Main ⇄ Private boundary. Failures toast instead of
  // hitting the error boundary, so one bad folder can't blank the whole page.
  const runCrossSpaceMove = ({ itemIds, folderIds }: { itemIds: number[]; folderIds: number[] }) => {
    startTransition(async () => {
      // Moving across the Main ⇄ Private boundary removes the rows from this space.
      if (itemIds.length) optimizeFiles({ type: "remove", ids: itemIds });
      if (folderIds.length) optimizeFolders({ type: "remove", ids: folderIds });
      try {
        if (itemIds.length) await moveItemsPrivacy(itemIds, space === "main");
        for (const fid of folderIds) {
          try {
            await moveFolderPrivacy(fid, space === "main");
          } catch (err) {
            setToast(err instanceof Error ? err.message : "Failed to move folder.");
          }
        }
        clearSelection();
      } catch (err) {
        setToast(err instanceof Error ? err.message : "Failed to move items.");
      }
    });
  };

  // Poll the active unpack job (stops once its status turns terminal — see dep on status).
  useEffect(() => {
    const id = unpackTrack?.itemId;
    if (!id || unpackTrack.status === "done" || unpackTrack.status === "failed") return;
    let alive = true;
    const iv = setInterval(async () => {
      const s = await getUnpackStatus(id);
      if (!alive || !s) return;
      setUnpackTrack((cur) => (cur && cur.itemId === id ? { ...cur, ...s } : cur));
    }, 3000);
    return () => {
      alive = false;
      clearInterval(iv);
    };
  }, [unpackTrack?.itemId, unpackTrack?.status]);
  // On a terminal unpack state: toast the outcome, then dismiss the pill.
  useEffect(() => {
    if (!unpackTrack) return;
    if (unpackTrack.status === "done")
      setToast(`“${unpackTrack.name}” unpacked — extracted files are appearing in your drive.`);
    else if (unpackTrack.status === "failed") setToast(unpackTrack.message || "Unpack failed.");
    else return;
    const t = setTimeout(() => setUnpackTrack(null), 2500);
    return () => clearTimeout(t);
  }, [unpackTrack?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  // Resume the unpack pill after a navigation: the job runs server-side, but pill state is
  // client-local and dies when DriveApp unmounts (e.g. a visit to /upload).
  useEffect(() => {
    getActiveUnpack()
      .then((a) => {
        if (a)
          setUnpackTrack((cur) => cur ?? {
            itemId: a.itemId, name: a.name, status: a.status,
            progress: a.progress, message: a.message,
          });
      })
      .catch(() => {});
  }, []);

  /* ---- counts (pre-aggregated server-side across the whole space) ---- */
  const counts: Counts = shellState.counts;

  /* ---- storage meter (composition by tag, pre-aggregated server-side) ---- */
  const storage: Storage = useMemo(() => {
    const used = shellState.storage.totalBytes;
    const byTag = shellState.storage.tagBytes;
    const untaggedSize = shellState.storage.untaggedBytes;

    const num = fmtSize(used).split(" ");
    const sortedTags = [...tags].sort((a, b) => (byTag[b.id] || 0) - (byTag[a.id] || 0));
    const tagSegments = sortedTags.map((tg) => ({
      label: tg.name,
      color: TAG_COLORS[tg.color] || "#888",
      pct: used > 0 ? ((byTag[tg.id] || 0) / used) * 100 : 0,
      sizeLabel: fmtSize(byTag[tg.id] || 0),
    }));
    const untaggedSegment = {
      label: "Untagged",
      color: "var(--line-2)",
      pct: used > 0 ? (untaggedSize / used) * 100 : 0,
      sizeLabel: fmtSize(untaggedSize),
    };
    const segments = [...tagSegments, untaggedSegment];

    return {
      usedLabel: { num: num[0], unit: " " + (num[1] || "B") },
      capLabel: "Telegram",
      segments,
      legend: segments
        .filter((s) => s.pct > 0)
        .map((s) => ({ label: s.label, color: s.color })),
    };
  }, [shellState.storage, tags]);

  /* ---- filtered + sorted item list (within currently loaded view slice) ---- */
  const items = useMemo(() => {
    let list = files.filter((f) => !f.trashed);
    const q = query.trim().toLowerCase();

    if (view === "trash") {
      if (currentFolderId !== null) {
        list = files.filter((f) => f.trashed && f.folderId === currentFolderId);
      } else if (!q) {
        const trashedFolderIds = new Set(folders.filter((fd) => fd.trashed).map((fd) => fd.id));
        list = files.filter(
          (f) => f.trashed && (!f.folderId || !trashedFolderIds.has(f.folderId))
        );
      } else {
        list = files.filter((f) => f.trashed);
      }
    } else if (view === "starred") list = list.filter((f) => f.starred);
    else if (view === "watched") list = list.filter((f) => f.watch != null);
    else if (view === "recent")
      list = list.filter((f) => (Date.now() - f.modified) / 86400000 < 14);
    else if (view === "tag") list = list.filter((f) => f.tags.includes(activeTag!));

    // Filter items by current folder in the main directory when search is not active
    if (view === "all" && !q) {
      list = list.filter((f) => f.folderId === currentFolderId);
    }

    if (q) list = list.filter((f) => f.name.toLowerCase().includes(q));

    // Skip pre-sort when collapseVersions will immediately sort the collapsed output.
    const willCollapseSort =
      groupVersions && !q && view !== "trash" && groupBy === "none" && view !== "recent";
    if (willCollapseSort) return list;

    const fn = SORTS[sort].fn;
    return [...list].sort((a, b) => fn(a, b, sortOrder));
  }, [files, folders, view, activeTag, query, sort, sortOrder, currentFolderId, groupVersions, groupBy]);

  /* ---- folders at the current level ---- */
  const currentFolders = useMemo(() => {
    if (query) return [];
    if (view === "trash") {
      if (currentFolderId !== null) {
        return folders.filter((f) => f.trashed && f.parentId === currentFolderId);
      }
      return folders.filter(
        (f) => f.trashed && (!f.parentId || !folderMap.get(f.parentId)?.trashed)
      );
    }
    if (view !== "all") return [];
    return folders.filter((f) => f.parentId === currentFolderId && !f.trashed);
  }, [folders, folderMap, view, currentFolderId, query]);

  const statOf = useCallback(
    (id: number): FolderStat =>
      shellState.folderStats[id] ?? { items: 0, subfolders: 0, directItems: 0, directSubfolders: 0 },
    [shellState.folderStats]
  );

  /* ---- breadcrumbs path ---- */
  const breadcrumbs = useMemo(() => {
    if (view === "trash") {
      const crumbs = [{ id: null as number | null, name: "Trash" }];
      let currId = currentFolderId;
      const path = [];
      while (currId !== null) {
        const folder = folderMap.get(currId);
        if (!folder) break;
        path.unshift({ id: folder.id, name: folder.name });
        currId = folder.parentId;
      }
      return [...crumbs, ...path];
    }
    if (view !== "all") return null;
    const crumbs = [{ id: null as number | null, name: "All files" }];
    let currId = currentFolderId;
    const path = [];
    while (currId !== null) {
      const folder = folderMap.get(currId);
      if (!folder) break;
      path.unshift({ id: folder.id, name: folder.name });
      currId = folder.parentId;
    }
    return [...crumbs, ...path];
  }, [view, currentFolderId, folderMap]);

  /* ---- section grouping (explicit "Group by", or the Recent view's date default) ---- */
  const grouped = useMemo(() => {
    if (query) return null; // never group while searching
    const key: GroupKey = groupBy !== "none" ? groupBy : view === "recent" ? "modified" : "none";
    return buildGroups(items, key, tags);
  }, [items, view, query, groupBy, tags]);

  /* ---- navigation ---- */
  const go = (v: string) => {
    const nextView = v as View;
    setView(nextView);
    setActiveTag(null);
    resetSearch();
    setNavOpen(false);
    setCurrentFolderId(null);
    setFolderHistory([]);
    clearSelection();
    setRenderLimit(INITIAL_RENDER_BATCH);
    syncUrl({ view: nextView, folderId: null, tagId: null, query: "", previewId: null }, "push");
    const nextLayoutKey = nextView;
    const nextSort = prefs.folderSorts?.[nextLayoutKey]?.sort || defaultSortForView(nextView);
    const nextOrder = prefs.folderSorts?.[nextLayoutKey]?.sortOrder || defaultOrderForView(nextView);
    void fetchScope({
      view: nextView,
      folderId: null,
      tagId: null,
      query: "",
      sort: nextSort,
      sortOrder: nextOrder,
    });
  };
  const goTag = (id: number) => {
    setView("tag");
    setActiveTag(id);
    resetSearch();
    setNavOpen(false);
    setCurrentFolderId(null);
    setFolderHistory([]);
    clearSelection();
    setRenderLimit(INITIAL_RENDER_BATCH);
    syncUrl({ view: "tag", folderId: null, tagId: id, query: "", previewId: null }, "push");
    const nextSort = prefs.folderSorts?.["tag"]?.sort || prefs.sort;
    const nextOrder = prefs.folderSorts?.["tag"]?.sortOrder || prefs.sortOrder;
    void fetchScope({
      view: "tag",
      folderId: null,
      tagId: id,
      query: "",
      sort: nextSort,
      sortOrder: nextOrder,
    });
  };

  const title =
    view === "all"
      ? "All files"
      : view === "recent"
        ? "Recent"
        : view === "watched"
          ? "Recent Watch"
          : view === "starred"
            ? "Favorites"
            : view === "trash"
              ? "Trash"
              : tagMap.get(activeTag ?? -1)?.name || "Tags";

  // "N versions" click → show all versions in the family (via search) and disable grouping.
  const pickFamily = (family: string) => {
    setSearchInputValue(family);
    setQuery(family);
    setRenderLimit(INITIAL_RENDER_BATCH);
    syncUrl({ view, folderId: currentFolderId, tagId: activeTag, query: family, previewId }, "replace");
    void fetchScope({
      view,
      folderId: currentFolderId,
      tagId: activeTag,
      query: family,
      sort,
      sortOrder,
    });
  };
  const openPreview = (item: DriveFile, pushHistory = true) => {
    setPreviewId(item.id);
    if (pushHistory) {
      syncUrl({ view, folderId: currentFolderId, tagId: activeTag, query, previewId: item.id }, "push");
    }
  };

  // Group archives and media by family:
  // - archives: representative = version with the most recent upload (date_added).
  // - media: representative = variant with the highest quality/resolution (quality desc).
  //   Guards & isolation applied to media:
  //     (1) Corrupt/stub guard: files < 64KB are isolated as standalone cards.
  //     (2) Duplicate resolution guard: best variant kept in group, duplicates isolated.
  //     (3) Size hierarchy guard: longest valid chain (lower.size <= higher.size * 1.25) collapsed together,
  //         while broken/inconsistent variants are cleanly isolated without breaking the healthy group.
  type Collapsed = { list: DriveFile[]; counts: Map<string, number> };
  const collapseVersions = useCallback(
    (list: DriveFile[]): Collapsed => {
      const counts = new Map<string, number>();
      if (!groupVersions || query || view === "trash") return { list, counts };

      const archiveGroups = new Map<string, DriveFile[]>();
      const mediaGroups = new Map<string, DriveFile[]>();
      const nonGrouped: DriveFile[] = [];

      for (const f of list) {
        if (f.kind === "archive") {
          const arr = archiveGroups.get(f.familyKey) || [];
          arr.push(f);
          archiveGroups.set(f.familyKey, arr);
        } else if (f.kind === "media" && f.quality != null) {
          const arr = mediaGroups.get(f.familyKey) || [];
          arr.push(f);
          mediaGroups.set(f.familyKey, arr);
        } else {
          nonGrouped.push(f);
        }
      }

      const out: DriveFile[] = [...nonGrouped];

      // Process archive groups
      for (const [fKey, filesInGroup] of archiveGroups.entries()) {
        counts.set(fKey, filesInGroup.length);
        let rep = filesInGroup[0];
        for (let i = 1; i < filesInGroup.length; i++) {
          if (filesInGroup[i].added > rep.added) rep = filesInGroup[i];
        }
        out.push(rep);
      }

      // Process media groups with sanity guards
      for (const [fKey, filesInGroup] of mediaGroups.entries()) {
        if (filesInGroup.length === 1) {
          out.push(filesInGroup[0]);
          continue;
        }

        const MIN_VIDEO_BYTES = 64 * 1024; // 64 KB stub/corrupt threshold

        const sortedByQ = [...filesInGroup].sort(
          (a, b) => (b.quality ?? 0) - (a.quality ?? 0) || b.size - a.size || b.added - a.added
        );

        // Separate obvious corrupt/stub files (< 64KB) from viable candidates
        const corruptOutliers: DriveFile[] = [];
        const validSizeCandidates: DriveFile[] = [];
        for (const f of sortedByQ) {
          if (f.size < MIN_VIDEO_BYTES) {
            corruptOutliers.push(f);
          } else {
            validSizeCandidates.push(f);
          }
        }

        // Deduplicate qualities: keep the largest/newest for each quality level
        const qualityMap = new Map<number, DriveFile>();
        const duplicateOutliers: DriveFile[] = [];
        for (const f of validSizeCandidates) {
          if (f.quality == null) {
            duplicateOutliers.push(f);
            continue;
          }
          if (!qualityMap.has(f.quality)) {
            qualityMap.set(f.quality, f);
          } else {
            duplicateOutliers.push(f);
          }
        }

        const uniqueCandidates = Array.from(qualityMap.values());
        const n = uniqueCandidates.length;

        // Longest Valid Chain (size hierarchy check: lower.size <= higher.size * 1.25)
        let validChain: DriveFile[] = [];
        const hierarchyOutliers: DriveFile[] = [];

        if (n >= 2) {
          const dp: { len: number; totalSize: number; prev: number }[] = [];
          for (let i = 0; i < n; i++) {
            dp[i] = { len: 1, totalSize: uniqueCandidates[i].size, prev: -1 };
            for (let j = 0; j < i; j++) {
              const higher = uniqueCandidates[j];
              const lower = uniqueCandidates[i];
              if (lower.size <= higher.size * 1.25) {
                const newLen = dp[j].len + 1;
                const newSize = dp[j].totalSize + lower.size;
                if (newLen > dp[i].len || (newLen === dp[i].len && newSize > dp[i].totalSize)) {
                  dp[i] = { len: newLen, totalSize: newSize, prev: j };
                }
              }
            }
          }

          let bestIdx = 0;
          for (let i = 1; i < n; i++) {
            if (
              dp[i].len > dp[bestIdx].len ||
              (dp[i].len === dp[bestIdx].len && dp[i].totalSize > dp[bestIdx].totalSize)
            ) {
              bestIdx = i;
            }
          }

          if (dp[bestIdx].len >= 2) {
            const chainIndices: number[] = [];
            let curr = bestIdx;
            while (curr !== -1) {
              chainIndices.push(curr);
              curr = dp[curr].prev;
            }
            chainIndices.reverse();
            const chainSet = new Set(chainIndices);
            validChain = chainIndices.map((idx) => uniqueCandidates[idx]);
            for (let i = 0; i < n; i++) {
              if (!chainSet.has(i)) {
                hierarchyOutliers.push(uniqueCandidates[i]);
              }
            }
          }
        }

        // If at least 2 variants form a valid cohesive group, collapse them and isolate outliers
        if (validChain.length >= 2) {
          counts.set(fKey, validChain.length);
          let latestWatch = validChain[0].watch ?? null;
          for (const v of validChain) {
            if (v.watch && (!latestWatch || v.watch.watchedAt > latestWatch.watchedAt)) {
              latestWatch = v.watch;
            }
          }
          const rep = { ...validChain[0], variants: validChain, watch: latestWatch };
          out.push(rep);

          const allOutliers = [...corruptOutliers, ...duplicateOutliers, ...hierarchyOutliers];
          for (const outlier of allOutliers) {
            out.push({
              ...outlier,
              familyKey: `${outlier.familyKey}#isolated-${outlier.id}`,
              variants: undefined,
            });
          }
        } else {
          // No valid multi-quality group can be formed: display all files individually
          for (const f of filesInGroup) {
            out.push(f);
          }
        }
      }

      out.sort((a, b) => SORTS[sort].fn(a, b, sortOrder));
      return { list: out, counts };
    },
    [groupVersions, query, view, sort, sortOrder]
  );

  /* ---- collapsed/ordered lists (memoized) ----
     These sort the whole library, so they're memoized on their real inputs — otherwise
     every selection click / arrow keypress (which only changes `selected`) would re-sort
     the entire list and rebuild the key index, the main source of interaction lag. */
  const collapsedItems = useMemo(() => collapseVersions(items), [collapseVersions, items]);
  const collapsedMap = useMemo(
    () => new Map<number, DriveFile>(collapsedItems.list.map((f) => [f.id, f])),
    [collapsedItems.list]
  );
  const previewItem = useMemo(() => {
    if (previewId == null) return null;
    return (
      collapsedMap.get(previewId) ??
      fileMap.get(previewId) ??
      shellState.continueWatching.find((f) => f.id === previewId) ??
      (initialPreviewItem?.id === previewId ? initialPreviewItem : null)
    );
  }, [previewId, collapsedMap, fileMap, shellState.continueWatching, initialPreviewItem]);

  const continueWatchingDisplay = useMemo(() => {
    const raw = shellState.continueWatching ?? [];
    if (!raw.length) return [];
    const out: DriveFile[] = [];
    const seenFamilies = new Set<string>();
    for (const cw of raw) {
      const live = fileMap.get(cw.id);
      const merged = live?.watch ? { ...cw, watch: live.watch } : cw;
      if (groupVersions && merged.quality != null) {
        if (seenFamilies.has(merged.familyKey)) continue;
        seenFamilies.add(merged.familyKey);
      }
      out.push(merged);
      if (out.length >= 8) break;
    }
    return out;
  }, [shellState.continueWatching, fileMap, groupVersions]);

  const invalidateWatchedCache = useCallback(() => {
    const prefix = `${space}|watched|`;
    for (const key of Array.from(scopeCacheRef.current.keys())) {
      if (key.startsWith(prefix)) scopeCacheRef.current.delete(key);
    }
  }, [space]);

  const handleWatchProgress = useCallback(
    (itemId: number, watch: WatchProgress) => {
      setScopeState((prev) => {
        if (!prev.files.some((f) => f.id === itemId)) return prev;
        const nextFiles = prev.files.map((f) => (f.id === itemId ? { ...f, watch } : f));
        return { ...prev, files: nextFiles };
      });
      setShellState((prev) => {
        const hadEntry = prev.continueWatching.some((f) => f.id === itemId);
        const target =
          prev.continueWatching.find((f) => f.id === itemId) ??
          fileMap.get(itemId) ??
          (initialPreviewItem?.id === itemId ? initialPreviewItem : null);
        if (!target) return prev;
        const updated = { ...target, watch };
        const nextCw = [updated, ...prev.continueWatching.filter((f) => f.id !== itemId)].slice(0, 10);
        return {
          ...prev,
          continueWatching: nextCw,
          counts: {
            ...prev.counts,
            watched: hadEntry ? prev.counts.watched : prev.counts.watched + 1,
          },
        };
      });
      invalidateWatchedCache();
    },
    [fileMap, initialPreviewItem, invalidateWatchedCache]
  );

  const removeWatchEntry = useCallback(
    async (item: DriveFile) => {
      const ids = item.variants && item.variants.length > 1 ? item.variants.map((v) => v.id) : [item.id];
      const idSet = new Set(ids);
      setScopeState((prev) => ({
        ...prev,
        files:
          view === "watched"
            ? prev.files.filter((f) => !idSet.has(f.id))
            : prev.files.map((f) => (idSet.has(f.id) ? { ...f, watch: null } : f)),
      }));
      setShellState((prev) => {
        const removedCount = prev.continueWatching.filter((f) => idSet.has(f.id)).length;
        return {
          ...prev,
          continueWatching: prev.continueWatching.filter((f) => !idSet.has(f.id)),
          counts: {
            ...prev.counts,
            watched: Math.max(0, prev.counts.watched - Math.max(1, removedCount)),
          },
        };
      });
      invalidateWatchedCache();
      for (const id of ids) {
        await fetch("/api/watch-progress", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ itemId: id }),
        }).catch(() => {});
      }
    },
    [view, invalidateWatchedCache]
  );

  const markWatchState = useCallback(
    async (item: DriveFile, completed: boolean) => {
      const watch: WatchProgress = {
        partId: item.watch?.partId ?? item.firstPartId ?? null,
        positionSec: 0,
        durationSec: item.watch?.durationSec ?? 0,
        completed,
        watchedAt: Date.now(),
      };
      handleWatchProgress(item.id, watch);
      await fetch("/api/watch-progress", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          itemId: item.id,
          partId: watch.partId,
          positionSec: 0,
          durationSec: watch.durationSec,
          completed,
        }),
      }).catch(() => {});
    },
    [handleWatchProgress]
  );

  const clearWatchHistory = useCallback(async () => {
    setScopeState((prev) => ({
      ...prev,
      files: view === "watched" ? [] : prev.files.map((f) => (f.watch ? { ...f, watch: null } : f)),
      totalCount: view === "watched" ? 0 : prev.totalCount,
      hasMore: view === "watched" ? false : prev.hasMore,
    }));
    setShellState((prev) => ({
      ...prev,
      continueWatching: [],
      counts: { ...prev.counts, watched: 0 },
    }));
    invalidateWatchedCache();
    setConfirmClearWatch(false);
    await fetch("/api/watch-progress", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clearAll: true, space }),
    }).catch(() => {});
  }, [view, space, invalidateWatchedCache]);

  const groupedCollapsed = useMemo(
    () => {
      if (!grouped) return null;
      const mapped = grouped.map((g) => ({ label: g.label, ...collapseVersions(g.items) }));
      if (layout === "xl") {
        return mapped
          .map((g) => {
            const filteredList = g.list.filter((item) => {
              const ft = fileTypeFor(item);
              return ft.id === "image" || ft.id === "video";
            });
            return { ...g, list: filteredList };
          })
          .filter((g) => g.list.length > 0);
      }
      return mapped;
    },
    [grouped, collapseVersions, layout]
  );

  // Flat ordered list of items as they appear on screen (respects grouping + version
  // collapsing). Used for prev/next navigation inside the preview drawer.
  const navList = useMemo(() => {
    const rawList = groupedCollapsed ? groupedCollapsed.flatMap((g) => g.list) : collapsedItems.list;
    if (layout === "xl") {
      return rawList.filter((item) => {
        const ft = fileTypeFor(item);
        return ft.id === "image" || ft.id === "video";
      });
    }
    return rawList;
  }, [groupedCollapsed, collapsedItems, layout]);

  const nonMediaFiles = useMemo(() => {
    if (layout !== "xl") return [];
    return collapsedItems.list.filter((item) => {
      const ft = fileTypeFor(item);
      return !(ft.id === "image" || ft.id === "video");
    });
  }, [collapsedItems.list, layout]);

  // Progressive windowing: slice rendered DOM cards to `renderLimit` so opening a large
  // folder (e.g. 400+ items) mounts only the first 60 cards in <10ms and grows smoothly on scroll.
  const totalDisplayCount =
    layout === "xl" ? nonMediaFiles.length + navList.length : collapsedItems.list.length;

  const renderedGroups = useMemo(() => {
    if (!groupedCollapsed) return null;
    let remaining = Math.max(0, renderLimit - nonMediaFiles.length);
    const out: typeof groupedCollapsed = [];
    for (const g of groupedCollapsed) {
      if (remaining <= 0) break;
      if (g.list.length <= remaining) {
        out.push(g);
        remaining -= g.list.length;
      } else {
        out.push({ ...g, list: g.list.slice(0, remaining) });
        remaining = 0;
      }
    }
    return out;
  }, [groupedCollapsed, renderLimit, nonMediaFiles.length]);

  const navIndex = previewId == null ? -1 : navList.findIndex((f) => f.id === previewId);
  const hasPrevFile = navIndex > 0;
  const hasNextFile = navIndex >= 0 && navIndex < navList.length - 1;
  const navigatePreview = (delta: number) => {
    const next = navList[navIndex + delta];
    if (next) setPreviewId(next.id);
  };

  /* ---- selection helpers reachable from the content background + toolbar ---- */
  const clickThroughNow = () =>
    Date.now() - menuClosedTimeRef.current < 150 || Date.now() - previewClosedTimeRef.current < 150;

  // Clear the selection when clicking the empty content background. Items stopPropagation,
  // so this only fires for clicks that actually reach the scroll area / its containers.
  const onContentClick = () => {
    if (clickThroughNow()) return;
    if (selected.length) clearSelection();
  };

  // Every selectable entry currently on screen, in visual order: folders first (they
  // render above the items in every layout), then items in their displayed order
  // (`navList` already reflects grouping + version collapsing). Drives Ctrl+A,
  // select-all, and Shift-range (which can therefore span folders, files, and groups).
  const visibleKeys: SelKey[] = useMemo(() => {
    const foldersKeys = currentFolders.map((f) => fk(f.id));
    if (layout === "xl") {
      const nonMediaKeys = nonMediaFiles.map((i) => ik(i.id));
      const mediaKeys = navList
        .filter((item) => {
          const ft = fileTypeFor(item);
          return ft.id === "image" || ft.id === "video";
        })
        .map((i) => ik(i.id));
      return [...foldersKeys, ...nonMediaKeys, ...mediaKeys];
    }
    return [...foldersKeys, ...navList.map((i) => ik(i.id))];
  }, [currentFolders, navList, nonMediaFiles, layout]);
  const visibleKeySet = useMemo(() => new Set(visibleKeys), [visibleKeys]);

  // Shared selection wiring (files + folders, every layout + grouped sections).
  const toggleKey = (key: SelKey) =>
    setSelected((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  const selectKey = (key: SelKey, e: React.MouseEvent | React.KeyboardEvent) => {
    if (clickThroughNow()) return;
    setFocusedKey(key);
    lastFocusedKeyRef.current = key;
    lastFolderFocusRef.current.set(currentFolderId, key);
    if (e.ctrlKey || e.metaKey) {
      toggleKey(key);
      setSelectAnchor(key);
    } else if (e.shiftKey && selectAnchor != null) {
      const aIdx = visibleKeys.indexOf(selectAnchor);
      const bIdx = visibleKeys.indexOf(key);
      if (aIdx >= 0 && bIdx >= 0) {
        const [lo, hi] = aIdx < bIdx ? [aIdx, bIdx] : [bIdx, aIdx];
        setSelected(visibleKeys.slice(lo, hi + 1));
      } else {
        setSelected([key]);
        setSelectAnchor(key);
      }
    } else {
      setSelected([key]);
      setSelectAnchor(key);
    }
  };

  // Item-cell handlers.
  const onMenuItem = (item: DriveFile, anchor: HTMLElement) => setMenu({ anchor, item });
  const onOpenItem = (it: DriveFile) => {
    if (clickThroughNow()) return;
    setInitialShowDetails(false);
    setInitialEditing(false);
    setDetailsOnly(false);
    openPreview(it);
  };
  const onDetailItem = (it: DriveFile) => {
    if (clickThroughNow()) return;
    setInitialEditing(false);
    setInitialShowDetails(true);
    setDetailsOnly(true);
    openPreview(it);
  };
  const onItemSelect = (it: DriveFile, e: React.MouseEvent | React.KeyboardEvent) => selectKey(ik(it.id), e);
  const onItemToggle = (it: DriveFile) => {
    toggleKey(ik(it.id));
    setSelectAnchor(ik(it.id));
    setFocusedKey(ik(it.id));
    lastFocusedKeyRef.current = ik(it.id);
    lastFolderFocusRef.current.set(currentFolderId, ik(it.id));
  };

  /* ---- folder navigation (records a back-stack) ----
     Every folder change goes through goToFolder so Backspace can step back through the
     visited path; Alt+Up jumps to the parent of the current folder. */
  const goToFolder = (id: number | null, pushHistory = true) => {
    if (id === currentFolderId && view === "all" && !query) return;
    const fromId = currentFolderId;
    setFolderHistory((h) => [...h, currentFolderId]);
    setCurrentFolderId(id);
    setRenderLimit(INITIAL_RENDER_BATCH);
    applyFolderTransition(id, fromId);
    if (pushHistory) {
      syncUrl({ view, folderId: id, tagId: activeTag, query, previewId }, "push");
    }
    void fetchScope({
      view,
      folderId: id,
      tagId: activeTag,
      query,
      sort: prefs.folderSorts?.[view === "all" ? (id?.toString() || "root") : view]?.sort || prefs.sort,
      sortOrder: prefs.folderSorts?.[view === "all" ? (id?.toString() || "root") : view]?.sortOrder || prefs.sortOrder,
    });
  };
  const jumpToFolder = (folderId: number | null) => {
    resetSearch();
    setView("all");
    setActiveTag(null);
    const fromId = currentFolderId;
    setFolderHistory((h) => [...h, currentFolderId]);
    setCurrentFolderId(folderId);
    setRenderLimit(INITIAL_RENDER_BATCH);
    applyFolderTransition(folderId, fromId);
    syncUrl({ view: "all", folderId, tagId: null, query: "", previewId }, "push");
    const targetLayoutKey = folderId?.toString() || "root";
    void fetchScope({
      view: "all",
      folderId,
      tagId: null,
      query: "",
      sort: prefs.folderSorts?.[targetLayoutKey]?.sort || prefs.sort,
      sortOrder: prefs.folderSorts?.[targetLayoutKey]?.sortOrder || prefs.sortOrder,
    });
  };
  const goBackFolder = () => {
    if (folderHistory.length > 0) {
      const prev = folderHistory[folderHistory.length - 1];
      const fromId = currentFolderId;
      setFolderHistory((h) => h.slice(0, -1));
      setCurrentFolderId(prev);
      setRenderLimit(INITIAL_RENDER_BATCH);
      applyFolderTransition(prev, fromId);
      syncUrl({ view, folderId: prev, tagId: activeTag, query, previewId }, "push");
      const targetLayoutKey = view === "all" ? (prev?.toString() || "root") : view;
      void fetchScope({
        view,
        folderId: prev,
        tagId: activeTag,
        query,
        sort: prefs.folderSorts?.[targetLayoutKey]?.sort || defaultSortForView(view),
        sortOrder: prefs.folderSorts?.[targetLayoutKey]?.sortOrder || defaultOrderForView(view),
      });
      return;
    }
    // If no history exists (e.g. user refreshed or landed directly on this folder),
    // go up one level to parent folder or root
    if (currentFolderId != null) {
      goToParentFolder();
    }
  };
  const goToParentFolder = () => {
    if (currentFolderId == null) return;
    const f = folderMap.get(currentFolderId);
    goToFolder(f ? f.parentId : null);
  };

  // Active roving tab stop: focused item, or first selected item, or first visible item
  const activeRovingKey = useMemo(() => {
    if (focusedKey && visibleKeySet.has(focusedKey)) return focusedKey;
    if (selected.length > 0 && visibleKeySet.has(selected[0])) return selected[0];
    return visibleKeys[0] ?? null;
  }, [focusedKey, selected, visibleKeySet, visibleKeys]);

  // Expand render window if pending focus restoration / focused key targets an off-batch index.
  useEffect(() => {
    const keyToCheck = pendingRestoreKeyRef.current || focusedKey;
    if (!keyToCheck) return;
    const visIdx = visibleKeys.indexOf(keyToCheck);
    const itemIdx = visIdx - currentFolders.length;
    if (itemIdx >= renderLimit) {
      setRenderLimit(itemIdx + 30);
    }
  }, [focusedKey, visibleKeys, currentFolders.length, renderLimit]);

  // Auto-scroll and DOM-focus restoration when returning to a folder or ancestor
  useEffect(() => {
    const restoreKey = pendingRestoreKeyRef.current;
    if (!restoreKey) return;

    const tryFocus = () => {
      const el = contentRef.current?.querySelector<HTMLElement>(`[data-key="${restoreKey}"]`);
      if (el) {
        pendingRestoreKeyRef.current = null;
        el.focus({ preventScroll: true });
        el.scrollIntoView({ block: "nearest", inline: "nearest" });
        return true;
      }
      return false;
    };

    if (tryFocus()) return;

    // Retry once in the next paint tick if DOM nodes haven't committed yet
    const timer = setTimeout(() => {
      tryFocus();
      pendingRestoreKeyRef.current = null;
    }, 50);
    return () => clearTimeout(timer);
  }, [currentFolderId, visibleKeys, renderLimit]);

  // Progressive scroll expansion + automatic next-page loading when approaching bottom.
  const loadMoreSentinelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    const root = contentRef.current;
    if (!sentinel || !root) return;
    const needsExpand = renderLimit < totalDisplayCount || scopeState.hasMore;
    if (!needsExpand) return;

    const obs = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        if (renderLimit < totalDisplayCount) {
          setRenderLimit((n) => Math.min(totalDisplayCount, n + INITIAL_RENDER_BATCH));
        } else if (scopeState.hasMore) {
          void loadMoreServerItems();
        }
      },
      { root, rootMargin: "0px 0px 900px 0px" }
    );
    obs.observe(sentinel);
    return () => obs.disconnect();
  }, [renderLimit, totalDisplayCount, scopeState.hasMore, loadMoreServerItems]);

  // Folder-cell wiring — folders share the file selection model.
  const onFolderOpen = (id: number) => {
    if (clickThroughNow()) return;
    goToFolder(id);
  };
  const onFolderMenuOpen = (f: Folder, anchor: HTMLElement) => setFolderMenu({ anchor, folder: f });
  const onFolderSelect = (f: Folder, e: React.MouseEvent | React.KeyboardEvent) => selectKey(fk(f.id), e);
  const onFolderDetail = (f: Folder) => {
    if (clickThroughNow()) return;
    setFolderDetail(f);
  };
  const onFolderToggle = (f: Folder) => {
    toggleKey(fk(f.id));
    setSelectAnchor(fk(f.id));
    setFocusedKey(fk(f.id));
    lastFocusedKeyRef.current = fk(f.id);
    lastFolderFocusRef.current.set(currentFolderId, fk(f.id));
  };

  // Stable cell callback wrappers backed by latest refs so React.memo (`areItemPropsEqual` /
  // `areFolderPropsEqual`) never serves stale closures (e.g. Shift+click range selection).
  const cellHandlersRef = useRef({
    doStar,
    onMenuItem,
    onOpenItem,
    onItemSelect,
    onDetailItem,
    onItemToggle,
    pickFamily,
    onFolderOpen,
    onFolderMenuOpen,
    onFolderSelect,
    onFolderDetail,
    onFolderToggle,
  });
  cellHandlersRef.current = {
    doStar,
    onMenuItem,
    onOpenItem,
    onItemSelect,
    onDetailItem,
    onItemToggle,
    pickFamily,
    onFolderOpen,
    onFolderMenuOpen,
    onFolderSelect,
    onFolderDetail,
    onFolderToggle,
  };
  const uiHandlersRef = useRef({ go, goTag, exitPrivate, jumpToFolder, updatePrefs });
  uiHandlersRef.current = { go, goTag, exitPrivate, jumpToFolder, updatePrefs };
  const stableGo = useCallback((v: string) => uiHandlersRef.current.go(v), []);
  const stableGoTag = useCallback((id: number) => uiHandlersRef.current.goTag(id), []);
  const stableOpenManageTags = useCallback(() => setManageTags(true), []);
  const stableExitPrivate = useCallback(() => uiHandlersRef.current.exitPrivate(), []);
  const stableJumpToFolder = useCallback((id: number | null) => uiHandlersRef.current.jumpToFolder(id), []);
  const stableCloseDetailsPane = useCallback(() => uiHandlersRef.current.updatePrefs({ detailsPane: false }), []);
  const stableOnStar = useCallback((it: DriveFile) => cellHandlersRef.current.doStar(it), []);
  const stableOnMenu = useCallback((it: DriveFile, anchor: HTMLElement) => cellHandlersRef.current.onMenuItem(it, anchor), []);
  const stableOnOpen = useCallback((it: DriveFile) => cellHandlersRef.current.onOpenItem(it), []);
  const stableOnSelect = useCallback((it: DriveFile, e: React.MouseEvent | React.KeyboardEvent) => cellHandlersRef.current.onItemSelect(it, e), []);
  const stableOnDetail = useCallback((it: DriveFile) => cellHandlersRef.current.onDetailItem(it), []);
  const stableOnToggle = useCallback((it: DriveFile) => cellHandlersRef.current.onItemToggle(it), []);
  const stableOnPickFamily = useCallback((fam: string) => cellHandlersRef.current.pickFamily(fam), []);
  const stableFolderOpen = useCallback((id: number) => cellHandlersRef.current.onFolderOpen(id), []);
  const stableFolderMenu = useCallback((f: Folder, anchor: HTMLElement) => cellHandlersRef.current.onFolderMenuOpen(f, anchor), []);
  const stableFolderSelect = useCallback((f: Folder, e: React.MouseEvent | React.KeyboardEvent) => cellHandlersRef.current.onFolderSelect(f, e), []);
  const stableFolderDetail = useCallback((f: Folder) => cellHandlersRef.current.onFolderDetail(f), []);
  const stableFolderToggle = useCallback((f: Folder) => cellHandlersRef.current.onFolderToggle(f), []);

  const folderCell = (folder: Folder) => {
    const s = statOf(folder.id);
    return {
      folder,
      onOpen: stableFolderOpen,
      onMenu: stableFolderMenu,
      onSelect: stableFolderSelect,
      onDetail: stableFolderDetail,
      onSelectToggle: stableFolderToggle,
      selected: selectedSet.has(fk(folder.id)),
      focused: activeRovingKey === fk(folder.id),
      itemCount: s.items,
      subfolderCount: s.subfolders,
    };
  };
  // Render a compact folders and non-media files grid (used above the files grid).
  const renderFoldersGrid = (nonMediaList: DriveFile[]) => {
    if (currentFolders.length === 0 && nonMediaList.length === 0) return null;
    return (
      <div className="grid folders" data-layout={layout}>
        {currentFolders.map((folder) => (
          <FolderCard key={`folder-${folder.id}`} {...folderCell(folder)} />
        ))}
        {nonMediaList.map((item) => (
          <FileFolderCard
            key={item.id}
            item={item}
            tags={tags}
            tagMap={tagMap}
            onStar={stableOnStar}
            onMenu={stableOnMenu}
            onOpen={stableOnOpen}
            onSelect={stableOnSelect}
            onDetail={stableOnDetail}
            selected={selectedSet.has(ik(item.id))}
            focused={activeRovingKey === ik(item.id)}
            onSelectToggle={stableOnToggle}
            showExtensions={prefs.showExtensions}
            showDetails={prefs.showDetailItems}
          />
        ))}
      </div>
    );
  };

  const isOverlayOpen =
    previewId != null ||
    !!menu ||
    !!sortMenu ||
    !!viewMenu ||
    !!folderMenu ||
    !!uploadMenu ||
    showShortcutsModal ||
    showCreateFolder ||
    storageOpen ||
    confirmBulk != null ||
    confirm != null ||
    confirmRestore != null ||
    moveTarget != null ||
    confirmEmptyTrash ||
    confirmClearWatch ||
    showRenameFolder != null ||
    folderDetail != null;

  // Focus restoration: remember active element before overlay opens, restore when it closes
  useEffect(() => {
    if (isOverlayOpen) {
      lastActiveElementRef.current = document.activeElement as HTMLElement | null;
    } else if (lastFocusedKeyRef.current || lastActiveElementRef.current) {
      const timer = setTimeout(() => {
        if (lastFocusedKeyRef.current) {
          const el = contentRef.current?.querySelector<HTMLElement>(`[data-key="${lastFocusedKeyRef.current}"]`);
          if (el) {
            el.focus();
            return;
          }
        }
        if (lastActiveElementRef.current && document.contains(lastActiveElementRef.current)) {
          lastActiveElementRef.current.focus();
        }
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [isOverlayOpen]);

  // Arrow-key navigation between focused entries (files AND folders). Uses live DOM
  // geometry so it works for every layout (grid columns, list rows, column-flow):
  // Left/Right step linearly; Up/Down pick the nearest entry on the adjacent row by
  // horizontal position.
  //   plain  → move focus + select only that entry (anchor = it)
  //   Shift  → extend the selection range from the anchor to the new entry
  //   Ctrl   → move focus only, leaving the selection untouched (toggle with Ctrl+Space)
  keyNavRef.current = (e: KeyboardEvent) => {
    const ae = document.activeElement as HTMLElement | null;
    const typing = !!ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable);
    const overlayOpen = isOverlayOpen;

    // Quick Search (Ctrl+K or /)
    if (!typing && !overlayOpen && (e.key === "/" || ((e.ctrlKey || e.metaKey) && (e.key === "k" || e.key === "K")))) {
      e.preventDefault();
      setMobileSearchOpen(true);
      searchRef.current?.focus();
      searchRef.current?.select();
      return;
    }

    // Keyboard Shortcuts Help (?)
    if (!typing && !overlayOpen && (e.key === "?" || (e.shiftKey && e.key === "/"))) {
      e.preventDefault();
      setShowShortcutsModal(true);
      return;
    }

    // Escape -> reset search query, close mobile search, or clear selection
    if (!typing && !overlayOpen && e.key === "Escape") {
      if (searchInputValue || query || mobileSearchOpen) {
        resetSearch();
        setMobileSearchOpen(false);
        searchRef.current?.blur();
      } else if (selected.length > 0) {
        clearSelection();
      }
      return;
    }

    // Space -> Quick Look preview or Ctrl+Space toggle selection
    if (!typing && !overlayOpen && e.key === " ") {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const targetKey = focusedKey ?? (selected.length === 1 ? selected[0] : visibleKeys[0]);
        if (targetKey) {
          toggleKey(targetKey);
          setSelectAnchor(targetKey);
          setFocusedKey(targetKey);
          lastFocusedKeyRef.current = targetKey;
          lastFolderFocusRef.current.set(currentFolderId, targetKey);
        }
      } else if (selected.length === 1) {
        const selKey = selected[0];
        if (!isItemKey(selKey)) {
          const fId = keyId(selKey);
          goToFolder(fId);
        } else {
          const fileId = keyId(selKey);
          const f = fileMap.get(fileId);
          if (f) {
            setInitialShowDetails(false);
            setInitialEditing(false);
            setDetailsOnly(false);
            openPreview(f);
          }
        }
      }
      return;
    }

    // Enter -> open folder or preview file
    if (!typing && !overlayOpen && e.key === "Enter" && selected.length === 1) {
      e.preventDefault();
      const selKey = selected[0];
      if (!isItemKey(selKey)) {
        const fId = keyId(selKey);
        goToFolder(fId);
      } else {
        const fileId = keyId(selKey);
        const f = fileMap.get(fileId);
        if (f) setPreviewId(f.id);
      }
      return;
    }

    // F2 -> Rename selected file or folder
    if (!typing && !overlayOpen && e.key === "F2" && selected.length === 1) {
      e.preventDefault();
      const selKey = selected[0];
      if (!isItemKey(selKey)) {
        const fId = keyId(selKey);
        const fol = folderMap.get(fId);
        if (fol) setShowRenameFolder(fol);
      } else {
        const fileId = keyId(selKey);
        const f = fileMap.get(fileId);
        if (f) {
          setInitialEditing(true);
          setInitialShowDetails(true);
          setDetailsOnly(true);
          openPreview(f);
        }
      }
      return;
    }

    // Alt+Enter or Shift+I -> Open details/info panel
    if (!typing && !overlayOpen && ((e.altKey && e.key === "Enter") || (e.shiftKey && (e.key === "i" || e.key === "I"))) && selected.length === 1) {
      e.preventDefault();
      const selKey = selected[0];
      if (!isItemKey(selKey)) {
        const fId = keyId(selKey);
        const fol = folderMap.get(fId);
        if (fol) setFolderDetail(fol);
      } else {
        const fileId = keyId(selKey);
        const f = fileMap.get(fileId);
        if (f) {
          setInitialEditing(false);
          setInitialShowDetails(true);
          setDetailsOnly(true);
          openPreview(f);
        }
      }
      return;
    }

    // Shift+M -> Move selected items to folder
    if (!typing && !overlayOpen && e.shiftKey && (e.key === "m" || e.key === "M") && (selectedItemIds.length > 0 || selectedFolderIds.length > 0)) {
      e.preventDefault();
      setMoveTarget({ itemIds: selectedItemIds, folderIds: selectedFolderIds });
      return;
    }

    // Shift+D -> Download selected items
    if (!typing && !overlayOpen && e.shiftKey && (e.key === "d" || e.key === "D") && selectedItemIds.length > 0) {
      e.preventDefault();
      downloadSelected();
      return;
    }

    // Alt+1 .. Alt+8 -> Switch layout view (all 8 layouts)
    if (!typing && !overlayOpen && e.altKey && !e.ctrlKey && !e.metaKey && ["1", "2", "3", "4", "5", "6", "7", "8"].includes(e.key)) {
      e.preventDefault();
      const layoutMap: Record<string, typeof layout> = {
        "1": "xl",
        "2": "large",
        "3": "medium",
        "4": "small",
        "5": "list",
        "6": "details",
        "7": "tiles",
        "8": "content",
      };
      const nextLayout = layoutMap[e.key];
      if (nextLayout) {
        updatePrefs({
          layout: nextLayout,
          folderLayouts: { ...(prefs.folderLayouts || {}), [currentLayoutKey]: nextLayout },
        });
      }
      return;
    }

    // Delete / Shift+Delete -> soft delete or purge
    if (
      !typing &&
      !overlayOpen &&
      (e.key === "Delete" || (e.shiftKey && e.key === "Delete")) &&
      (selectedItemIds.length > 0 || selectedFolderIds.length > 0)
    ) {
      e.preventDefault();
      if (view === "trash" || e.shiftKey) {
        setConfirmBulk({ itemIds: selectedItemIds, folderIds: selectedFolderIds, mode: "purge" });
      } else {
        setConfirmBulk({ itemIds: selectedItemIds, folderIds: selectedFolderIds, mode: "trash" });
      }
      return;
    }

    // Shift+S -> Toggle star/favorite
    if (
      !typing &&
      !overlayOpen &&
      e.shiftKey &&
      (e.key === "s" || e.key === "S") &&
      selectedItemIds.length > 0
    ) {
      e.preventDefault();
      const nextStarred = !selectedAllStarred;
      startTransition(async () => {
        optimizeFiles({ type: "star", ids: selectedItemIds, starred: nextStarred });
        await bulkToggleFavorite(selectedItemIds, nextStarred);
      });
      return;
    }

    // Folder navigation (Main & Trash view, when not typing/no overlay):
    //   Backspace / Alt+Left → step back through visited folders (or up to parent if history is empty)
    //   Alt+Up               → go up one level to the parent folder
    if (!typing && !overlayOpen && (view === "all" || view === "trash") && !query) {
      if (e.key === "Backspace" || (e.altKey && e.key === "ArrowLeft")) {
        e.preventDefault();
        goBackFolder();
        return;
      }
      if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        goToParentFolder();
        return;
      }
    }

    // Alt+P -> Toggle Private / Main space
    if (!typing && !overlayOpen && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "p" || e.key === "P")) {
      e.preventDefault();
      if (isPrivate) exitPrivate();
      else enterPrivate();
      return;
    }

    // Ctrl+Shift+N -> Create new folder
    if (!typing && !overlayOpen && (e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === "n" || e.key === "N")) {
      if (view === "all" && !query) {
        e.preventDefault();
        setShowCreateFolder(true);
        return;
      }
    }

    // Alt+U -> Open upload menu
    if (!typing && !overlayOpen && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "u" || e.key === "U")) {
      if (view === "all" && !query) {
        e.preventDefault();
        setUploadMenu(uploadBtnRef.current || document.body);
        return;
      }
    }

    // Alt+O -> Open sort menu
    if (!typing && !overlayOpen && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "o" || e.key === "O")) {
      e.preventDefault();
      setSortMenu(sortBtnRef.current || document.body);
      return;
    }

    // Alt+G -> Open group by menu
    if (!typing && !overlayOpen && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === "g" || e.key === "G")) {
      e.preventDefault();
      setGroupMenu(groupBtnRef.current || document.body);
      return;
    }

    // Shift+Alt+A / R / F / T / S -> Switch views & storage breakdown
    if (!typing && !overlayOpen && e.shiftKey && e.altKey && !e.ctrlKey && !e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === "a") {
        e.preventDefault();
        go("all");
        return;
      }
      if (k === "r") {
        e.preventDefault();
        go("recent");
        return;
      }
      if (k === "w") {
        e.preventDefault();
        go("watched");
        return;
      }
      if (k === "f") {
        e.preventDefault();
        go("starred");
        return;
      }
      if (k === "t") {
        e.preventDefault();
        go("trash");
        return;
      }
      if (k === "s") {
        e.preventDefault();
        setStorageOpen(true);
        return;
      }
    }

    // Ctrl/Cmd+A → select every visible folder + item.
    if ((e.ctrlKey || e.metaKey) && (e.key === "a" || e.key === "A")) {
      if (typing || overlayOpen || !visibleKeys.length) return;
      e.preventDefault();
      setSelected(visibleKeys);
      setSelectAnchor(visibleKeys[0] ?? null);
      return;
    }

    // Type-ahead jump navigation (Windows Explorer style)
    // Bare alphanumeric keys (a-z, 0-9) when not typing in an input and no modifiers
    if (
      !typing &&
      !overlayOpen &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey &&
      e.key.length === 1 &&
      /^[a-z0-9]$/i.test(e.key)
    ) {
      const char = e.key.toLowerCase();
      const now = Date.now();
      const isConsecutive = now - typeAheadTimeRef.current < 600;
      typeAheadTimeRef.current = now;

      // Cycling: same single key pressed consecutively (e.g. 'p', 'p', 'p')
      const isCycle =
        isConsecutive &&
        typeAheadBufferRef.current.length > 0 &&
        typeAheadBufferRef.current.split("").every((c) => c === char);
      const query = isCycle ? char : isConsecutive ? typeAheadBufferRef.current + char : char;
      typeAheadBufferRef.current = query;

      if (!visibleKeys.length) return;

      const getName = (k: SelKey) => {
        if (isItemKey(k)) {
          const it = fileMap.get(keyId(k));
          return (it?.name || it?.family || "").toLowerCase();
        } else {
          const fol = folderMap.get(keyId(k));
          return (fol?.name || "").toLowerCase();
        }
      };

      const curIdx = focusedKey ? visibleKeys.indexOf(focusedKey) : -1;
      let targetKey: SelKey | null = null;

      if (isCycle && curIdx >= 0) {
        for (let i = 1; i <= visibleKeys.length; i++) {
          const idx = (curIdx + i) % visibleKeys.length;
          const k = visibleKeys[idx];
          if (getName(k).startsWith(char)) {
            targetKey = k;
            break;
          }
        }
      } else {
        targetKey = visibleKeys.find((k) => getName(k).startsWith(query)) ?? null;
      }

      if (targetKey) {
        e.preventDefault();
        setFocusedKey(targetKey);
        lastFocusedKeyRef.current = targetKey;
        lastFolderFocusRef.current.set(currentFolderId, targetKey);
        setSelected([targetKey]);
        setSelectAnchor(targetKey);

        const el = contentRef.current?.querySelector<HTMLElement>(`[data-key="${targetKey}"]`);
        if (el) {
          el.focus({ preventScroll: true });
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
        } else {
          pendingRestoreKeyRef.current = targetKey;
          const visIdx = visibleKeys.indexOf(targetKey);
          const itemIdx = visIdx - currentFolders.length;
          if (itemIdx >= renderLimit) {
            setRenderLimit(itemIdx + 30);
          }
        }
      }
      return;
    }

    const arrows = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
    if (!arrows.includes(e.key) || typing || overlayOpen) return;
    const container = contentRef.current;
    if (!container) return;
    const nodes = Array.from(container.querySelectorAll<HTMLElement>("[data-key]"));
    if (!nodes.length) return;
    e.preventDefault();
    const keyOf = (n: HTMLElement) => n.dataset.key!;
    const active = document.activeElement as HTMLElement | null;
    const idx = active ? nodes.indexOf(active) : -1;

    // Nothing focused yet → land on the selected entry (or the first) and select it.
    if (idx === -1) {
      const start = nodes.find((n) => selectedSet.has(keyOf(n))) ?? nodes[0];
      start.focus();
      const skey = keyOf(start);
      setFocusedKey(skey);
      lastFocusedKeyRef.current = skey;
      lastFolderFocusRef.current.set(currentFolderId, skey);
      setSelected([skey]);
      setSelectAnchor(skey);
      return;
    }

    // Pre-expand progressive render window when arrowing near the bottom of mounted nodes.
    if (
      (e.key === "ArrowDown" || e.key === "ArrowRight") &&
      idx >= nodes.length - 15 &&
      renderLimit < totalDisplayCount
    ) {
      setRenderLimit((n) => Math.min(totalDisplayCount, n + INITIAL_RENDER_BATCH));
    }

    // Resolve target node: O(1) for lists/horizontal, O(cols) for grid rows (no layout thrashing)
    let target: HTMLElement | undefined;
    if (layout === "details") {
      // 1-column list view: strictly linear
      if (e.key === "ArrowRight" || e.key === "ArrowDown") target = nodes[idx + 1] ?? nodes[idx];
      else if (e.key === "ArrowLeft" || e.key === "ArrowUp") target = nodes[idx - 1] ?? nodes[idx];
    } else {
      // Grid view: Left/Right linear O(1)
      if (e.key === "ArrowRight") target = nodes[idx + 1] ?? nodes[idx];
      else if (e.key === "ArrowLeft") target = nodes[idx - 1] ?? nodes[idx];
      else {
        // Fast row-stepping: scan only adjacent row items via offsetTop/offsetLeft
        const curr = nodes[idx];
        const currTop = curr.offsetTop;
        const currLeft = curr.offsetLeft;

        if (e.key === "ArrowDown") {
          let nextRowStart = -1;
          for (let i = idx + 1; i < nodes.length; i++) {
            if (nodes[i].offsetTop > currTop + 4) {
              nextRowStart = i;
              break;
            }
          }
          if (nextRowStart !== -1) {
            const nextRowTop = nodes[nextRowStart].offsetTop;
            target = nodes[nextRowStart];
            let bestDiff = Math.abs(target.offsetLeft - currLeft);
            for (let i = nextRowStart + 1; i < nodes.length && Math.abs(nodes[i].offsetTop - nextRowTop) <= 4; i++) {
              const diff = Math.abs(nodes[i].offsetLeft - currLeft);
              if (diff < bestDiff) {
                bestDiff = diff;
                target = nodes[i];
              }
            }
          }
        } else if (e.key === "ArrowUp") {
          let prevRowEnd = -1;
          for (let i = idx - 1; i >= 0; i--) {
            if (nodes[i].offsetTop < currTop - 4) {
              prevRowEnd = i;
              break;
            }
          }
          if (prevRowEnd !== -1) {
            const prevRowTop = nodes[prevRowEnd].offsetTop;
            target = nodes[prevRowEnd];
            let bestDiff = Math.abs(target.offsetLeft - currLeft);
            for (let i = prevRowEnd - 1; i >= 0 && Math.abs(nodes[i].offsetTop - prevRowTop) <= 4; i--) {
              const diff = Math.abs(nodes[i].offsetLeft - currLeft);
              if (diff < bestDiff) {
                bestDiff = diff;
                target = nodes[i];
              }
            }
          }
        }
      }
    }
    if (!target) {
      if ((e.key === "ArrowDown" || e.key === "ArrowRight") && renderLimit < totalDisplayCount) {
        const nextVisIdx = visibleKeys.indexOf(keyOf(nodes[idx])) + 1;
        const nextKey = visibleKeys[nextVisIdx];
        if (nextKey) {
          pendingRestoreKeyRef.current = nextKey;
          setFocusedKey(nextKey);
          lastFocusedKeyRef.current = nextKey;
          lastFolderFocusRef.current.set(currentFolderId, nextKey);
          setSelected([nextKey]);
          setSelectAnchor(nextKey);
          setRenderLimit((n) => Math.min(totalDisplayCount, n + INITIAL_RENDER_BATCH));
        }
      }
      return;
    }
    target.focus();
    const tkey = keyOf(target);
    setFocusedKey(tkey);
    lastFocusedKeyRef.current = tkey;
    lastFolderFocusRef.current.set(currentFolderId, tkey);

    if (e.shiftKey) {
      // Extend the range from the anchor (seed it from the current entry if unset).
      const anchorKey = selectAnchor ?? keyOf(nodes[idx]);
      const aIdx = nodes.findIndex((n) => keyOf(n) === anchorKey);
      const tIdx = nodes.indexOf(target);
      if (aIdx >= 0) {
        const [lo, hi] = aIdx < tIdx ? [aIdx, tIdx] : [tIdx, aIdx];
        setSelected(nodes.slice(lo, hi + 1).map(keyOf));
        setSelectAnchor(anchorKey);
      } else {
        setSelected([tkey]);
        setSelectAnchor(tkey);
      }
    } else if (e.ctrlKey || e.metaKey) {
      // Move focus only — keep the existing selection + anchor (Ctrl+Space toggles).
    } else {
      setSelected([tkey]);
      setSelectAnchor(tkey);
    }
  };

  // Toolbar download: open the bot deep link for every selected item in a new tab.
  const downloadSelected = () => {
    selectedItemIds.forEach((id) => {
      const f = fileMap.get(id);
      const url = f ? deepLink(f.slug) : null;
      if (url) window.open(url, "_blank");
    });
  };

  // Toolbar detail (single selection): open the standalone detail popup for the one
  // selected entry — item drawer or folder details popup.
  const detailSelected = () => {
    const key = selected[0];
    if (!key) return;
    if (isItemKey(key)) {
      const f = fileMap.get(keyId(key));
      if (!f) return;
      setInitialEditing(false);
      setInitialShowDetails(true);
      setDetailsOnly(true);
      openPreview(f);
    } else {
      const folder = folderMap.get(keyId(key));
      if (folder) setFolderDetail(folder);
    }
  };

  function renderItems(collapsed: Collapsed, includeFolders = true, maxItems?: number) {
    const { list, counts } = collapsed;
    const isXl = layout === "xl";
    const sectionNonMedia = isXl
      ? list.filter((item) => {
          const ft = fileTypeFor(item);
          return !(ft.id === "video" || ft.id === "image");
        })
      : [];
    const limitedNonMedia =
      maxItems !== undefined ? sectionNonMedia.slice(0, maxItems) : sectionNonMedia;
    const shown = maxItems !== undefined ? list.slice(0, maxItems) : list;
    const rawMediaFiles = isXl
      ? list.filter((item) => {
          const ft = fileTypeFor(item);
          return ft.id === "video" || ft.id === "image";
        })
      : shown;
    const mediaLimit =
      isXl && maxItems !== undefined
        ? Math.max(0, maxItems - limitedNonMedia.length)
        : undefined;
    const mediaFiles =
      mediaLimit !== undefined ? rawMediaFiles.slice(0, mediaLimit) : rawMediaFiles;

    // Shared props for every file-cell component (grid card, tile, content row, list item).
    const showWatchFolder = view === "watched";
    const cell = (item: DriveFile) => ({
      item,
      tags,
      tagMap,
      onStar: stableOnStar,
      onMenu: stableOnMenu,
      onOpen: stableOnOpen,
      onSelect: stableOnSelect,
      onDetail: stableOnDetail,
      versionCount: counts.get(item.familyKey),
      onPickFamily: stableOnPickFamily,
      selected: selectedSet.has(ik(item.id)),
      focused: activeRovingKey === ik(item.id),
      onSelectToggle: stableOnToggle,
      showExtensions: prefs.showExtensions,
      showDetails: prefs.showDetailItems,
      folderName: showWatchFolder
        ? (item.folderId != null ? folderMap.get(item.folderId)?.name ?? null : null)
        : undefined,
      onJumpToFolder: showWatchFolder ? stableJumpToFolder : undefined,
    });

    // Folders render as compact cards above the items in every layout except Details,
    // where they become table rows interleaved with the file rows.
    const folderBlock =
      includeFolders && layout !== "details" ? renderFoldersGrid(limitedNonMedia) : null;

    if (layout === "details") {
      const sortHead = (key: string, label: string, cls?: string, defOrder: "asc" | "desc" = "asc") => (
        <button
          className={cls}
          onClick={() => {
            if (sort === key) setSortOrder((o) => (o === "asc" ? "desc" : "asc"));
            else {
              setSort(key, defOrder);
            }
          }}
        >
          {label}{" "}
          {sort === key && (
            <Icon
              name="chevdown"
              size={13}
              style={{
                transform: sortOrder === "asc" ? "rotate(180deg)" : "none",
                transition: "transform 0.2s",
                display: "inline-block",
                marginLeft: "4px",
              }}
            />
          )}
        </button>
      );
      return (
        <div className="list">
          <div className="list-head">
            {sortHead("name", "Name", undefined, "asc")}
            {sortHead("modified", "Modified", "h-mod", "desc")}
            {sortHead("size", "Size", "h-size", "desc")}
            <span className="hide-mob">Type</span>
            <span></span>
          </div>
          {includeFolders &&
            currentFolders.map((folder) => (
              <FolderRow key={`folder-${folder.id}`} {...folderCell(folder)} />
            ))}
          {shown.map((item) => (
            <FileRow key={item.id} {...cell(item)} />
          ))}
        </div>
      );
    }

    if (layout === "list") {
      return (
        <>
          {folderBlock}
          <div className="list-flow">
            {shown.map((item) => (
              <FileListItem key={item.id} {...cell(item)} />
            ))}
          </div>
        </>
      );
    }

    if (layout === "tiles") {
      return (
        <>
          {folderBlock}
          <div className="tiles">
            {shown.map((item) => (
              <FileTile key={item.id} {...cell(item)} />
            ))}
          </div>
        </>
      );
    }

    if (layout === "content") {
      return (
        <>
          {folderBlock}
          <div className="content-rows">
            {shown.map((item) => (
              <FileContent key={item.id} {...cell(item)} />
            ))}
          </div>
        </>
      );
    }

    // Icon grids: xl / large / medium / small — same card, CSS sizes by data-layout.
    return (
      <>
        {folderBlock}
        <div className="grid" data-layout={layout}>
          {mediaFiles.map((item) => (
            <FileCard key={item.id} {...cell(item)} />
          ))}
        </div>
      </>
    );
  }

  // A single selected entry (file OR folder) drives the persistent details pane.
  const singleKey = selected.length === 1 ? selected[0] : null;
  const detailsSelected =
    singleKey && isItemKey(singleKey) ? fileMap.get(keyId(singleKey)) ?? null : null;
  const detailsFolder =
    singleKey && !isItemKey(singleKey) ? folderMap.get(keyId(singleKey)) ?? null : null;

  const appClass = [
    "app",
    navOpen ? "nav-open" : "",
    prefs.showSidebar ? "" : "no-sidebar",
    prefs.detailsPane ? "with-details" : "",
    prefs.compact ? "compact" : "",
    prefs.showCheckboxes ? "show-checks" : "",
    previewItem ? "in-preview" : "",
    prefs.wrapNames === false ? "nowrap-names" : "wrap-names",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={appClass}>
      <div className="scrim-mob" onClick={() => setNavOpen(false)}></div>

      <Sidebar
        view={view}
        tag={activeTag}
        counts={counts}
        tags={tags}
        storage={storage}
        onNav={stableGo}
        onTag={stableGoTag}
        onManageTags={stableOpenManageTags}
        privateSpace={isPrivate}
        onBrandClick={isPrivate ? stableExitPrivate : undefined}
        storageOpen={storageOpen}
        onStorageOpenChange={setStorageOpen}
      />

      <div className="main">
        <div className="topbar">
          <button className="iconbtn ghost hamburger" onClick={() => setNavOpen(true)}>
            <Icon name="menu" size={20} />
          </button>
          <div className="crumbs">
            {query ? (
              <>
                <span className="crumb current" title={`Search: "${query}"`}>
                  Search results
                </span>
                <span className="crumb-count search-count" style={{ marginLeft: 8 }}>
                  {items.length} {items.length === 1 ? "item" : "items"} found
                </span>
              </>
            ) : breadcrumbs ? (
              breadcrumbs.length <= 3 ? (
                breadcrumbs.map((crumb, idx) => {
                  const isCurrent = crumb.id === currentFolderId;
                  const isRoot = idx === 0;
                  return (
                    <span key={idx} className="crumb-item">
                      {idx > 0 && <Icon name="chevright" size={12} style={{ margin: "0 6px", color: "var(--faint)", flex: "none" }} />}
                      <button
                        className={"crumb" + (isCurrent ? " current" : " dim")}
                        style={{ cursor: isCurrent ? "default" : "pointer" }}
                        onClick={() => !isCurrent && goToFolder(crumb.id)}
                        title={crumb.name}
                      >
                        {isRoot && view === "all" && breadcrumbs.length > 1 ? (
                          <Icon name="home" size={20} stroke={1.8} className="crumb-home-icon" />
                        ) : (
                          crumb.name
                        )}
                      </button>
                    </span>
                  );
                })
              ) : (
                <>
                  {/* Root / Home */}
                  <span className="crumb-item">
                    <button
                      className="crumb dim"
                      style={{ cursor: "pointer" }}
                      onClick={() => goToFolder(breadcrumbs[0].id)}
                      title={view === "all" ? withShortcut("All files (Home)", SHORTCUTS.back) : breadcrumbs[0].name}
                      aria-label={view === "all" ? "All files" : breadcrumbs[0].name}
                    >
                      {view === "all" ? (
                        <Icon name="home" size={20} stroke={1.8} className="crumb-home-icon" />
                      ) : (
                        breadcrumbs[0].name
                      )}
                    </button>
                  </span>

                  {/* Ellipsis Dropdown for middle folders */}
                  <span className="crumb-item">
                    <Icon name="chevright" size={12} style={{ margin: "0 6px", color: "var(--faint)", flex: "none" }} />
                    <button
                      className="crumb dim crumb-ellipsis"
                      style={{ cursor: "pointer" }}
                      onClick={(e) => {
                        e.stopPropagation();
                        setCrumbMenuAnchor(e.currentTarget);
                      }}
                      title="Show parent folders"
                      aria-label="Show parent folders"
                    >
                      …
                    </button>
                  </span>

                  {/* Immediate Parent (Desktop only) */}
                  <span className="crumb-item hide-mob">
                    <Icon name="chevright" size={12} style={{ margin: "0 6px", color: "var(--faint)", flex: "none" }} />
                    <button
                      className="crumb dim crumb-parent"
                      style={{ cursor: "pointer" }}
                      onClick={() => goToFolder(breadcrumbs[breadcrumbs.length - 2].id)}
                      title={withShortcut(breadcrumbs[breadcrumbs.length - 2].name, SHORTCUTS.parentFolder)}
                    >
                      {breadcrumbs[breadcrumbs.length - 2].name}
                    </button>
                  </span>

                  {/* Current Folder */}
                  <span className="crumb-item">
                    <Icon name="chevright" size={12} style={{ margin: "0 6px", color: "var(--faint)", flex: "none" }} />
                    <button
                      className="crumb current"
                      style={{ cursor: "default" }}
                      title={breadcrumbs[breadcrumbs.length - 1].name}
                    >
                      {breadcrumbs[breadcrumbs.length - 1].name}
                    </button>
                  </span>
                </>
              )
            ) : (
              <>
                <span className="crumb current" title={title}>{title}</span>
                <span className="crumb-count">{scopeState.hasMore ? scopeState.totalCount : items.length} item</span>
              </>
            )}
            {view === "all" && !query && (
              <span className="crumb-count" style={{ marginLeft: 8 }}>
                {currentFolders.length} folder, {scopeState.hasMore ? scopeState.totalCount : items.length} item
              </span>
            )}
          </div>

          <div className={"search" + (mobileSearchOpen || searchInputValue || query ? " mob-open" : "")}>
            <Icon name="search" size={17} className="ico" />
            <input
              ref={searchRef}
              value={searchInputValue}
              placeholder="Search files…"
              onChange={(e) => setSearchInputValue(e.target.value)}
              onFocus={() => setMobileSearchOpen(true)}
            />
            {searchInputValue || query ? (
              <span
                style={{ cursor: "pointer", color: "var(--faint)", display: "grid" }}
                onClick={() => {
                  resetSearch();
                  searchRef.current?.focus();
                }}
                title={withShortcut("Clear query", SHORTCUTS.escape)}
              >
                <Icon name="close" size={15} />
              </span>
            ) : (
              <kbd>⌘K</kbd>
            )}
          </div>

          <div className="topbar-actions">
            <button
              className="iconbtn ghost show-mob-only"
              onClick={() => {
                if (mobileSearchOpen || searchInputValue || query) {
                  resetSearch();
                  setMobileSearchOpen(false);
                  searchRef.current?.blur();
                } else {
                  setMobileSearchOpen(true);
                  setTimeout(() => searchRef.current?.focus(), 50);
                }
              }}
              title={mobileSearchOpen || searchInputValue || query ? withShortcut("Close search", SHORTCUTS.escape) : withShortcut("Search files", SHORTCUTS.search)}
              aria-label={mobileSearchOpen || searchInputValue || query ? "Close search" : "Search files"}
            >
              <Icon name={mobileSearchOpen || searchInputValue || query ? "close" : "search"} size={18} />
            </button>

            <button
              className="viewbtn hide-mob"
              onClick={(e) => {
                e.stopPropagation();
                setViewMenu(e.currentTarget);
              }}
              title="Layout & view options"
            >
              <Icon name={LAYOUT_ICON[layout]} size={16} />
              <span>View</span>
              <Icon name="chevdown" size={14} />
            </button>

            <button
              className="iconbtn ghost show-mob-only"
              onClick={(e) => {
                e.stopPropagation();
                setViewMenu(e.currentTarget);
              }}
              title="Layout & view options"
              aria-label="Layout & view options"
            >
              <Icon name={LAYOUT_ICON[layout]} size={18} />
            </button>

            <button
              className="iconbtn ghost"
              onClick={isPrivate ? exitPrivate : enterPrivate}
              title={withShortcut(isPrivate ? "Exit Private space" : "Open Private space", SHORTCUTS.togglePrivate)}
              aria-label={isPrivate ? "Exit Private space" : "Open Private space"}
            >
              <Icon name={isPrivate ? "unlock" : "lock"} size={19} />
            </button>

            <button
              className="iconbtn ghost hide-mob"
              onClick={() => setShowShortcutsModal(true)}
              title={withShortcut("Keyboard shortcuts", SHORTCUTS.shortcutsHelp)}
              aria-label="Keyboard shortcuts"
            >
              <Icon name="command" size={18} />
            </button>

            <ThemeToggle />
          </div>
        </div>

        <div className="toolbar">
          {view === "tag" && (
            <span
              className="chip lg"
              style={{
                ["--c" as string]:
                  TAG_COLORS[tagMap.get(activeTag ?? -1)?.color || ""] || "#888",
              }}
            >
              <i></i>
              {title}
            </span>
          )}
          <button
            className="sortbtn"
            ref={sortBtnRef}
            onClick={(e) => {
              e.stopPropagation();
              setSortMenu(e.currentTarget);
            }}
            title={withShortcut(SORTS[sort].label, SHORTCUTS.sortMenu)}
          >
            <Icon name="sort" size={16} />
            {SORTS[sort].label}
            <Icon name="chevdown" size={14} />
          </button>

          <button
            className={"sortbtn" + (groupBy !== "none" ? " on" : "")}
            ref={groupBtnRef}
            onClick={(e) => {
              e.stopPropagation();
              setGroupMenu(e.currentTarget);
            }}
            title={withShortcut("Group by", SHORTCUTS.groupMenu)}
          >
            <Icon name="rows" size={15} />
            {groupBy === "none" ? "Group" : `Group: ${GROUP_OPTIONS.find((g) => g.key === groupBy)?.label}`}
            <Icon name="chevdown" size={14} />
          </button>

          {/* Upload Button (files / folder) — starts uploading immediately, no form. */}
          {view === "all" && !query && (
            <button
              className="sortbtn"
              ref={uploadBtnRef}
              onClick={(e) => {
                e.stopPropagation();
                setUploadMenu(e.currentTarget);
              }}
              title={withShortcut("Upload files or a folder", SHORTCUTS.upload)}
            >
              <Icon name="upload" size={15} />
              Upload
              <Icon name="chevdown" size={14} />
            </button>
          )}

          {/* New Folder Button */}
          {view === "all" && !query && (
            <button
              className="sortbtn"
              onClick={() => setShowCreateFolder(true)}
              title={withShortcut("Create new folder", SHORTCUTS.newFolder)}
            >
              <Icon name="plus" size={15} />
              New folder
            </button>
          )}

          {view === "trash" && items.length + currentFolders.length > 0 && (
            <button
              className="sortbtn danger-btn"
              style={{ color: "var(--red)", borderColor: "var(--red-dim)", background: "transparent" }}
              onClick={() => setConfirmEmptyTrash(true)}
              title="Empty trash"
            >
              <Icon name="trash" size={15} />
              Empty trash
            </button>
          )}

          {view === "watched" && items.length > 0 && (
            <button
              className="sortbtn danger-btn"
              style={{ color: "var(--red)", borderColor: "var(--red-dim)", background: "transparent" }}
              onClick={() => setConfirmClearWatch(true)}
              title="Clear watch history"
            >
              <Icon name="trash" size={15} />
              Clear watch history
            </button>
          )}

          <div className="spacer"></div>
        </div>

        <div
          className={
            "content scroll" +
            (showScopeLoader && scopeState.scopeKey !== activeScopeKey ? " is-loading-scope" : "")
          }
          ref={contentRef}
          onClick={onContentClick}
        >
          {showScopeLoader && <div className="scope-loading-bar" aria-hidden />}
          {view === "trash" && currentFolderId !== null && (
            <div
              className="trash-banner"
              style={{
                background: "color-mix(in oklab, var(--accent) 8%, var(--card))",
                border: "1px solid var(--accent-line)",
                borderRadius: "var(--r-md)",
                padding: "10px 16px",
                marginBottom: 16,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--ink)" }}>
                <Icon name="trash" size={16} style={{ color: "var(--accent)" }} />
                <span>Items inside this trashed folder can be individually previewed, restored, or permanently deleted.</span>
              </div>
              <button
                className="btn subtle sm"
                type="button"
                onClick={() => {
                  setConfirmRestore({
                    itemIds: [],
                    folderIds: [currentFolderId],
                  });
                }}
              >
                <Icon name="restore" size={14} /> Restore this folder
              </button>
            </div>
          )}
          {view === "all" && currentFolderId === null && !query && continueWatchingDisplay.length > 0 && (
            <section className="continue-strip" aria-label="Continue Watching">
              <div className="continue-head">
                <div className="continue-title">
                  <Icon name="watched" size={16} style={{ color: "var(--accent)" }} />
                  <span>Continue Watching</span>
                </div>
                <button type="button" className="btn ghost sm" onClick={() => go("watched")}>
                  <span>See all</span>
                  <Icon name="chevright" size={14} />
                </button>
              </div>
              <div className="continue-row scroll">
                {continueWatchingDisplay.map((cw) => {
                  const w = cw.watch;
                  const pct = w
                    ? w.completed
                      ? 100
                      : w.durationSec > 0
                        ? Math.min(100, Math.max(4, Math.round((w.positionSec / w.durationSec) * 100)))
                        : 15
                    : 0;
                  const cwFolder = cw.folderId != null ? folderMap.get(cw.folderId)?.name : null;
                  const ft = fileTypeFor(cw);
                  return (
                    <div
                      key={cw.id}
                      className="cw-card"
                      role="button"
                      tabIndex={0}
                      onClick={() => openPreview(cw)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          openPreview(cw);
                        }
                      }}
                    >
                      <div className="cw-thumb">
                        {cw.thumb ? (
                          <Image src={cw.thumb} alt="" fill unoptimized />
                        ) : (
                          <Icon name={ft.icon} size={28} stroke={1.5} style={{ color: ft.tint }} />
                        )}
                        <span className="video-thumb-play-overlay">
                          <Icon name="playSimple" />
                        </span>
                        {w && (
                          <span className={"watch-badge" + (w.completed ? " done" : "")}>
                            {w.completed ? "Watched" : fmtDuration(w.positionSec)}
                          </span>
                        )}
                        <span className={"watch-bar" + (w?.completed ? " done" : "")} aria-hidden>
                          <span style={{ width: `${pct}%` }} />
                        </span>
                      </div>
                      <div className="cw-name" title={cw.name}>
                        {cw.version ? cw.family : cw.name}
                      </div>
                      <div className="cw-meta">
                        {w
                          ? w.completed
                            ? w.durationSec > 0
                              ? `Watched · ${fmtDuration(w.durationSec)}`
                              : "Watched"
                            : w.durationSec > 0
                              ? `${fmtDuration(w.positionSec)} / ${fmtDuration(w.durationSec)}`
                              : fmtDuration(w.positionSec)
                          : null}
                        {w ? " · " : ""}
                        <span suppressHydrationWarning>{fmtDate(w?.watchedAt ?? cw.modified)}</span>
                      </div>
                      {cwFolder && cw.folderId != null && (
                        <button
                          type="button"
                          className="watch-folder-pill"
                          onClick={(e) => {
                            e.stopPropagation();
                            jumpToFolder(cw.folderId);
                          }}
                        >
                          <Icon name="folder" size={11} />
                          <span>{cwFolder}</span>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>
          )}
          {!loadingScope && items.length === 0 && currentFolders.length === 0 ? (
            <EmptyState view={view} query={query} />
          ) : renderedGroups ? (
            <>
              {/* folders once, above the grouped sections (each section is files only) */}
              {renderFoldersGrid(nonMediaFiles.slice(0, renderLimit))}
              {renderedGroups.map((g, idx) => (
                <div key={g.label}>
                  <div className="section-h">
                    {g.label}{" "}
                    <span className="section-count">
                      {groupedCollapsed?.[idx]?.list.length ?? g.list.length}
                    </span>
                  </div>
                  {renderItems(g, false)}
                </div>
              ))}
            </>
          ) : (
            renderItems(collapsedItems, true, renderLimit)
          )}
          <div ref={loadMoreSentinelRef} style={{ height: 1 }} aria-hidden />
          {scopeState.hasMore && (
            <div className="load-more-row">
              <button
                type="button"
                className="btn subtle sm"
                disabled={loadingMore}
                onClick={() => void loadMoreServerItems()}
              >
                {loadingMore
                  ? "Loading…"
                  : `Load more (${files.length} / ${scopeState.totalCount})`}
              </button>
            </div>
          )}
        </div>
      </div>

      {prefs.detailsPane && (
        <DetailsPane
          item={detailsSelected}
          folder={detailsFolder}
          folderStat={detailsFolder ? statOf(detailsFolder.id) : null}
          tags={tags}
          folders={folders}
          showExtensions={prefs.showExtensions}
          onClose={stableCloseDetailsPane}
          onJumpToFolder={stableJumpToFolder}
        />
      )}

      {viewMenu && (
        <ViewMenu
          anchor={viewMenu}
          prefs={{ ...prefs, layout }}
          onChange={(patch) => {
            if (patch.layout) {
              updatePrefs({ folderLayouts: { ...(prefs.folderLayouts || {}), [currentLayoutKey]: patch.layout } });
            } else {
              updatePrefs(patch);
            }
          }}
          onClose={closeViewMenu}
        />
      )}

      {/* Hidden pickers for the Upload button. Selecting starts the upload immediately. */}
      <input
        ref={fileInputRef}
        type="file"
        hidden
        multiple
        onChange={(e) => {
          startUploadFiles(e.target.files, false);
          e.currentTarget.value = "";
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        hidden
        multiple
        // webkitdirectory/directory are non-standard but widely supported.
        {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
        onChange={(e) => {
          startUploadFiles(e.target.files, true);
          e.currentTarget.value = "";
        }}
      />

      {uploadMenu && (
        <>
          <div className="menu-scrim" onClick={closeUploadMenu} />
          <Menu anchor={uploadMenu} onClose={closeUploadMenu} width={190}>
            <MenuItem
              icon="upload"
              label="Upload files"
              onClick={() => {
                fileInputRef.current?.click();
                closeUploadMenu();
              }}
            />
            <MenuItem
              icon="folder"
              label="Upload folder"
              onClick={() => {
                folderInputRef.current?.click();
                closeUploadMenu();
              }}
            />
          </Menu>
        </>
      )}

      {crumbMenuAnchor && breadcrumbs && breadcrumbs.length > 3 && (
        <>
          <div className="menu-scrim" onClick={closeCrumbMenu} />
          <Menu anchor={crumbMenuAnchor} onClose={closeCrumbMenu} width={220}>
            <div className="menu-label">Path folders</div>
            {breadcrumbs.slice(1, breadcrumbs.length - 1).map((crumb, idx) => (
              <MenuItem
                key={crumb.id ?? idx}
                icon="folder"
                label={crumb.name}
                onClick={() => {
                  goToFolder(crumb.id);
                  closeCrumbMenu();
                }}
              />
            ))}
          </Menu>
        </>
      )}

      {sortMenu && (
        <>
          <div className="menu-scrim" onClick={closeSortMenu} />
          <Menu anchor={sortMenu} onClose={closeSortMenu} width={210}>
            <div className="menu-label">Sort by</div>
            {Object.entries(SORTS).map(([k, s]) => (
              <MenuItem
                key={k}
                label={s.label}
                check={sort === k}
                onClick={() => {
                  if (sort === k) {
                    setSortOrder((o) => (o === "asc" ? "desc" : "asc"));
                  } else {
                    const nextOrder = k === "name" || k === "kind" ? "asc" : "desc";
                    setSort(k, nextOrder);
                  }
                  closeSortMenu();
                }}
              />
            ))}
            <div className="menu-sep" />
            <div className="menu-label">Order</div>
            <MenuItem
              label="Ascending"
              check={sortOrder === "asc"}
              onClick={() => {
                setSortOrder("asc");
                closeSortMenu();
              }}
            />
            <MenuItem
              label="Descending"
              check={sortOrder === "desc"}
              onClick={() => {
                setSortOrder("desc");
                closeSortMenu();
              }}
            />
          </Menu>
        </>
      )}

      {groupMenu && (
        <>
          <div className="menu-scrim" onClick={closeGroupMenu} />
          <Menu anchor={groupMenu} onClose={closeGroupMenu} width={180}>
            <div className="menu-label">Group by</div>
            {GROUP_OPTIONS.map((g) => (
              <MenuItem
                key={g.key}
                label={g.label}
                check={groupBy === g.key}
                onClick={() => {
                  setGroupBy(g.key);
                  closeGroupMenu();
                }}
              />
            ))}
          </Menu>
        </>
      )}

      {menu && (
        <>
          <div className="menu-scrim" onClick={closeMenu} />
          <Menu anchor={menu.anchor} onClose={closeMenu} width={206}>
            {menu.item.trashed ? (
              <>
                <MenuItem
                  icon="restore"
                  label="Restore"
                  onClick={() => {
                    const ids = menu.item.variants && menu.item.variants.length > 1
                      ? menu.item.variants.map((v) => v.id)
                      : [menu.item.id];
                    setConfirmRestore({
                      itemIds: ids,
                      folderIds: [],
                      itemName: menu.item.version ? menu.item.family : menu.item.name,
                    });
                    closeMenu();
                  }}
                />
                <div className="menu-sep"></div>
                <MenuItem
                  icon="trash"
                  label="Delete permanently"
                  shortcut={SHORTCUTS.purge.label}
                  danger
                  onClick={() => {
                    setConfirm({ item: menu.item, mode: "purge" });
                    closeMenu();
                  }}
                />
              </>
            ) : (
              <>
                <MenuItem
                  icon="edit"
                  label="Edit"
                  shortcut={SHORTCUTS.rename.label}
                  onClick={() => {
                    setInitialEditing(true);
                    setInitialShowDetails(true);
                    setDetailsOnly(true);
                    openPreview(menu.item);
                    closeMenu();
                  }}
                />
                <MenuItem
                  icon="kebab"
                  label="Detail"
                  shortcut={SHORTCUTS.details.label}
                  onClick={() => {
                    setInitialEditing(false);
                    setInitialShowDetails(true);
                    setDetailsOnly(true);
                    openPreview(menu.item);
                    closeMenu();
                  }}
                />
                <MenuItem
                  icon="folder"
                  label="Move to..."
                  shortcut={SHORTCUTS.move.label}
                  onClick={() => {
                    const ids = menu.item.variants && menu.item.variants.length > 1
                      ? menu.item.variants.map((v) => v.id)
                      : [menu.item.id];
                    setMoveTarget({ itemIds: ids, folderIds: [] });
                    closeMenu();
                  }}
                />
                {menu.item.kind === "archive" && (
                  <MenuItem
                    icon="download"
                    label="Unpack archive"
                    onClick={() => {
                      setUnpackTarget(menu.item);
                      closeMenu();
                    }}
                  />
                )}
                <div className="menu-sep"></div>
                <MenuItem
                  icon="download"
                  label="Download"
                  shortcut={SHORTCUTS.download.label}
                  onClick={() => {
                    const url = deepLink(menu.item.slug);
                    if (url) window.open(url, "_blank");
                    closeMenu();
                  }}
                />
                <MenuItem
                  icon="star"
                  label={menu.item.starred ? "Remove from favorites" : "Add to favorites"}
                  shortcut={SHORTCUTS.star.label}
                  onClick={() => {
                    doStar(menu.item);
                    closeMenu();
                  }}
                />
                {(fileTypeFor(menu.item).preview === "video" || menu.item.watch != null) && (
                  <>
                    <MenuItem
                      icon="watched"
                      label={menu.item.watch?.completed ? "Mark as unwatched" : "Mark as watched"}
                      onClick={() => {
                        void markWatchState(menu.item, !menu.item.watch?.completed);
                        closeMenu();
                      }}
                    />
                    {menu.item.watch != null && (
                      <MenuItem
                        icon="close"
                        label="Remove from watch history"
                        onClick={() => {
                          void removeWatchEntry(menu.item);
                          closeMenu();
                        }}
                      />
                    )}
                  </>
                )}
                {view === "watched" && menu.item.folderId != null && (
                  <MenuItem
                    icon="folder"
                    label="Open folder"
                    onClick={() => {
                      jumpToFolder(menu.item.folderId);
                      closeMenu();
                    }}
                  />
                )}
                <div className="menu-sep"></div>
                <MenuItem
                  icon="trash"
                  label="Delete"
                  shortcut={SHORTCUTS.delete.label}
                  danger
                  onClick={() => {
                    setConfirm({ item: menu.item, mode: "trash" });
                    closeMenu();
                  }}
                />
              </>
            )}
          </Menu>
        </>
      )}

      {folderMenu && (
        <>
          <div className="menu-scrim" onClick={closeFolderMenu} />
          <Menu anchor={folderMenu.anchor} onClose={closeFolderMenu} width={180}>
            {folderMenu.folder.trashed ? (
              <>
                <MenuItem
                  icon="restore"
                  label="Restore"
                  onClick={() => {
                    setConfirmRestore({
                      itemIds: [],
                      folderIds: [folderMenu.folder.id],
                      itemName: folderMenu.folder.name,
                    });
                    closeFolderMenu();
                  }}
                />
                <div className="menu-sep"></div>
                <MenuItem
                  icon="trash"
                  label="Delete permanently"
                  shortcut={SHORTCUTS.purge.label}
                  danger
                  onClick={() => {
                    setConfirmBulk({ itemIds: [], folderIds: [folderMenu.folder.id], mode: "purge" });
                    closeFolderMenu();
                  }}
                />
              </>
            ) : (
              <>
                <MenuItem
                  icon="info"
                  label="Detail"
                  shortcut={SHORTCUTS.details.label}
                  onClick={() => {
                    setFolderDetail(folderMenu.folder);
                    closeFolderMenu();
                  }}
                />
                <MenuItem
                  icon="edit"
                  label="Rename"
                  shortcut={SHORTCUTS.rename.label}
                  onClick={() => {
                    setShowRenameFolder(folderMenu.folder);
                    closeFolderMenu();
                  }}
                />
                <MenuItem
                  icon="folder"
                  label="Move to..."
                  shortcut={SHORTCUTS.move.label}
                  onClick={() => {
                    setMoveTarget({ itemIds: [], folderIds: [folderMenu.folder.id] });
                    closeFolderMenu();
                  }}
                />
                <div className="menu-sep"></div>
                <MenuItem
                  icon="trash"
                  label="Delete"
                  shortcut={SHORTCUTS.delete.label}
                  danger
                  onClick={() => {
                    setConfirmBulk({ itemIds: [], folderIds: [folderMenu.folder.id], mode: "trash" });
                    closeFolderMenu();
                  }}
                />
              </>
            )}
          </Menu>
        </>
      )}

      {previewItem && (
        <PreviewDrawer
          item={previewItem}
          tags={tags}
          folders={folders}
          allFiles={files}
          hasPrevFile={hasPrevFile}
          hasNextFile={hasNextFile}
          onNavigateFile={navigatePreview}
          navFiles={navList}
          onJumpToFile={(f) => setPreviewId(f.id)}
          onJumpToFolder={jumpToFolder}
          onClose={closePreview}
          onSave={(it, input) => {
            doSave(it, input);
            closePreview();
          }}
          onUngroupVariant={doUngroupVariant}
          onDownload={() => {
            const url = deepLink(previewItem.slug);
            if (url) window.open(url, "_blank");
          }}
          onToggleStar={() => doStar(previewItem)}
          onWatchProgress={handleWatchProgress}
          initialEditing={initialEditing}
          initialShowDetails={initialShowDetails}
          detailsOnly={detailsOnly}
        />
      )}

      {manageTags && (
        <TagManager
          tags={tags}
          counts={counts.tags}
          onClose={() => setManageTags(false)}
        />
      )}

      {confirm && (
        <ConfirmDelete
          item={confirm.item}
          mode={confirm.mode}
          onCancel={() => setConfirm(null)}
          onConfirm={runConfirm}
        />
      )}

      {confirmBulk && (
        <ConfirmBulkDelete
          itemCount={confirmBulk.itemIds.length}
          folderCount={confirmBulk.folderIds.length}
          mode={confirmBulk.mode}
          onCancel={() => setConfirmBulk(null)}
          onConfirm={() => {
            const { itemIds, folderIds, mode } = confirmBulk;
            if (mode === "purge") {
              startTransition(async () => {
                if (itemIds.length) optimizeFiles({ type: "remove", ids: itemIds });
                if (folderIds.length) optimizeFolders({ type: "remove", ids: folderIds });
                if (itemIds.length) {
                  const r = await bulkPurgeNow(itemIds);
                  if (!r.ok) setToast(r.error ?? "Failed to delete permanently.");
                }
                for (const fid of folderIds) await purgeFolderNow(fid);
                clearSelection();
              });
            } else {
              startTransition(async () => {
                if (itemIds.length) optimizeFiles({ type: "trash", ids: itemIds });
                if (folderIds.length) optimizeFolders({ type: "trash", ids: folderIds });
                if (itemIds.length) await bulkSoftDelete(itemIds);
                for (const fid of folderIds) await deleteFolder(fid);
                clearSelection();
              });
            }
            setConfirmBulk(null);
          }}
        />
      )}

      {confirmRestore && (
        <ConfirmRestore
          itemCount={confirmRestore.itemIds.length}
          folderCount={confirmRestore.folderIds.length}
          itemName={confirmRestore.itemName}
          onCancel={() => setConfirmRestore(null)}
          onConfirm={() => {
            const { itemIds, folderIds } = confirmRestore;
            startTransition(async () => {
              if (itemIds.length) {
                optimizeFiles({ type: "restore", ids: itemIds });
                await bulkRestore(itemIds);
              }
              if (folderIds.length) {
                optimizeFolders({ type: "restore", ids: folderIds });
                for (const fid of folderIds) await restoreFolder(fid);
              }
              clearSelection();
            });
            setConfirmRestore(null);
          }}
        />
      )}

      {confirmEmptyTrash && (
        <ConfirmEmptyTrash
          onCancel={() => setConfirmEmptyTrash(false)}
          onConfirm={() => {
            setConfirmEmptyTrash(false);
            startTransition(async () => {
              const r = await emptyTrash();
              if (!r.ok) setToast(r.error ?? "Failed to empty trash.");
              clearSelection();
            });
          }}
        />
      )}

      {confirmClearWatch && (
        <ConfirmClearWatch
          onCancel={() => setConfirmClearWatch(false)}
          onConfirm={() => {
            void clearWatchHistory();
          }}
        />
      )}

      {/* Multi-select Floating Selection Toolbar — icon-only; hidden while a preview/viewer
          is open so it doesn't float over the fullscreen stage. Item-only actions
          (download/favorite) appear only when the selection contains files; move + delete
          act on the whole mix of files + folders. */}
      {selected.length > 0 && !previewItem && (
        <div className="selection-toolbar">
          <div className="sel-actions">
            {selected.length === 1 && view !== "trash" && (
              <button
                className="action-btn"
                onClick={detailSelected}
                title={withShortcut("Details", SHORTCUTS.details)}
                aria-label="Details"
              >
                <Icon name="info" size={17} />
              </button>
            )}
            {view !== "trash" && selectedItemIds.length > 0 && (
              <button
                className="action-btn"
                onClick={downloadSelected}
                title={withShortcut("Download", SHORTCUTS.download)}
                aria-label="Download"
              >
                <Icon name="download" size={17} />
                {selectedItemIds.length > 1 && <span className="sel-badge">{selectedItemIds.length}</span>}
              </button>
            )}
            {view !== "trash" && selectedItemIds.length > 0 && (
              <button
                className="action-btn"
                onClick={() => {
                  const nextStarred = !selectedAllStarred;
                  startTransition(async () => {
                    optimizeFiles({ type: "star", ids: selectedItemIds, starred: nextStarred });
                    await bulkToggleFavorite(selectedItemIds, nextStarred);
                  });
                }}
                title={withShortcut("Toggle favorite", SHORTCUTS.star)}
                aria-label="Toggle favorite"
              >
                <Icon name="star" size={16} fill={selectedAllStarred} />
              </button>
            )}
            {view !== "trash" && (
              <button
                className="action-btn"
                onClick={() => setMoveTarget({ itemIds: selectedItemIds, folderIds: selectedFolderIds })}
                title={withShortcut("Move to folder", SHORTCUTS.move)}
                aria-label="Move to folder"
              >
                <Icon name="folder" size={16} />
              </button>
            )}
            {view === "trash" ? (
              <>
                <button
                  className="action-btn"
                  onClick={() => {
                    setConfirmRestore({
                      itemIds: selectedItemIds,
                      folderIds: selectedFolderIds,
                    });
                  }}
                  title="Restore items"
                  aria-label="Restore items"
                >
                  <Icon name="restore" size={16} />
                </button>
                <button
                  className="action-btn danger-btn"
                  onClick={() => setConfirmBulk({ itemIds: selectedItemIds, folderIds: selectedFolderIds, mode: "purge" })}
                  title={withShortcut("Delete permanently", SHORTCUTS.purge)}
                  aria-label="Delete permanently"
                >
                  <Icon name="trash" size={16} />
                </button>
              </>
            ) : (
              <button
                className="action-btn danger-btn"
                onClick={() => setConfirmBulk({ itemIds: selectedItemIds, folderIds: selectedFolderIds, mode: "trash" })}
                title={withShortcut("Delete", SHORTCUTS.delete)}
                aria-label="Delete"
              >
                <Icon name="trash" size={16} />
              </button>
            )}
            {selected.length !== visibleKeys.length && (
              <button
                className="action-btn"
                onClick={() => {
                  setSelected(visibleKeys);
                  setSelectAnchor(visibleKeys[0] ?? null);
                }}
                title={withShortcut("Select all", SHORTCUTS.selectAll)}
                aria-label="Select all"
              >
                <Icon name="check" size={16} />
              </button>
            )}
            <button
              className="action-btn"
              style={{ borderLeft: "1px solid var(--line)", paddingLeft: "14px" }}
              onClick={clearSelection}
              title={withShortcut("Clear selection", SHORTCUTS.escape)}
              aria-label="Clear selection"
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        </div>
      )}

      {/* Create Folder Modal */}
      {showCreateFolder && (
        <CreateFolderModal
          onClose={() => setShowCreateFolder(false)}
          onCreate={(name) => {
            startTransition(async () => {
              const now = Date.now();
              optimizeFolders({
                type: "create",
                folder: { id: -now, name, parentId: currentFolderId, createdAt: now, updatedAt: now, trashed: false, deletedAt: null },
              });
              await createFolder(name, currentFolderId, isPrivate);
            });
            setShowCreateFolder(false);
          }}
        />
      )}

      {/* Rename Folder Modal */}
      {showRenameFolder && (
        <RenameFolderModal
          folder={showRenameFolder}
          onClose={() => setShowRenameFolder(null)}
          onRename={(name) => {
            const fid = showRenameFolder.id;
            startTransition(async () => {
              optimizeFolders({ type: "rename", id: fid, name });
              await renameFolder(fid, name);
            });
            setShowRenameFolder(null);
          }}
        />
      )}

      {/* Unified Move Modal — any mix of items + folders, to another folder or across
          Main ⇄ Private. Targets that would create a cycle are excluded by the modal. */}
      {moveTarget && (
        <MoveToFolderModal
          folders={folders}
          space={space}
          moveItemIds={moveTarget.itemIds}
          moveFolderIds={moveTarget.folderIds}
          onClose={() => setMoveTarget(null)}
          onMove={(targetFolderId) => {
            const { itemIds, folderIds } = moveTarget;
            startTransition(async () => {
              if (itemIds.length) optimizeFiles({ type: "move", ids: itemIds, folderId: targetFolderId });
              for (const fid of folderIds) optimizeFolders({ type: "move", id: fid, parentId: targetFolderId });
              if (itemIds.length) await moveItemsToFolder(itemIds, targetFolderId);
              for (const fid of folderIds) {
                try {
                  await moveFolderToFolder(fid, targetFolderId);
                } catch (err) {
                  setToast(err instanceof Error ? err.message : "Failed to move folder.");
                }
              }
              clearSelection();
            });
            setMoveTarget(null);
          }}
          onMoveCrossSpace={() => {
            const target = moveTarget;
            setMoveTarget(null);
            if (!target) return;
            // Moving into Private while locked: ask for the PIN first instead of letting
            // the server action throw "Private space is locked." into the error boundary.
            if (space === "main" && !privOk) {
              setPinMove(target);
              return;
            }
            runCrossSpaceMove(target);
          }}
        />
      )}

      {/* PIN gate for cross-space moves started from Main while Private is locked. */}
      {pinMove && (
        <PinPromptModal
          title="Move to private"
          onClose={() => setPinMove(null)}
          onUnlock={() => {
            setPrivOk(true);
            const target = pinMove;
            setPinMove(null);
            if (target) runCrossSpaceMove(target);
          }}
        />
      )}

      {/* Unpack archive → optional password → queue an unpack_jobs row (bot/unpack.py). */}
      {unpackTarget && (
        <UnpackModal
          item={{ name: unpackTarget.version ? unpackTarget.family : unpackTarget.name }}
          onClose={() => setUnpackTarget(null)}
          onUnpack={(password) => doUnpack(unpackTarget, password)}
        />
      )}

      {/* Folder Details popup (Alt+Enter / kebab Detail / toolbar Details) */}
      {folderDetail && (
        <FolderDetailsModal
          folder={folderDetail}
          stat={statOf(folderDetail.id)}
          onClose={() => setFolderDetail(null)}
          onOpen={() => {
            goToFolder(folderDetail.id);
            setFolderDetail(null);
          }}
        />
      )}

      {/* All transient pills share one top-right stack (see .pill-stack in globals.css). */}
      <div className="pill-stack">
        {showSaving && (
          <div className="saving-pill">
            <span className="spinner" />
            Saving…
          </div>
        )}

        {unpackTrack && unpackTrack.status !== "failed" && (
          <div className="saving-pill">
            <span className="spinner" />
            Unpacking {unpackTrack.name}: {unpackTrack.progress}% — {unpackTrack.message || unpackTrack.status}
          </div>
        )}

        {toast && (
          <div className="saving-pill err" role="alert" onClick={() => setToast(null)}>
            <Icon name="trash" size={15} />
            {toast}
          </div>
        )}
      </div>

      {/* Keyboard Shortcuts Modal */}
      {showShortcutsModal && (
        <KeyboardShortcutsModal onClose={() => setShowShortcutsModal(false)} />
      )}

    </div>
  );
}
