"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  Virtualizer,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  type PartialKeys,
  type Range,
  type VirtualizerOptions,
} from "@tanstack/react-virtual";
import { Icon } from "@/lib/icons";
import type { DriveFile, Folder, Tag } from "@/lib/types";
import type { LayoutMode, SortOrder } from "@/lib/layoutPrefs";
import {
  FileCard,
  FileContent,
  FileFolderCard,
  FileListItem,
  FileRow,
  FileTile,
  FolderCard,
  FolderRow,
  type FolderProps,
  type ItemProps,
} from "./FileViews";

export type SelKey = string;

const ik = (id: number): SelKey => `i:${id}`;
const fk = (id: number): SelKey => `f:${id}`;

export type VirtualDriveNavHandle = {
  scrollToKey: (key: SelKey, align?: "auto" | "center" | "start") => boolean;
  stepArrow: (
    key: "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown",
    currentKey: SelKey | null,
    visibleKeys: SelKey[]
  ) => SelKey | null;
};

export interface VirtualizedDriveViewProps {
  scrollElementRef: React.RefObject<HTMLDivElement | null>;
  layout: LayoutMode;
  compact: boolean;
  currentFolders: Folder[];
  collapsedItems: { list: DriveFile[]; counts: Map<string, number> };
  groupedCollapsed: Array<{ label: string; list: DriveFile[]; counts: Map<string, number> }> | null;
  nonMediaFiles: DriveFile[];
  mediaFiles: DriveFile[];
  tags: Tag[];
  tagMap: Map<number, Tag>;
  folderMap: Map<number, Folder>;
  selectedSet: Set<SelKey>;
  activeRovingKey: SelKey | null;
  showExtensions: boolean;
  showDetails: boolean;
  showWatchFolder: boolean;
  sort: string;
  sortOrder: SortOrder;
  onToggleSort: (key: string, defaultOrder: SortOrder) => void;
  statOf: (folderId: number) => { items: number; subfolders: number };
  hasMore: boolean;
  onApproachEnd?: () => void;
  scrollHeaderKey?: number;
  onStarItem: ItemProps["onStar"];
  onMenuItem: ItemProps["onMenu"];
  onOpenItem: ItemProps["onOpen"];
  onSelectItem: ItemProps["onSelect"];
  onDetailItem: ItemProps["onDetail"];
  onToggleItem: NonNullable<ItemProps["onSelectToggle"]>;
  onPickFamily: ItemProps["onPickFamily"];
  onJumpToFolder?: ItemProps["onJumpToFolder"];
  onOpenFolder: FolderProps["onOpen"];
  onMenuFolder: FolderProps["onMenu"];
  onSelectFolder: FolderProps["onSelect"];
  onDetailFolder: FolderProps["onDetail"];
  onToggleFolder: NonNullable<FolderProps["onSelectToggle"]>;
  navHandleRef: React.MutableRefObject<VirtualDriveNavHandle | null>;
}

type GridEntry =
  | { kind: "folder"; folder: Folder; key: SelKey }
  | { kind: "nonmedia"; item: DriveFile; key: SelKey };

type VirtualRow =
  | {
      kind: "folders-row";
      key: string;
      entries: GridEntry[];
      cols: number;
      colGap: number;
      paddingBottom: number;
    }
  | {
      kind: "section-header";
      key: string;
      label: string;
      count: number;
      isFirst: boolean;
    }
  | { kind: "list-head"; key: string }
  | { kind: "folder-details"; key: string; folder: Folder; selKey: SelKey }
  | {
      kind: "items-row";
      key: string;
      items: DriveFile[];
      counts: Map<string, number>;
      cols: number;
      colGap: number;
      paddingBottom: number;
    };

type SelectableRowInfo = { vIdx: number; cols: number; keys: SelKey[] };

interface GridSpec {
  cols: number;
  colGap: number;
  rowGap: number;
  cardWidth: number;
}

function calcAutoFillCols(trackWidth: number, minW: number, gap: number): number {
  if (trackWidth <= 0) return 1;
  return Math.max(1, Math.floor((trackWidth + gap) / (minW + gap)));
}

function getCardGridSpec(
  trackWidth: number,
  viewportWidth: number,
  layout: LayoutMode,
  compact: boolean,
  isFolderGrid: boolean
): GridSpec {
  if (viewportWidth <= 520) {
    const gap = isFolderGrid && compact ? 6 : compact ? 8 : 11;
    const cols = 2;
    return { cols, colGap: gap, rowGap: gap, cardWidth: (trackWidth - gap) / cols };
  }
  if (viewportWidth <= 860) {
    const gap = isFolderGrid && compact ? 6 : compact ? 8 : 11;
    const cols = calcAutoFillCols(trackWidth, 150, gap);
    return { cols, colGap: gap, rowGap: gap, cardWidth: (trackWidth - (cols - 1) * gap) / cols };
  }
  if (compact) {
    const gap = isFolderGrid ? 6 : 8;
    const minW = 170;
    const cols = calcAutoFillCols(trackWidth, minW, gap);
    return { cols, colGap: gap, rowGap: gap, cardWidth: (trackWidth - (cols - 1) * gap) / cols };
  }
  const minW = layout === "xl" ? 258 : layout === "large" ? 216 : layout === "small" ? 150 : 190;
  const gap = layout === "xl" ? 16 : layout === "small" ? 11 : 14;
  const cols = calcAutoFillCols(trackWidth, minW, gap);
  return { cols, colGap: gap, rowGap: gap, cardWidth: (trackWidth - (cols - 1) * gap) / cols };
}

function getItemGridSpec(
  trackWidth: number,
  viewportWidth: number,
  layout: LayoutMode,
  compact: boolean
): GridSpec {
  if (layout === "details") {
    return { cols: 1, colGap: 0, rowGap: 0, cardWidth: trackWidth };
  }
  if (layout === "content") {
    return { cols: 1, colGap: 0, rowGap: compact ? 4 : 8, cardWidth: trackWidth };
  }
  if (layout === "list") {
    const colGap = 20;
    const cols = calcAutoFillCols(trackWidth, 320, colGap);
    return { cols, colGap, rowGap: 2, cardWidth: (trackWidth - (cols - 1) * colGap) / cols };
  }
  if (layout === "tiles") {
    const gap = compact ? 4 : 12;
    const cols = calcAutoFillCols(trackWidth, 252, gap);
    return { cols, colGap: gap, rowGap: gap, cardWidth: (trackWidth - (cols - 1) * gap) / cols };
  }
  return getCardGridSpec(trackWidth, viewportWidth, layout, compact, false);
}

// Below this display count, native CSS `content-visibility: auto` keeps every card warm
// without paying React mount/unmount and image re-decode churn on scroll.
const VIRTUALIZE_THRESHOLD = 280;

function chunkIntoRows<T>(list: T[], size: number): T[][] {
  const safe = Math.max(1, size);
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += safe) {
    out.push(list.slice(i, i + safe));
  }
  return out;
}

// Custom Virtualizer wrapper that gates React commits strictly on quantized
// slice boundaries [first, last] or totalSize changes — avoiding `flushSync`
// scroll-handler stalls and intra-block re-renders during smooth scrolling.
function useQuantizedVirtualizer<
  TScrollElement extends Element,
  TItemElement extends Element,
>(
  options: PartialKeys<
    VirtualizerOptions<TScrollElement, TItemElement>,
    "observeElementRect" | "observeElementOffset" | "scrollToFn"
  >,
  wrapperRef: React.RefObject<HTMLDivElement | null>,
  scrollMargin: number
) {
  const [, rerender] = useReducer((x: number) => x + 1, 0);
  const lastSliceKeyRef = useRef("");
  const lastLayoutSigRef = useRef("");
  const userOnChangeRef = useRef(options.onChange);
  userOnChangeRef.current = options.onChange;
  const scrollMarginRef = useRef(scrollMargin);
  scrollMarginRef.current = scrollMargin;

  const resolvedOptions: VirtualizerOptions<TScrollElement, TItemElement> = {
    observeElementRect,
    observeElementOffset,
    scrollToFn: elementScroll,
    ...options,
    onChange: (inst, sync) => {
      if (!inst.options.enabled) return;
      const vItems = inst.getVirtualItems();
      const first = vItems[0]?.index ?? -1;
      const last = vItems[vItems.length - 1]?.index ?? -1;
      const total = Math.round(inst.getTotalSize());
      const sm = scrollMarginRef.current;
      const firstStart = vItems[0] ? Math.round(vItems[0].start - sm) : 0;
      const lastStart = vItems[vItems.length - 1] ? Math.round(vItems[vItems.length - 1].start - sm) : 0;
      const layoutSig = `${total}:${first}:${last}:${firstStart}:${lastStart}`;
      const wrapper = wrapperRef.current;
      if (wrapper && layoutSig !== lastLayoutSigRef.current) {
        lastLayoutSigRef.current = layoutSig;
        if (wrapper.style.height !== `${total}px`) {
          wrapper.style.height = `${total}px`;
        }
        // Reposition mounted rows only when total/measured offsets actually shift.
        const startByIndex = new Map<number, number>();
        for (let i = 0; i < vItems.length; i++) {
          startByIndex.set(vItems[i].index, Math.round(vItems[i].start - sm));
        }
        const children = wrapper.children;
        for (let i = 0; i < children.length; i++) {
          const el = children[i] as HTMLElement;
          const idx = Number(el.dataset.index);
          const nextTop = startByIndex.get(idx);
          if (nextTop !== undefined) {
            const topPx = `${nextTop}px`;
            if (el.style.top !== topPx) el.style.top = topPx;
          }
        }
      }
      const nextKey = `${first}:${last}:${inst.options.count}`;
      if (nextKey !== lastSliceKeyRef.current) {
        lastSliceKeyRef.current = nextKey;
        rerender();
      }
      userOnChangeRef.current?.(inst, sync);
    },
  };

  const [instance] = useState(() => new Virtualizer(resolvedOptions));
  instance.setOptions(resolvedOptions);

  useLayoutEffect(() => instance._didMount(), [instance]);
  useLayoutEffect(() => instance._willUpdate());

  return instance;
}

function rowSelBitmask(
  row: VirtualRow,
  selectedSet: Set<SelKey>,
  activeRovingKey: SelKey | null
): { selMask: number; focusCol: number } {
  let selMask = 0;
  let focusCol = -1;
  if (row.kind === "folders-row") {
    for (let i = 0; i < row.entries.length; i++) {
      const k = row.entries[i].key;
      if (selectedSet.has(k)) selMask |= 1 << i;
      if (activeRovingKey === k) focusCol = i;
    }
  } else if (row.kind === "folder-details") {
    if (selectedSet.has(row.selKey)) selMask = 1;
    if (activeRovingKey === row.selKey) focusCol = 0;
  } else if (row.kind === "items-row") {
    for (let i = 0; i < row.items.length; i++) {
      const k = ik(row.items[i].id);
      if (selectedSet.has(k)) selMask |= 1 << i;
      if (activeRovingKey === k) focusCol = i;
    }
  }
  return { selMask, focusCol };
}

interface MemoRowProps {
  row: VirtualRow;
  selMask: number;
  focusCol: number;
  measured: boolean;
  layout: LayoutMode;
  tags: Tag[];
  tagMap: Map<number, Tag>;
  folderMap: Map<number, Folder>;
  showExtensions: boolean;
  showDetails: boolean;
  showWatchFolder: boolean;
  sort: string;
  sortOrder: SortOrder;
  onToggleSort: (key: string, defaultOrder: SortOrder) => void;
  statOf: (folderId: number) => { items: number; subfolders: number };
  onStarItem: ItemProps["onStar"];
  onMenuItem: ItemProps["onMenu"];
  onOpenItem: ItemProps["onOpen"];
  onSelectItem: ItemProps["onSelect"];
  onDetailItem: ItemProps["onDetail"];
  onToggleItem: NonNullable<ItemProps["onSelectToggle"]>;
  onPickFamily: ItemProps["onPickFamily"];
  onJumpToFolder?: ItemProps["onJumpToFolder"];
  onOpenFolder: FolderProps["onOpen"];
  onMenuFolder: FolderProps["onMenu"];
  onSelectFolder: FolderProps["onSelect"];
  onDetailFolder: FolderProps["onDetail"];
  onToggleFolder: NonNullable<FolderProps["onSelectToggle"]>;
}

function ListHeaderBar({
  sort,
  sortOrder,
  onToggleSort,
}: {
  sort: string;
  sortOrder: SortOrder;
  onToggleSort: (key: string, defaultOrder: SortOrder) => void;
}) {
  const sortBtn = (key: string, label: string, cls?: string, defOrder: SortOrder = "asc") => (
    <button className={cls} onClick={() => onToggleSort(key, defOrder)}>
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
    <div className="list-head">
      {sortBtn("name", "Name", undefined, "asc")}
      {sortBtn("modified", "Modified", "h-mod", "desc")}
      {sortBtn("size", "Size", "h-size", "desc")}
      <span className="hide-mob">Type</span>
      <span></span>
    </div>
  );
}

const MemoVirtualRow = memo(
  function VirtualRowInner({
    row,
    selMask,
    focusCol,
    measured,
    layout,
    tags,
    tagMap,
    folderMap,
    showExtensions,
    showDetails,
    showWatchFolder,
    sort,
    sortOrder,
    onToggleSort,
    statOf,
    onStarItem,
    onMenuItem,
    onOpenItem,
    onSelectItem,
    onDetailItem,
    onToggleItem,
    onPickFamily,
    onJumpToFolder,
    onOpenFolder,
    onMenuFolder,
    onSelectFolder,
    onDetailFolder,
    onToggleFolder,
  }: MemoRowProps) {
    if (row.kind === "section-header") {
      return (
        <div className="section-h" style={row.isFirst ? { paddingTop: 6 } : undefined}>
          {row.label} <span className="section-count">{row.count}</span>
        </div>
      );
    }
    if (row.kind === "list-head") {
      return (
        <div className="list">
          <ListHeaderBar sort={sort} sortOrder={sortOrder} onToggleSort={onToggleSort} />
        </div>
      );
    }

    const buildFolderProps = (folder: Folder, colIdx: number): FolderProps => {
      const s = statOf(folder.id);
      return {
        folder,
        onOpen: onOpenFolder,
        onMenu: onMenuFolder,
        onSelect: onSelectFolder,
        onDetail: onDetailFolder,
        onSelectToggle: onToggleFolder,
        selected: (selMask & (1 << colIdx)) !== 0,
        focused: focusCol === colIdx,
        itemCount: s.items,
        subfolderCount: s.subfolders,
      };
    };

    if (row.kind === "folder-details") {
      return (
        <div className="list">
          <FolderRow {...buildFolderProps(row.folder, 0)} />
        </div>
      );
    }

    if (row.kind === "folders-row") {
      return (
        <div
          className="grid folders"
          data-layout={layout}
          style={
            measured
              ? {
                  gridTemplateColumns: `repeat(${row.cols}, minmax(0, 1fr))`,
                  columnGap: row.colGap,
                  paddingBottom: row.paddingBottom,
                }
              : { paddingBottom: row.paddingBottom }
          }
        >
          {row.entries.map((entry, idx) =>
            entry.kind === "folder" ? (
              <FolderCard key={`folder-${entry.folder.id}`} {...buildFolderProps(entry.folder, idx)} />
            ) : (
              <FileFolderCard
                key={entry.item.id}
                item={entry.item}
                tags={tags}
                tagMap={tagMap}
                onStar={onStarItem}
                onMenu={onMenuItem}
                onOpen={onOpenItem}
                onSelect={onSelectItem}
                onDetail={onDetailItem}
                selected={(selMask & (1 << idx)) !== 0}
                focused={focusCol === idx}
                onSelectToggle={onToggleItem}
                showExtensions={showExtensions}
                showDetails={showDetails}
              />
            )
          )}
        </div>
      );
    }

    const buildItemProps = (item: DriveFile, counts: Map<string, number>, colIdx: number): ItemProps => ({
      item,
      tags,
      tagMap,
      onStar: onStarItem,
      onMenu: onMenuItem,
      onOpen: onOpenItem,
      onSelect: onSelectItem,
      onDetail: onDetailItem,
      versionCount: counts.get(item.familyKey),
      onPickFamily,
      selected: (selMask & (1 << colIdx)) !== 0,
      focused: focusCol === colIdx,
      onSelectToggle: onToggleItem,
      showExtensions,
      showDetails,
      folderName: showWatchFolder
        ? (item.folderId != null ? folderMap.get(item.folderId)?.name ?? null : null)
        : undefined,
      onJumpToFolder: showWatchFolder ? onJumpToFolder : undefined,
    });

    if (layout === "details") {
      return (
        <div className="list">
          {row.items.map((item, idx) => (
            <FileRow key={item.id} {...buildItemProps(item, row.counts, idx)} />
          ))}
        </div>
      );
    }
    if (layout === "content") {
      return (
        <div className="content-rows" style={{ paddingBottom: row.paddingBottom }}>
          {row.items.map((item, idx) => (
            <FileContent key={item.id} {...buildItemProps(item, row.counts, idx)} />
          ))}
        </div>
      );
    }
    if (layout === "list") {
      return (
        <div
          className="list-flow vlist-grid-row"
          style={{
            display: "grid",
            gridTemplateColumns: `repeat(${row.cols}, minmax(0, 1fr))`,
            columnGap: row.colGap,
            paddingBottom: row.paddingBottom,
          }}
        >
          {row.items.map((item, idx) => (
            <FileListItem key={item.id} {...buildItemProps(item, row.counts, idx)} />
          ))}
        </div>
      );
    }
    if (layout === "tiles") {
      return (
        <div
          className="tiles"
          style={
            measured
              ? {
                  gridTemplateColumns: `repeat(${row.cols}, minmax(0, 1fr))`,
                  columnGap: row.colGap,
                  paddingBottom: row.paddingBottom,
                }
              : { paddingBottom: row.paddingBottom }
          }
        >
          {row.items.map((item, idx) => (
            <FileTile key={item.id} {...buildItemProps(item, row.counts, idx)} />
          ))}
        </div>
      );
    }
    return (
      <div
        className="grid"
        data-layout={layout}
        style={
          measured
            ? {
                gridTemplateColumns: `repeat(${row.cols}, minmax(0, 1fr))`,
                columnGap: row.colGap,
                paddingBottom: row.paddingBottom,
              }
            : { paddingBottom: row.paddingBottom }
        }
      >
        {row.items.map((item, idx) => (
          <FileCard key={item.id} {...buildItemProps(item, row.counts, idx)} />
        ))}
      </div>
    );
  },
  (prev, next) =>
    prev.row === next.row &&
    prev.selMask === next.selMask &&
    prev.focusCol === next.focusCol &&
    prev.measured === next.measured &&
    prev.layout === next.layout &&
    prev.showExtensions === next.showExtensions &&
    prev.showDetails === next.showDetails &&
    prev.showWatchFolder === next.showWatchFolder &&
    prev.tags === next.tags &&
    prev.tagMap === next.tagMap &&
    prev.folderMap === next.folderMap &&
    prev.statOf === next.statOf &&
    (prev.row.kind !== "list-head" || (prev.sort === next.sort && prev.sortOrder === next.sortOrder))
);

export function VirtualizedDriveView({
  scrollElementRef,
  layout,
  compact,
  currentFolders,
  collapsedItems,
  groupedCollapsed,
  nonMediaFiles,
  mediaFiles,
  tags,
  tagMap,
  folderMap,
  selectedSet,
  activeRovingKey,
  showExtensions,
  showDetails,
  showWatchFolder,
  sort,
  sortOrder,
  onToggleSort,
  statOf,
  hasMore,
  onApproachEnd,
  scrollHeaderKey = 0,
  onStarItem,
  onMenuItem,
  onOpenItem,
  onSelectItem,
  onDetailItem,
  onToggleItem,
  onPickFamily,
  onJumpToFolder,
  onOpenFolder,
  onMenuFolder,
  onSelectFolder,
  onDetailFolder,
  onToggleFolder,
  navHandleRef,
}: VirtualizedDriveViewProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [wrapperEl, setWrapperEl] = useState<HTMLDivElement | null>(null);
  const setWrapper = useCallback((node: HTMLDivElement | null) => {
    wrapperRef.current = node;
    setWrapperEl(node);
  }, []);

  // Deterministic initial dimensions keep SSR and initial client hydration identical;
  // useLayoutEffect synchronously measures real trackWidth/viewportWidth/scrollMargin pre-paint.
  const [measure, setMeasure] = useState({
    measured: false,
    trackWidth: 1120,
    viewportWidth: 1440,
    scrollMargin: 0,
  });

  useLayoutEffect(() => {
    const wrapper = wrapperEl ?? wrapperRef.current;
    if (!wrapper) return;
    const scroller =
      scrollElementRef.current ??
      (wrapper.closest(".content.scroll") as HTMLDivElement | null);
    if (!scroller) return;

    const update = () => {
      const tw = wrapper.clientWidth || scroller.clientWidth;
      const vw = window.innerWidth;
      const wRect = wrapper.getBoundingClientRect();
      const sRect = scroller.getBoundingClientRect();
      const sm = Math.max(0, Math.round(wRect.top - sRect.top + scroller.scrollTop));
      setMeasure((prev) =>
        prev.measured &&
        prev.trackWidth === tw &&
        prev.viewportWidth === vw &&
        prev.scrollMargin === sm
          ? prev
          : { measured: true, trackWidth: tw, viewportWidth: vw, scrollMargin: sm }
      );
    };

    update();
    const ro = new ResizeObserver(update);
    ro.observe(scroller);
    window.addEventListener("resize", update);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [wrapperEl, scrollElementRef, groupedCollapsed, currentFolders.length, layout, compact, scrollHeaderKey]);

  const folderSpec = useMemo(
    () => getCardGridSpec(measure.trackWidth, measure.viewportWidth, layout, compact, true),
    [measure.trackWidth, measure.viewportWidth, layout, compact]
  );

  const itemSpec = useMemo(
    () => getItemGridSpec(measure.trackWidth, measure.viewportWidth, layout, compact),
    [measure.trackWidth, measure.viewportWidth, layout, compact]
  );

  const rows: VirtualRow[] = useMemo(() => {
    const out: VirtualRow[] = [];

    const pushFolderGrid = (extraNonMedia: DriveFile[]) => {
      const entries: GridEntry[] = [
        ...currentFolders.map((folder) => ({ kind: "folder" as const, folder, key: fk(folder.id) })),
        ...extraNonMedia.map((item) => ({ kind: "nonmedia" as const, item, key: ik(item.id) })),
      ];
      if (!entries.length) return;
      const chunks = chunkIntoRows(entries, folderSpec.cols);
      chunks.forEach((chunk, idx) => {
        const isLast = idx === chunks.length - 1;
        out.push({
          kind: "folders-row",
          key: `frow-${chunk.map((e) => e.key).join("_")}`,
          entries: chunk,
          cols: folderSpec.cols,
          colGap: folderSpec.colGap,
          paddingBottom: isLast ? 18 : folderSpec.rowGap,
        });
      });
    };

    const pushItemChunks = (
      sectionKey: string,
      list: DriveFile[],
      counts: Map<string, number>
    ) => {
      const chunks = chunkIntoRows(list, itemSpec.cols);
      chunks.forEach((chunk, idx) => {
        const isLast = idx === chunks.length - 1;
        out.push({
          kind: "items-row",
          key: `${sectionKey}-irow-${chunk[0].id}-${chunk.length}`,
          items: chunk,
          counts,
          cols: itemSpec.cols,
          colGap: itemSpec.colGap,
          paddingBottom: isLast ? 0 : itemSpec.rowGap,
        });
      });
    };

    if (groupedCollapsed) {
      pushFolderGrid(layout === "xl" ? nonMediaFiles : []);
      const hadFolders = out.length > 0;
      groupedCollapsed.forEach((g, idx) => {
        out.push({
          kind: "section-header",
          key: `sec-${g.label}`,
          label: g.label,
          count: g.list.length,
          isFirst: idx === 0 && !hadFolders,
        });
        if (layout === "details") {
          out.push({ kind: "list-head", key: `lhead-${g.label}` });
        }
        pushItemChunks(`grp-${g.label}`, g.list, g.counts);
      });
      return out;
    }

    if (layout === "details") {
      currentFolders.forEach((folder) => {
        out.push({
          kind: "folder-details",
          key: `dfold-${folder.id}`,
          folder,
          selKey: fk(folder.id),
        });
      });
      pushItemChunks("flat", collapsedItems.list, collapsedItems.counts);
      return out;
    }

    pushFolderGrid(layout === "xl" ? nonMediaFiles : []);
    const flatItems = layout === "xl" ? mediaFiles : collapsedItems.list;
    pushItemChunks("flat", flatItems, collapsedItems.counts);
    return out;
  }, [
    groupedCollapsed,
    layout,
    currentFolders,
    nonMediaFiles,
    collapsedItems,
    mediaFiles,
    folderSpec.cols,
    folderSpec.colGap,
    folderSpec.rowGap,
    itemSpec.cols,
    itemSpec.colGap,
    itemSpec.rowGap,
  ]);

  const navIndex = useMemo(() => {
    const selectableRows: SelectableRowInfo[] = [];
    const keyToPos = new Map<SelKey, { sIdx: number; cIdx: number; vIdx: number }>();

    rows.forEach((row, vIdx) => {
      let keys: SelKey[] | null = null;
      let cols = 1;
      if (row.kind === "folders-row") {
        keys = row.entries.map((e) => e.key);
        cols = row.cols;
      } else if (row.kind === "folder-details") {
        keys = [row.selKey];
        cols = 1;
      } else if (row.kind === "items-row") {
        keys = row.items.map((i) => ik(i.id));
        cols = row.cols;
      }
      if (!keys || !keys.length) return;
      const sIdx = selectableRows.length;
      selectableRows.push({ vIdx, cols, keys });
      keys.forEach((k, cIdx) => keyToPos.set(k, { sIdx, cIdx, vIdx }));
    });
    return { selectableRows, keyToPos };
  }, [rows]);

  const navIndexRef = useRef(navIndex);
  navIndexRef.current = navIndex;

  const estimateRowSize = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return 100;
      if (row.kind === "section-header") return row.isFirst ? 36 : 48;
      if (row.kind === "list-head") return 28;
      if (row.kind === "folder-details") return compact ? 34 : 46;
      if (row.kind === "folders-row") return (compact ? 48 : 56) + row.paddingBottom;

      if (layout === "details") return compact ? 34 : 46;
      if (layout === "content") {
        const hasTags = showDetails && row.items.some((it) => it.tags.length > 0);
        return (compact ? 70 : hasTags ? 95 : 84) + row.paddingBottom;
      }
      if (layout === "list") return 34 + row.paddingBottom;
      if (layout === "tiles") {
        const hasTags = showDetails && row.items.some((it) => it.tags.length > 0);
        return (compact ? 62 : hasTags ? 107 : 80) + row.paddingBottom;
      }
      if (layout === "xl") return Math.round(itemSpec.cardWidth + 2) + row.paddingBottom;

      const padX = compact ? 16 : layout === "small" ? 20 : 26;
      const thumbRatio = compact ? 1.6 : 4 / 3;
      const thumbH = Math.max(40, (itemSpec.cardWidth - padX - 2) / thumbRatio);
      const hasTags = showDetails && row.items.some((it) => it.tags.length > 0);
      const textH = compact ? 52 : layout === "small" ? 64 : 80;
      const extraTags = hasTags ? 24 : 0;
      return Math.round(thumbH + padX + textH + extraTags) + row.paddingBottom;
    },
    [rows, layout, compact, itemSpec.cardWidth, showDetails]
  );

  // Below this display count, normal CSS flow with `content-visibility: auto` outperforms
  // row virtualization by avoiding React mount/unmount churn and image re-decode on scroll.
  const totalDisplayCount = useMemo(
    () =>
      currentFolders.length +
      (groupedCollapsed
        ? groupedCollapsed.reduce((sum, g) => sum + g.list.length, 0)
        : collapsedItems.list.length),
    [currentFolders.length, groupedCollapsed, collapsedItems.list.length]
  );
  const shouldVirtualize = hasMore || totalDisplayCount > VIRTUALIZE_THRESHOLD;

  // Overscan + block quantization tuned per layout height so each virtual window covers
  // a deep pre-painted buffer while keeping each mount batch small and cascade-free.
  const overscan =
    layout === "list"
      ? 16
      : layout === "details"
        ? 14
        : layout === "content"
          ? 8
          : layout === "tiles"
            ? 6
            : 5;
  const quant =
    layout === "list"
      ? 4
      : layout === "details" || layout === "content"
        ? 3
        : 2;
  const rangeExtractor = useCallback(
    (range: Range) => {
      const start = Math.max(0, Math.floor((range.startIndex - overscan) / quant) * quant);
      const end = Math.min(
        range.count - 1,
        Math.ceil((range.endIndex + overscan + 1) / quant) * quant - 1
      );
      const next: number[] = [];
      for (let i = start; i <= end; i++) next.push(i);
      return next;
    },
    [overscan, quant]
  );

  const needsDynamicItemMeasure =
    layout === "large" ||
    layout === "medium" ||
    layout === "small" ||
    layout === "content" ||
    layout === "tiles";

  const getItemKey = useCallback(
    (index: number) => rows[index]?.key ?? index,
    [rows]
  );

  const virtualizer = useQuantizedVirtualizer<HTMLDivElement, HTMLDivElement>(
    {
      count: rows.length,
      enabled: shouldVirtualize,
      getScrollElement: () =>
        scrollElementRef.current ??
        ((wrapperRef.current?.closest(".content.scroll") as HTMLDivElement | null) ?? null),
      getItemKey,
      estimateSize: estimateRowSize,
      overscan,
      rangeExtractor,
      scrollMargin: measure.scrollMargin,
      initialRect: { width: 1120, height: 900 },
    },
    wrapperRef,
    measure.scrollMargin
  );

  // Invalidate cached dynamic row heights when rows dataset, grid geometry, or density change.
  useLayoutEffect(() => {
    if (!shouldVirtualize) return;
    virtualizer.measure();
  }, [
    shouldVirtualize,
    virtualizer,
    rows,
    itemSpec.cols,
    itemSpec.cardWidth,
    layout,
    compact,
    showDetails,
    showExtensions,
  ]);

  const virtualRows = shouldVirtualize ? virtualizer.getVirtualItems() : null;
  const lastVirtualRowIdx =
    virtualRows && virtualRows.length ? virtualRows[virtualRows.length - 1].index : -1;

  // Trigger next server page fetch before reaching the bottom when >600 items exist.
  const lastApproachedCountRef = useRef(-1);
  useEffect(() => {
    if (!shouldVirtualize || !hasMore || !onApproachEnd || lastVirtualRowIdx < 0 || !rows.length) {
      return;
    }
    if (lastVirtualRowIdx >= rows.length - 8 && lastApproachedCountRef.current !== rows.length) {
      lastApproachedCountRef.current = rows.length;
      onApproachEnd();
    }
  }, [shouldVirtualize, hasMore, onApproachEnd, lastVirtualRowIdx, rows.length]);

  useEffect(() => {
    navHandleRef.current = {
      scrollToKey: (key, align = "auto") => {
        if (!shouldVirtualize) {
          const el = wrapperRef.current?.querySelector(
            `[data-key="${CSS.escape(key)}"]`
          ) as HTMLElement | null;
          if (!el) return false;
          const block =
            align === "center" ? "center" : align === "start" ? "start" : "nearest";
          el.scrollIntoView({ block });
          return true;
        }
        const hit = navIndexRef.current.keyToPos.get(key);
        if (!hit) return false;
        virtualizer.scrollToIndex(hit.vIdx, { align });
        return true;
      },
      stepArrow: (arrowKey, currentKey, visibleKeys) => {
        const { selectableRows, keyToPos } = navIndexRef.current;
        if (!selectableRows.length || !visibleKeys.length) return null;
        if (!currentKey) return visibleKeys[0] ?? null;
        const pos = keyToPos.get(currentKey);
        if (!pos) return visibleKeys[0] ?? null;

        const isLinear = layout === "details" || layout === "content";
        if (arrowKey === "ArrowRight" && !isLinear) {
          const idx = visibleKeys.indexOf(currentKey);
          return idx >= 0 && idx + 1 < visibleKeys.length ? visibleKeys[idx + 1] : currentKey;
        }
        if (arrowKey === "ArrowLeft" && !isLinear) {
          const idx = visibleKeys.indexOf(currentKey);
          return idx > 0 ? visibleKeys[idx - 1] : currentKey;
        }

        const dir = arrowKey === "ArrowDown" || arrowKey === "ArrowRight" ? 1 : -1;
        const nextRow = selectableRows[pos.sIdx + dir];
        if (!nextRow) return currentKey;
        const curRow = selectableRows[pos.sIdx];
        if (nextRow.cols === curRow.cols) {
          return nextRow.keys[Math.min(pos.cIdx, nextRow.keys.length - 1)] ?? currentKey;
        }
        const scaledCol = Math.round(
          (pos.cIdx / Math.max(1, curRow.cols - 1)) * Math.max(0, nextRow.cols - 1)
        );
        return nextRow.keys[Math.min(nextRow.keys.length - 1, Math.max(0, scaledCol))] ?? currentKey;
      },
    };
    return () => {
      navHandleRef.current = null;
    };
  }, [navHandleRef, virtualizer, layout, shouldVirtualize]);

  const renderRowContent = (row: VirtualRow) => {
    const { selMask, focusCol } = rowSelBitmask(row, selectedSet, activeRovingKey);
    return (
      <MemoVirtualRow
        row={row}
        selMask={selMask}
        focusCol={focusCol}
        measured={measure.measured}
        layout={layout}
        tags={tags}
        tagMap={tagMap}
        folderMap={folderMap}
        showExtensions={showExtensions}
        showDetails={showDetails}
        showWatchFolder={showWatchFolder}
        sort={sort}
        sortOrder={sortOrder}
        onToggleSort={onToggleSort}
        statOf={statOf}
        onStarItem={onStarItem}
        onMenuItem={onMenuItem}
        onOpenItem={onOpenItem}
        onSelectItem={onSelectItem}
        onDetailItem={onDetailItem}
        onToggleItem={onToggleItem}
        onPickFamily={onPickFamily}
        onJumpToFolder={onJumpToFolder}
        onOpenFolder={onOpenFolder}
        onMenuFolder={onMenuFolder}
        onSelectFolder={onSelectFolder}
        onDetailFolder={onDetailFolder}
        onToggleFolder={onToggleFolder}
      />
    );
  };

  const innerList = shouldVirtualize ? (
    <div
      ref={setWrapper}
      className="vlist-wrap"
      style={{ height: virtualizer.getTotalSize() }}
    >
      {(virtualRows ?? []).map((vRow) => {
        const row = rows[vRow.index];
        if (!row) return null;
        const shouldMeasure =
          row.kind === "folders-row" ||
          (needsDynamicItemMeasure && row.kind === "items-row");
        return (
          <div
            key={row.key}
            data-index={vRow.index}
            ref={shouldMeasure ? virtualizer.measureElement : undefined}
            className="vrow"
            style={{
              top: Math.round(vRow.start - measure.scrollMargin),
            }}
          >
            {renderRowContent(row)}
          </div>
        );
      })}
    </div>
  ) : (
    <div ref={setWrapper} className="vlist-static">
      {rows.map((row) => (
        <div key={row.key} className="vrow-static">
          {renderRowContent(row)}
        </div>
      ))}
    </div>
  );

  // In flat details view, render the shared column header directly above the virtualized rows.
  if (!groupedCollapsed && layout === "details") {
    return (
      <div className="list">
        <ListHeaderBar sort={sort} sortOrder={sortOrder} onToggleSort={onToggleSort} />
        {innerList}
      </div>
    );
  }

  return innerList;
}
