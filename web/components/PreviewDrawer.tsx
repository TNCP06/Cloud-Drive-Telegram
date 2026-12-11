"use client";

import Image from "next/image";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Icon } from "@/lib/icons";
import { KINDS, TAG_COLORS } from "@/lib/kinds";
import { fileTypeFor } from "@/lib/fileType";
import { fmtSize, fmtDate, fmtDuration, trashDaysLeft } from "@/lib/format";
import { getCachedGallery, loadGallery } from "@/lib/gallery-cache";
import { getCachedPreviewSrc, loadPreviewImage } from "@/lib/preview-cache";
import { TagPicker } from "./TagPicker";
import { VideoPlayer, type VideoQualityOption } from "./VideoPlayer";
import { DocPreview } from "./DocPreview";
import { SubtitleDialog } from "./SubtitleDialog";
import { SHORTCUTS, withShortcut } from "@/lib/shortcuts";
import { reharvestThumbnail, uploadThumbnail } from "@/app/actions";
import type { DriveFile, Folder, GalleryPart, Kind, Tag, WatchProgress } from "@/lib/types";

const THUMB_MAX_DIM = 320;
const THUMB_QUALITY = 0.85;

// All video formats the streamer can serve. Non-browser-native containers (MKV, AVI, …)
// are served as-is on first play and background-transcoded to MP4 for subsequent views.
const STREAMABLE_EXTS = new Set([
  ".mp4", ".webm", ".m4v", ".mov",
  ".mkv", ".avi", ".flv", ".3gp", ".ts",
]);

function isPartStreamableVideo(part: GalleryPart | undefined, itemKind: Kind): boolean {
  if (!part || itemKind !== "media" || !part.partId || !part.fileName) return false;
  const dot = part.fileName.lastIndexOf(".");
  if (dot < 0) return false;
  return STREAMABLE_EXTS.has(part.fileName.substring(dot).toLowerCase());
}

async function resizeToJpeg(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new window.Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, THUMB_MAX_DIM / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.round(img.naturalWidth * scale);
      const h = Math.round(img.naturalHeight * scale);
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      canvas.getContext("2d")!.drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL("image/jpeg", THUMB_QUALITY));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Cannot load image.")); };
    img.src = url;
  });
}

async function videoFrameToJpeg(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const video = document.createElement("video");
    const url = URL.createObjectURL(file);
    video.muted = true;
    video.preload = "metadata";
    video.onloadedmetadata = () => {
      video.currentTime = video.duration > 2 ? 1 : video.duration / 2;
    };
    video.onseeked = () => {
      const vw = video.videoWidth || THUMB_MAX_DIM;
      const vh = video.videoHeight || THUMB_MAX_DIM;
      const scale = Math.min(1, THUMB_MAX_DIM / Math.max(vw, vh));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(vw * scale);
      canvas.height = Math.round(vh * scale);
      canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/jpeg", THUMB_QUALITY));
    };
    video.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Browser cannot decode this video format.")); };
    setTimeout(() => { URL.revokeObjectURL(url); reject(new Error("Video load timed out.")); }, 20_000);
    video.src = url;
  });
}

export function PreviewDrawer({
  item,
  tags,
  folders = [],
  allFiles = [],
  hasPrevFile = false,
  hasNextFile = false,
  onNavigateFile,
  onClose,
  onSave,
  onUngroupVariant,
  onDownload,
  onToggleStar,
  onWatchProgress,
  navFiles,
  onJumpToFile,
  onJumpToFolder,
  initialEditing = false,
  initialShowDetails = false,
  detailsOnly = false,
}: {
  item: DriveFile;
  tags: Tag[];
  folders?: Folder[];
  allFiles?: DriveFile[];
  hasPrevFile?: boolean;
  hasNextFile?: boolean;
  onNavigateFile?: (delta: number) => void;
  onClose: () => void;
  onSave: (
    item: DriveFile,
    input: { title: string; kind: Kind; tags: string; applyToAllVariants?: boolean }
  ) => void;
  onUngroupVariant?: (variant: DriveFile, newTitle: string) => void;
  onDownload?: () => void;
  onToggleStar?: () => void;
  onWatchProgress?: (itemId: number, watch: WatchProgress) => void;
  navFiles?: DriveFile[];
  onJumpToFile?: (file: DriveFile) => void;
  onJumpToFolder?: (folderId: number | null) => void;
  initialEditing?: boolean;
  initialShowDetails?: boolean;
  detailsOnly?: boolean;
}) {
  const router = useRouter();
  // Fine-grained file type (PDF/Word/Excel/…) derived from the part's file name.
  const ft = fileTypeFor(item);
  const tagMap = useMemo(() => new Map<number, Tag>(tags.map((t) => [t.id, t])), [tags]);
  const itemTags = item.tags.map((id) => tagMap.get(id)).filter(Boolean) as Tag[];

  const hasVariants = Boolean(item.variants && item.variants.length > 1);
  const [editing, setEditing] = useState(initialEditing);
  const [applyToAllVariants, setApplyToAllVariants] = useState(true);
  const [title, setTitle] = useState(item.name);
  const [kind, setKind] = useState<Kind>(item.kind);
  const [tagsText, setTagsText] = useState(itemTags.map((t) => t.name).join(", "));
  const [thumbBusy, setThumbBusy] = useState(false);
  const [thumbMsg, setThumbMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const activeThumbRef = useRef<HTMLButtonElement>(null);
  const closeDetails = () => setShowDetails(false);
  // A fullscreen element owns the browser top layer; close it before opening a sibling dialog.
  const openPopup = (open: () => void) => {
    if (!document.fullscreenElement) {
      open();
      return;
    }
    document.exitFullscreen().catch(() => {}).finally(open);
  };
  // Photo viewing affordances (mirror the PikPak bottom box: counter + filmstrip + rotate/fullscreen).
  const [rotation, setRotation] = useState(0);
  // Pinch/double-tap zoom state for a still image: scale + pan offset, applied as one transform.
  const [zoom, setZoom] = useState({ s: 1, x: 0, y: 0 });
  // `smooth` animates the deliberate jumps (rotate, double-tap) but is switched off during a pinch
  // so the image tracks the fingers instead of lagging a transition behind them.
  const [smooth, setSmooth] = useState(true);
  const tapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (tapTimer.current) clearTimeout(tapTimer.current); }, []);
  // Rotating drops any zoom: the turn refits the photo to the stage, and a stale pan offset would
  // land it off-centre on the new axis.
  const rotate = () => {
    setSmooth(true);
    setZoom({ s: 1, x: 0, y: 0 });
    setRotation((r) => (r + 90) % 360);
  };
  // The bottom box is shown by default; "collapse" hides its filmstrip (chevron or the "E" key).
  // The preference is persisted so a chosen expand/collapse survives reloads & other items.
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try { return localStorage.getItem("viewer-strip-collapsed") === "1"; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem("viewer-strip-collapsed", collapsed ? "1" : "0"); } catch {}
  }, [collapsed]);
  // Horizontal filmstrip scroller (ref + overflow flag drive the left/right scroll buttons).
  const stripRef = useRef<HTMLDivElement>(null);
  const viewerBottomRef = useRef<HTMLDivElement>(null);
  const floatPillRef = useRef<HTMLDivElement>(null);
  const [stripOverflow, setStripOverflow] = useState(false);
  const scrollStrip = (dir: number) =>
    stripRef.current?.scrollBy({ left: dir * Math.max(240, stripRef.current.clientWidth * 0.8), behavior: "smooth" });
  // Floating chrome (title bar, control float-row, nav arrows) slides away when the cursor leaves
  // the window, and — in fullscreen — after the mouse sits idle for a few seconds. On touch it is
  // the tap on the media that toggles it (see handleTouchEnd), gallery-app style.
  const [chromeHidden, setChromeHidden] = useState(false);
  // Collapse state to put back when leaving fullscreen, if entering it folded the strip away.
  const preFullscreenCollapsed = useRef<boolean | null>(null);
  // Fullscreen the WHOLE viewer (not just the media) so the title, controls and filmstrip stay
  // visible in fullscreen — otherwise an expanded strip would vanish on entering fullscreen.
  const toggleFullscreen = useCallback(() => {
    const el = viewerRef.current;
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else el.requestFullscreen?.().then(lockToMediaOrientation).catch(() => {});
  }, []);
  // On a phone, a landscape photo/video in fullscreen is otherwise letterboxed into a sliver of a
  // portrait screen. Turn the screen to match the media instead. Best-effort by design: the API
  // needs fullscreen, is Android-only in practice (iOS Safari has no lock), and rejects outright
  // when the OS rotation lock is on — every one of those is a no-op here, never an error.
  const lockToMediaOrientation = async () => {
    if (!matchMedia("(hover: none)").matches) return;
    const media = viewerRef.current?.querySelector<HTMLVideoElement | HTMLImageElement>("video, img");
    const w = media instanceof HTMLVideoElement ? media.videoWidth : media?.naturalWidth ?? 0;
    const h = media instanceof HTMLVideoElement ? media.videoHeight : media?.naturalHeight ?? 0;
    if (!w || !h) return;
    // `lock`/`unlock` predate this TS lib's ScreenOrientation and are absent on iOS at runtime.
    const orientation = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
    try { await orientation.lock?.(w > h ? "landscape" : "portrait"); } catch {}
  };
  // Loop and picture-in-picture both live as buttons in the Plyr control bar, so the shortcuts just
  // press them: one implementation, and the button's lit/unlit state stays the single source of
  // truth (a shortcut that flipped `video.loop` behind the button's back would desync the two).
  const clickPlayerControl = (selector: string) =>
    document.querySelector<HTMLButtonElement>(`.viewer-video ${selector}`)?.click();
  const toggleVideoLoop = () => clickPlayerControl(".plyr__control.tcd-loop");
  const toggleVideoPip = () => clickPlayerControl('.plyr__control[data-plyr="pip"]');
  // Initialise from cache — if the gallery was already loaded (or pre-fetched),
  // all photos appear instantly on first render without a cover flash.
  const [gallery, setGallery] = useState<GalleryPart[] | null>(() =>
    item.kind === "media" && item.parts > 1 ? getCachedGallery(item.id) ?? null : null
  );
  const [activeIdx, setActiveIdx] = useState(0);
  // Galleries for EVERY multi-part item in the nav list, so the filmstrip can show every photo as
  // its own thumb even when the open item itself has no parts. Loaded once (cached) per session.
  const [galMap, setGalMap] = useState<Record<number, GalleryPart[]>>({});
  // When a strip thumb belongs to a DIFFERENT album, remember which part to land on after the jump.
  const pendingPartRef = useRef<{ id: number; idx: number } | null>(null);
  // Detail panel is hidden behind the kebab button; photos show full-screen.
  const [showDetails, setShowDetails] = useState(initialEditing || initialShowDetails);
  const [subsOpen, setSubsOpen] = useState(false);
  const [subsBump, setSubsBump] = useState(0);
  // Holds the fully preloaded high-res image URL so the instant thumbnail stays displayed
  // until the high-res image is completely decoded in memory (avoids top-to-bottom scanlines).
  const [loadedStreamSrc, setLoadedStreamSrc] = useState<string | null>(null);

  // Resolve all quality variants for this video (if any)
  const qualityOptions = useMemo<VideoQualityOption[]>(() => {
    if (item.kind !== "media") return [];
    const vars = (item.variants && item.variants.length > 0)
      ? item.variants
      : (allFiles && item.quality != null)
        ? allFiles.filter(
            (f) => f.kind === "media" && f.familyKey === item.familyKey && f.quality != null
          )
        : [];

    if (vars.length <= 1) return [];

    const seen = new Set<number>();
    const opts: VideoQualityOption[] = [];
    const sorted = [...vars].sort((a, b) => (b.quality ?? 0) - (a.quality ?? 0) || b.size - a.size);

    for (const v of sorted) {
      const q = v.quality;
      const pid = v.firstPartId;
      if (q && pid && !seen.has(q)) {
        seen.add(q);
        opts.push({
          quality: q,
          label: v.qualityLabel || `${q}p`,
          partId: pid,
          src: `/api/stream/${pid}`,
          size: v.size,
        });
      }
    }
    return opts;
  }, [item, allFiles]);

  // Reset form when the opened item changes (or when leaving edit mode).
  useEffect(() => {
    setEditing(initialEditing);
    setShowDetails(initialEditing || initialShowDetails);
    setTitle(item.name);
    setKind(item.kind);
    setTagsText(item.tags.map((id) => tagMap.get(id)?.name).filter(Boolean).join(", "));
    setThumbMsg(null);
  }, [item.id, item.name, item.kind, item.tags, tagMap, initialEditing, initialShowDetails]);

  // A fresh photo/part always starts un-rotated and un-zoomed.
  useEffect(() => {
    setRotation(0);
    setZoom({ s: 1, x: 0, y: 0 });
  }, [item.id, activeIdx]);

  // Keep the active thumbnail scrolled into view as the current media changes.
  useEffect(() => {
    activeThumbRef.current?.scrollIntoView({ inline: "center", block: "nearest" });
  }, [item.id, collapsed]);

  // Auto-hide the floating chrome: hide when the cursor leaves the window; in fullscreen also hide
  // after the mouse is idle a few seconds, revealing it again on any movement.
  useEffect(() => {
    let idle: ReturnType<typeof setTimeout> | undefined;
    const clearIdle = () => { if (idle) { clearTimeout(idle); idle = undefined; } };
    const onMove = () => {
      setChromeHidden((prev) => (prev ? false : prev));
      clearIdle();
      if (document.fullscreenElement) idle = setTimeout(() => setChromeHidden(true), 3000);
    };
    const onOut = (e: MouseEvent) => {
      // Only hide if the mouse actually left the document window on a desktop cursor
      if (!e.relatedTarget && e.clientY <= 0) setChromeHidden(true);
    };
    const onOver = () => setChromeHidden((prev) => (prev ? false : prev));
    const onFsChange = () => {
      clearIdle();
      setChromeHidden(false);
      if (document.fullscreenElement) {
        // A filmstrip costs 60–95px of a phone screen that fullscreen exists to give back, so fold
        // it away on entry — remembering the choice so leaving fullscreen restores it untouched.
        if (matchMedia("(max-width: 800px)").matches) {
          setCollapsed((prev) => { preFullscreenCollapsed.current = prev; return true; });
        }
      } else {
        if (preFullscreenCollapsed.current !== null) {
          setCollapsed(preFullscreenCollapsed.current);
          preFullscreenCollapsed.current = null;
        }
        try { (screen.orientation as ScreenOrientation & { unlock?: () => void }).unlock?.(); } catch {}
      }
    };

    document.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("mouseout", onOut, { passive: true });
    document.addEventListener("mouseover", onOver, { passive: true });
    document.addEventListener("fullscreenchange", onFsChange);
    return () => {
      clearIdle();
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("mouseout", onOut);
      document.removeEventListener("mouseover", onOver);
      document.removeEventListener("fullscreenchange", onFsChange);
    };
  }, []);

  const onRefreshThumb = async () => {
    setThumbBusy(true);
    setThumbMsg(null);
    try {
      const r = await reharvestThumbnail(item.id);
      if (r.harvested > 0) {
        router.refresh();
        setThumbMsg(`Thumbnail fetched (${r.harvested} part${r.harvested > 1 ? "s" : ""}).`);
      } else if (!r.error) {
        setThumbMsg("Thumbnail already up-to-date.");
      } else {
        setThumbMsg(r.error);
      }
    } catch {
      setThumbMsg("Failed — check bot logs.");
    } finally {
      setThumbBusy(false);
    }
  };

  const onUploadThumb = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setThumbBusy(true);
    setThumbMsg(file.type.startsWith("video/") ? "Extracting frame…" : "Resizing…");
    try {
      const dataUrl = file.type.startsWith("video/")
        ? await videoFrameToJpeg(file)
        : await resizeToJpeg(file);
      const b64 = dataUrl.split(",")[1];
      const r = await uploadThumbnail(item.id, "image/jpeg", b64);
      if (r.ok) {
        router.refresh();
        setThumbMsg(`Saved (${r.updated} part${r.updated !== 1 ? "s" : ""}).`);
      } else {
        setThumbMsg(r.error ?? "Upload failed.");
      }
    } catch (err) {
      setThumbMsg(err instanceof Error ? err.message : "Failed to process file.");
    } finally {
      setThumbBusy(false);
      e.target.value = "";
    }
  };

  // Album gallery is loaded on-demand (only for multi-part media). The cover (item.thumb)
  // shows instantly; the thumbnail strip appears after the fetch completes. When arriving via a
  // strip thumb of a different album, land on that album's chosen part instead of the first;
  // otherwise resume the last watched part if present.
  const watchPartIdRef = useRef<number | null>(item.watch?.partId ?? null);
  watchPartIdRef.current = item.watch?.partId ?? null;
  useEffect(() => {
    const pending = pendingPartRef.current;
    pendingPartRef.current = null;
    const savedPartId = watchPartIdRef.current;
    const applyWatchPart = (list: GalleryPart[]) => {
      if (pending && pending.id === item.id) return;
      if (savedPartId != null) {
        const idx = list.findIndex((p) => p.partId === savedPartId);
        if (idx >= 0) setActiveIdx(idx);
      }
    };
    setActiveIdx(pending && pending.id === item.id ? pending.idx : 0);
    if (item.kind === "media" && item.parts > 1) {
      // Cache hit → render immediately without touching the database at all.
      const cached = getCachedGallery(item.id);
      if (cached) {
        setGallery(cached);
        applyWatchPart(cached);
        return;
      }
      let alive = true;
      setGallery(null);
      loadGallery(item.id)
        .then((g) => {
          if (!alive) return;
          setGallery(g);
          applyWatchPart(g);
        })
        .catch(() => alive && setGallery([]));
      return () => {
        alive = false;
      };
    }
    setGallery(null);
  }, [item.id, item.kind, item.parts]);

  // Targeted pre-fetch for galleries: only load for current item and immediate neighbors (±1)
  // to avoid flooding the server and DB with dozens/hundreds of simultaneous server action requests.
  useEffect(() => {
    if (!navFiles || navFiles.length === 0) return;
    const curIdx = navFiles.findIndex((f) => f.id === item.id);
    if (curIdx < 0) return;

    const neighbors = navFiles
      .slice(Math.max(0, curIdx - 1), Math.min(navFiles.length, curIdx + 2))
      .filter((f) => f.kind === "media" && f.parts > 1);

    const seed: Record<number, GalleryPart[]> = {};
    for (const f of neighbors) {
      const c = getCachedGallery(f.id);
      if (c) seed[f.id] = c;
    }
    if (Object.keys(seed).length) setGalMap((m) => ({ ...m, ...seed }));

    let alive = true;
    for (const f of neighbors) {
      if (getCachedGallery(f.id)) continue;
      loadGallery(f.id)
        .then((g) => {
          if (alive) setGalMap((m) => ({ ...m, [f.id]: g }));
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [item.id, navFiles]);

  // Always ≥1 entry (the item itself when there's no multi-part gallery) so the bottom box's
  // filmstrip stays consistent — and present — even for single/thumbless media.
  const activeGallery = (gallery && gallery.length > 0 ? gallery : null) ?? galMap[item.id];
  const partsList = useMemo<GalleryPart[]>(
    () =>
      activeGallery && activeGallery.length > 0
        ? activeGallery
        : [{ partId: item.firstPartId ?? 0, fileName: item.fileName, thumb: item.thumb, size: item.size }],
    [activeGallery, item.firstPartId, item.fileName, item.thumb, item.size]
  );
  const activePart = partsList[Math.min(activeIdx, partsList.length - 1)] as GalleryPart | undefined;

  // Top-left title follows the file actually on stage. For a multi-part album each part
  // has its own file name (video1.mp4 … video100.mkv) while `item.name` is the album
  // title, so navigating parts via Shift+arrows/filmstrip left the old title stuck.
  const itemTitle = item.version ? item.family : item.name;
  const viewerTitle =
    partsList.length > 1 && activePart?.fileName?.trim()
      ? activePart.fileName
      : itemTitle;

  // Items without images (archives/etc.) still display full-screen with a large
  // icon + title + kebab; details appear when the kebab is pressed, same as for photos.
  const last = partsList.length - 1;
  // Navigation past a part boundary → jump to the neighbouring file in the list.
  const canPrev = activeIdx > 0 || hasPrevFile;
  const canNext = activeIdx < last || hasNextFile;
  // A still image on the stage gets rotate; images, videos and docs get a fullscreen control.
  const isVideoStage = isPartStreamableVideo(activePart, item.kind);
  // Inline document preview (PDF/text/Word/Excel) — takes priority over a static cover
  // thumbnail for non-media items so the interactive preview shows instead of a flat image.
  const docPartId = activePart?.partId ?? item.firstPartId ?? 0;
  const isDocStage =
    item.kind !== "media" &&
    docPartId > 0 &&
    (ft.preview === "pdf" || ft.preview === "text" || ft.preview === "word" || ft.preview === "sheet");
  const isPdfStage = isDocStage && ft.preview === "pdf";
  const isImageStage = !!activePart?.thumb && !isVideoStage && !isDocStage;

  // Background preloader for high-res stream so the image transitions smoothly from
  // the instant thumbnail without progressive top-to-bottom scanlines.
  useEffect(() => {
    if (detailsOnly || !activePart?.partId || !isImageStage) {
      setLoadedStreamSrc(null);
      return;
    }
    const cached = getCachedPreviewSrc(activePart.partId);
    if (cached) {
      setLoadedStreamSrc(cached);
      return;
    }
    let active = true;
    setLoadedStreamSrc(null);
    loadPreviewImage(activePart.partId)
      .then((src) => active && setLoadedStreamSrc(src))
      .catch(() => active && setLoadedStreamSrc(null));

    return () => {
      active = false;
    };
  }, [activePart?.partId, isImageStage, detailsOnly]);

  // The bottom filmstrip lists the OTHER media in this view (siblings from the parent's nav list).
  // The CURRENTLY-OPEN item expands into its individual parts so an album's photos each show as a
  // clickable thumb; every other item shows a single cover thumb. Clicking a part scrubs within the
  // album; clicking another item jumps to it. Falls back to just the current item with no nav list.
  // Hover tooltip for a strip thumb: the real file name (incl. extension) + its size.
  const tipFor = (name: string | null, fallback: string, bytes: number) => {
    const n = (name && name.trim()) || fallback;
    return bytes > 0 ? `${n} — ${fmtSize(bytes)}` : n;
  };
  const stripThumbs = useMemo(() => {
    const stripFiles: DriveFile[] = navFiles && navFiles.length > 0 ? navFiles : [item];
    return stripFiles.flatMap((f) => {
      // Prefer the freshly-loaded current gallery, else the pre-loaded map, to expand an album.
      const parts = f.id === item.id ? gallery ?? galMap[f.id] : galMap[f.id];
      if (f.parts > 1 && parts && parts.length > 1) {
        return parts.map((part, i) => ({
          key: `${f.id}:${i}`,
          thumb: part.thumb,
          title: tipFor(part.fileName, f.version ? f.family : f.name, part.size),
          active: f.id === item.id && i === activeIdx,
          icon: isPartStreamableVideo(part, f.kind) ? "video" : "image",
          isVideo: isPartStreamableVideo(part, f.kind),
          onClick:
            f.id === item.id
              ? () => setActiveIdx(i)
              : () => { pendingPartRef.current = { id: f.id, idx: i }; onJumpToFile?.(f); },
        }));
      }
      return [{
        key: `${f.id}`,
        thumb: f.thumb,
        title: tipFor(f.fileName, f.version ? f.family : f.name, f.size),
        active: f.id === item.id,
        icon: fileTypeFor(f).icon,
        isVideo: fileTypeFor(f).preview === "video",
        onClick: () => { if (f.id !== item.id) onJumpToFile?.(f); },
      }];
    });
  }, [navFiles, item, gallery, galMap, activeIdx, onJumpToFile]);
  const activeThumbIndex = Math.max(0, stripThumbs.findIndex((t) => t.active));
  const stripCount = stripThumbs.length;

  // Windowing for filmstrip: if there are many items (> 40), render a window of ±20 around
  // activeThumbIndex and preserve exact scroll dimension using padLeft & padRight spacers.
  const STRIP_WINDOW_RADIUS = 20;
  const isStripWindowed = stripCount > 40;
  const stripWindowStart = isStripWindowed ? Math.max(0, activeThumbIndex - STRIP_WINDOW_RADIUS) : 0;
  const stripWindowEnd = isStripWindowed ? Math.min(stripCount, activeThumbIndex + STRIP_WINDOW_RADIUS + 1) : stripCount;
  const visibleStripThumbs = isStripWindowed ? stripThumbs.slice(stripWindowStart, stripWindowEnd) : stripThumbs;
  const padLeft = stripWindowStart * 85;
  const padRight = (stripCount - stripWindowEnd) * 85;

  // The bottom bar and pill are absolutely positioned siblings, so CSS cannot derive one sibling's
  // rendered height from the other. Publish both live sizes as CSS variables; this follows scrollbar,
  // responsive thumbnail, and injected-control changes without duplicating breakpoint measurements.
  useLayoutEffect(() => {
    const viewer = viewerRef.current;
    const bottom = viewerBottomRef.current;
    const pill = floatPillRef.current;
    if (!viewer || !bottom || !pill) return;

    const measure = () => {
      viewer.style.setProperty("--viewer-bottom-height", `${bottom.getBoundingClientRect().height}px`);
      viewer.style.setProperty("--viewer-floatpill-height", `${pill.getBoundingClientRect().height}px`);
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(bottom);
    observer.observe(pill);
    return () => observer.disconnect();
  }, [stripCount, collapsed, isImageStage, isVideoStage]);

  // Show the left/right scroll buttons only when the filmstrip actually overflows. Re-measured
  // when the thumb count / collapse state changes and on window resize.
  useEffect(() => {
    if (collapsed) {
      setStripOverflow(false);
      return;
    }
    const measure = () => {
      const el = stripRef.current;
      setStripOverflow(!!el && el.scrollWidth > el.clientWidth + 1);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [stripCount, collapsed]);

  // Move to the next/previous part; if already at the edge, jump to the next file.
  const go = useCallback((delta: number) => {
    if (delta > 0) {
      if (activeIdx < last) setActiveIdx(activeIdx + 1);
      else if (hasNextFile) onNavigateFile?.(1);
    } else {
      if (activeIdx > 0) setActiveIdx(activeIdx - 1);
      else if (hasPrevFile) onNavigateFile?.(-1);
    }
  }, [activeIdx, last, hasNextFile, hasPrevFile, onNavigateFile]);

  const nextEpisodeTitle = useMemo(() => {
    if (activeIdx < last) {
      const nextPart = partsList[activeIdx + 1];
      return nextPart?.fileName?.trim() || `Part ${activeIdx + 2}`;
    }
    if (hasNextFile && navFiles && navFiles.length > 0) {
      const idx = navFiles.findIndex((f) => f.id === item.id);
      const nextFile = idx >= 0 ? navFiles[idx + 1] : null;
      if (nextFile) return nextFile.version ? nextFile.family : nextFile.name;
    }
    return null;
  }, [activeIdx, last, partsList, hasNextFile, navFiles, item.id]);

  // Keyboard. Esc closes (detail panel first if open). For videos, Plyr owns the
  // media shortcuts (←/→ seek 5s, f fullscreen, m mute, space play) — we only add
  // Shift+←/→ to jump between parts/files. For non-video items, ←/→ navigates.
  // Uses capture phase so Shift+arrows are intercepted before Plyr's global handler.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (subsOpen) return; // the subtitle dialog owns the keyboard (incl. its own Esc)
      if (e.key === "Escape") {
        if (document.fullscreenElement) return; // let Plyr exit fullscreen first
        // Consume the Esc here (capture phase) so it never reaches the grid's
        // selection-clear handler — closing the preview must not drop the selection.
        e.stopPropagation();
        if (detailsOnly) onClose();
        else if (showDetails && !editing) closeDetails();
        else onClose();
        return;
      }
      if (detailsOnly) return;
      if (editing || showDetails) return;

      // Ignore global shortcuts if the user is typing in any input/textarea/editable
      const activeEl = document.activeElement as HTMLElement | null;
      if (activeEl && (
        activeEl.tagName === "INPUT" ||
        activeEl.tagName === "TEXTAREA" ||
        activeEl.isContentEditable
      )) {
        return;
      }

      // "E" collapses/expands the bottom box (its filmstrip) — works for photos and videos.
      if (e.key === "e" || e.key === "E") {
        e.preventDefault();
        e.stopPropagation();
        setCollapsed((c) => !c);
        return;
      }

      // "F" fullscreens the whole viewer for images AND videos (we route video fullscreen through
      // the viewer too — Plyr's own fullscreen is disabled — so the strip/controls stay consistent).
      const onMedia = isPartStreamableVideo(activePart, item.kind) || !!activePart?.thumb || isDocStage;
      if ((e.key === "f" || e.key === "F") && onMedia) {
        e.preventDefault();
        e.stopPropagation();
        toggleFullscreen();
        return;
      }

      // "R" turns a still image a quarter turn — the shortcut the rotate button's tooltip promises.
      if ((e.key === "r" || e.key === "R") && isImageStage) {
        e.preventDefault();
        e.stopPropagation();
        rotate();
        return;
      }

      // "Shift+C" opens subtitle manager for streamable video.
      if (isVideoStage && e.shiftKey && (e.key === "c" || e.key === "C")) {
        e.preventDefault();
        e.stopPropagation();
        openPopup(() => setSubsOpen(true));
        return;
      }

      // "S" skips forward 83s (anime opening/intro skip) when a video is open.
      if (isVideoStage && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && (e.key === "s" || e.key === "S")) {
        e.preventDefault();
        e.stopPropagation();
        clickPlayerControl(".plyr__control.tcd-skip83");
        return;
      }

      // "P" toggles looping on the current video; "I" pops it out into picture-in-picture, matching
      // YouTube's miniplayer key.
      if (isPartStreamableVideo(activePart, item.kind) && e.key.length === 1 && "pPiI".includes(e.key)) {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "i" || e.key === "I") toggleVideoPip();
        else toggleVideoLoop();
        return;
      }

      if (isPartStreamableVideo(activePart, item.kind)) {
        // Shift+arrow → navigate parts/files; plain arrows fall through to Plyr.
        if (e.shiftKey && e.key === "ArrowLeft") {
          e.preventDefault();
          e.stopPropagation();
          go(-1);
        } else if (e.shiftKey && e.key === "ArrowRight") {
          e.preventDefault();
          e.stopPropagation();
          go(1);
        }
        return;
      }
      if (e.key === "ArrowLeft") go(-1);
      else if (e.key === "ArrowRight") go(1);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose, showDetails, editing, go, item.kind, activePart, detailsOnly, isDocStage, isImageStage, subsOpen]);

  // Swipe left/right gesture handlers for mobile preview — plus pinch/double-tap zoom on a still
  // image. While zoomed in, a one-finger drag pans instead of paging to the next photo, exactly as
  // a gallery app behaves; zooming back to 1× hands the swipe back to navigation.
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const pinchRef = useRef<{ dist: number; scale: number } | null>(null);
  const panRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const lastTapRef = useRef(0);
  const touchDist = (t: React.TouchList) =>
    Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  // Panning is capped at the media's own overflow, so a zoomed photo can never be flung off-stage.
  const clampPan = (z: { s: number; x: number; y: number }) => {
    const box = viewerRef.current?.querySelector(".viewer-stage")?.getBoundingClientRect();
    if (!box) return z;
    const maxX = (box.width * (z.s - 1)) / 2;
    const maxY = (box.height * (z.s - 1)) / 2;
    return { s: z.s, x: Math.max(-maxX, Math.min(maxX, z.x)), y: Math.max(-maxY, Math.min(maxY, z.y)) };
  };
  const handleTouchStart = (e: React.TouchEvent) => {
    if (isImageStage && e.touches.length === 2) {
      pinchRef.current = { dist: touchDist(e.touches), scale: zoom.s };
      panRef.current = null;
      touchStartRef.current = null;
      setSmooth(false);
      return;
    }
    if (e.touches.length === 1) {
      touchStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      if (isImageStage && zoom.s > 1) {
        panRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, ox: zoom.x, oy: zoom.y };
        setSmooth(false);
      }
    }
  };
  const handleTouchMove = (e: React.TouchEvent) => {
    if (pinchRef.current && e.touches.length === 2) {
      const s = Math.max(1, Math.min(5, (pinchRef.current.scale * touchDist(e.touches)) / pinchRef.current.dist));
      setZoom((z) => clampPan(s === 1 ? { s: 1, x: 0, y: 0 } : { ...z, s }));
      return;
    }
    const pan = panRef.current;
    if (pan && e.touches.length === 1) {
      setZoom((z) =>
        clampPan({ s: z.s, x: pan.ox + (e.touches[0].clientX - pan.x), y: pan.oy + (e.touches[0].clientY - pan.y) })
      );
    }
  };
  const handleTouchEnd = (e: React.TouchEvent) => {
    if (pinchRef.current) {
      if (e.touches.length === 0) pinchRef.current = null;
      setSmooth(true);
      return;
    }
    if (panRef.current) {
      panRef.current = null;
      setSmooth(true);
      return;
    }
    if (!touchStartRef.current || e.changedTouches.length === 0) return;
    const dx = e.changedTouches[0].clientX - touchStartRef.current.x;
    const dy = e.changedTouches[0].clientY - touchStartRef.current.y;
    touchStartRef.current = null;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      if (dx < 0) go(1);
      else go(-1);
      return;
    }
    if (Math.abs(dx) >= 10 || Math.abs(dy) >= 10) return;
    if (isVideoStage) return;
    // Double-tap on a photo toggles 1× ↔ 2.5×, the gesture every gallery app answers to. The
    // single-tap action therefore waits out the double-tap window instead of firing first and
    // flashing the chrome on every zoom.
    const now = Date.now();
    if (isImageStage && now - lastTapRef.current < 300) {
      lastTapRef.current = 0;
      if (tapTimer.current) clearTimeout(tapTimer.current);
      setSmooth(true);
      setZoom((z) => (z.s > 1 ? { s: 1, x: 0, y: 0 } : { s: 2.5, x: 0, y: 0 }));
      return;
    }
    lastTapRef.current = now;
    // A tap that went nowhere = the gallery gesture: clear the chrome off the media, tap to bring
    // it back. Video is left out on purpose — Plyr already does exactly this with its own controls
    // on touch (tap shows, 3s of stillness hides), and the CSS mirrors our chrome onto that signal.
    if (!isImageStage) { setChromeHidden((c) => !c); return; }
    if (tapTimer.current) clearTimeout(tapTimer.current);
    tapTimer.current = setTimeout(() => setChromeHidden((c) => !c), 300);
  };

  const save = () => {
    if (!title.trim()) return;
    onSave(item, {
      title,
      kind,
      tags: tagsText,
      applyToAllVariants: hasVariants && applyToAllVariants,
    });
  };

  return (
    <>
      {/* ---- Full-screen photo layer ---- */}
      {!detailsOnly && (
        <>
          {/* Backdrop is purely visual now — clicking it must NOT close the viewer. */}
          <div className="viewer-scrim"></div>
          <div ref={viewerRef} className={"viewer" + (!collapsed ? " has-bottom" : "") + (canPrev || canNext ? " has-nav" : "") + (chromeHidden ? " chrome-hidden" : "") + (isVideoStage ? " has-video-stage" : "") + (isPdfStage ? " has-pdf-stage" : "")}>
            <div className="viewer-stage" onTouchStart={handleTouchStart} onTouchMove={handleTouchMove} onTouchEnd={handleTouchEnd}>
              {isVideoStage ? (
                <VideoPlayer
                  key={`${activePart!.partId}:${subsBump}`}
                  src={`/api/stream/${activePart!.partId}`}
                  poster={activePart!.thumb || undefined}
                  partId={activePart!.partId}
                  itemId={item.id}
                  initialWatch={item.watch}
                  onWatchProgress={onWatchProgress}
                  nextEpisodeTitle={nextEpisodeTitle}
                  onPlayNextEpisode={canNext ? () => go(1) : undefined}
                  qualities={qualityOptions}
                  subVersion={subsBump}
                  onToggleFullscreen={toggleFullscreen}
                />
              ) : isDocStage ? (
                <DocPreview
                  key={docPartId}
                  partId={docPartId}
                  ft={ft}
                  size={item.size}
                  onDownload={onDownload}
                />
              ) : isImageStage ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={loadedStreamSrc || activePart?.thumb || (activePart?.partId ? `/api/stream/${activePart.partId}` : "")}
                  alt={viewerTitle}
                  onError={(e) => {
                    // Fallback to thumbnail if stream fails
                    const target = e.currentTarget as HTMLImageElement;
                    if (activePart?.thumb && target.src !== activePart.thumb) {
                      target.src = activePart.thumb;
                    }
                  }}
                  // A quarter turn swaps the fit axis (see .is-quarter-turn) so the rotated photo
                  // refills the stage instead of keeping its portrait footprint and overflowing.
                  className={rotation % 180 ? "is-quarter-turn" : undefined}
                  style={{
                    transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s}) rotate(${rotation}deg)`,
                    transition: smooth ? "transform .2s ease" : "none",
                  }}
                />
              ) : (
                <Icon name={ft.icon} size={120} stroke={1.2} style={{ color: ft.tint }} />
              )}
            </div>

            {/* Floating top bar (PikPak-style): filename on the left; download, favorite,
                details (kebab), a divider, then the ✕ close on the right. The ONLY ways to
                leave the viewer are this ✕ button or the Esc key. */}
            <div className="viewer-top">
              <span className="viewer-name" title={viewerTitle} translate="no">{viewerTitle}</span>
              <div className="viewer-tools">
                {onDownload && (
                  <button className="viewer-iconbtn" onClick={onDownload} title="Download">
                    <Icon name="download" size={17} />
                  </button>
                )}
                {onToggleStar && (
                  <button
                    className={"viewer-iconbtn" + (item.starred ? " on" : "")}
                    onClick={onToggleStar}
                    title={item.starred ? "Remove from favorites" : "Add to favorites"}
                  >
                    <Icon name="star" size={17} fill={item.starred} />
                  </button>
                )}
                {isVideoStage && (
                  <button
                    className="viewer-iconbtn"
                    onClick={() => openPopup(() => setSubsOpen(true))}
                    title={withShortcut("Subtitles", SHORTCUTS.viewerSubtitles)}
                  >
                    <Icon name="subtitles" size={17} />
                  </button>
                )}
                <button
                  className="viewer-iconbtn"
                  onClick={() => openPopup(() => setShowDetails(true))}
                  title="Details"
                >
                  <Icon name="kebab" size={17} />
                </button>
                {(isImageStage || isDocStage) && (
                  <button
                    className="viewer-iconbtn"
                    onClick={toggleFullscreen}
                    title="Fullscreen (F)"
                  >
                    <Icon name="expand" size={17} />
                  </button>
                )}
                <span className="viewer-sep" />
                <button className="viewer-iconbtn" onClick={onClose} title="Close (Esc)">
                  <Icon name="close" size={17} />
                </button>
              </div>
            </div>

            {(canPrev || canNext) && (
              <>
                <button
                  className="viewer-nav prev"
                  onClick={() => go(-1)}
                  disabled={!canPrev}
                  title="Previous (←)"
                >
                  <Icon name="back" size={22} />
                </button>
                <button
                  className="viewer-nav next"
                  onClick={() => go(1)}
                  disabled={!canNext}
                  title="Next (→)"
                >
                  <Icon name="chevright" size={22} />
                </button>
              </>
            )}

            {/* Floating controls over the media (PikPak-style unified pill): part counter + rotate + collapse chevron */}
            <div className="viewer-floatbar">
              <div ref={floatPillRef} className="viewer-floatpill">
                {stripThumbs.length > 1 && (
                  <>
                    <span className="viewer-count">{activeThumbIndex + 1} / {stripThumbs.length}</span>
                    <span className="viewer-pill-sep" />
                  </>
                )}
                {isImageStage && (
                  <>
                    <button
                      className="viewer-iconbtn"
                      onClick={rotate}
                      title="Rotate (R)"
                    >
                      <Icon name="rotate" size={16} />
                    </button>
                    <span className="viewer-pill-sep" />
                  </>
                )}
                <button
                  className="viewer-iconbtn"
                  onClick={() => setCollapsed((c) => !c)}
                  title={collapsed ? "Expand filmstrip (E)" : "Collapse filmstrip (E)"}
                >
                  <Icon name={collapsed ? "chevup" : "chevdown"} size={16} />
                </button>
              </div>
            </div>

            {/* Bottom box = a solid, full-bleed, thin filmstrip flush to the media. Always present
                (even single media) unless collapsed, where it's removed so the media fills fully. */}
            <div ref={viewerBottomRef} className={"viewer-bottom" + (collapsed ? " is-collapsed" : "")}>
                {stripOverflow && (
                  <button
                    className="viewer-strip-scroll left"
                    onClick={() => scrollStrip(-1)}
                    title="Scroll left"
                    aria-label="Scroll filmstrip left"
                  >
                    <Icon name="back" size={16} />
                  </button>
                )}
                <div className="viewer-strip" ref={stripRef}>
                  {padLeft > 0 && <div style={{ width: padLeft, flex: "none", pointerEvents: "none" }} aria-hidden />}
                  {visibleStripThumbs.map((t) => (
                    <button
                      key={t.key}
                      ref={t.active ? activeThumbRef : undefined}
                      className={"viewer-thumb" + (t.active ? " on" : "")}
                      onClick={t.onClick}
                      title={t.title}
                      translate="no"
                    >
                      {t.thumb ? (
                        <Image src={t.thumb} alt="" fill unoptimized loading="lazy" style={{ objectFit: "cover" }} />
                      ) : (
                        <div className="viewer-thumb-placeholder" style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(255,255,255,0.05)", color: "var(--fg-muted)" }}>
                          <Icon name={t.icon} size={18} />
                        </div>
                      )}
                      {t.isVideo && (
                        <span className="viewer-thumb-play" aria-hidden>
                          <Icon name="play" size={22} />
                        </span>
                      )}
                    </button>
                  ))}
                  {padRight > 0 && <div style={{ width: padRight, flex: "none", pointerEvents: "none" }} aria-hidden />}
                </div>
                {stripOverflow && (
                  <button
                    className="viewer-strip-scroll right"
                    onClick={() => scrollStrip(1)}
                    title="Scroll right"
                    aria-label="Scroll filmstrip right"
                  >
                    <Icon name="chevright" size={16} />
                  </button>
                )}
            </div>
          </div>

          {/* "Add subtitle" dialog — local upload / from Telegram storage / softsub extract. */}
          {subsOpen && activePart?.partId ? (
            <SubtitleDialog
              partId={activePart.partId}
              onClose={() => setSubsOpen(false)}
              onAdded={() => setSubsBump((b) => b + 1)}
            />
          ) : null}
        </>
      )}

      {/* ---- Detail panel (appears when the kebab button is pressed) ---- */}
      {showDetails && (
        <>
          <div
            className="drawer-scrim"
            onClick={detailsOnly ? onClose : closeDetails}
          ></div>
          <div className="drawer">
            <div className="dv-head">
              <strong>{editing ? "Edit metadata" : "Details"}</strong>
              <button
                className="iconbtn ghost"
                onClick={detailsOnly ? onClose : closeDetails}
                title="Close"
              >
                <Icon name="close" size={18} />
              </button>
            </div>

            <div className="dv-body">
              {editing ? (
                <div className="dv-edit">
                  <label className="dv-field">
                    <span>Title</span>
                    <input
                      autoFocus
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      placeholder="Item title"
                      onKeyDown={(e) => {
                        if (e.key === "Enter") save();
                      }}
                    />
                  </label>
                  {hasVariants && (
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        marginTop: -2,
                        marginBottom: 6,
                        fontSize: 12.5,
                        cursor: "pointer",
                        color: "var(--muted)",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={applyToAllVariants}
                        onChange={(e) => setApplyToAllVariants(e.target.checked)}
                      />
                      <span>Apply to all resolutions ({item.variants!.length} videos)</span>
                    </label>
                  )}
                  <label className="dv-field">
                    <span>Type</span>
                    <select value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
                      {(Object.keys(KINDS) as Kind[]).map((k) => (
                        <option key={k} value={k}>
                          {KINDS[k].label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="dv-field">
                    <span>Categories</span>
                    <TagPicker
                      value={tagsText}
                      onChange={setTagsText}
                      suggestions={tags}
                      placeholder="e.g. rpg, fantasy"
                    />
                  </div>
                  {kind === "archive" && (
                    <p className="dv-hint">
                      For archives, the title also groups versions (e.g. &quot;Archive 1.0.0&quot; →
                      family &quot;Archive&quot;). Download links remain unchanged.
                    </p>
                  )}
                </div>
              ) : (
                <>
                  <div className="dv-title">
                    {item.version ? item.family : item.name}
                    {item.version && <span className="ver">{item.version}</span>}
                  </div>

                  <div className="dv-section">
                    <h4>Details</h4>
                    <dl className="dv-meta">
                      <dt>Type</dt>
                      <dd>{ft.label}</dd>
                      <dt>Location</dt>
                      <dd>
                        {onJumpToFolder ? (
                          <button
                            type="button"
                            className="btn ghost sm"
                            style={{
                              padding: "1px 6px",
                              fontSize: 12,
                              height: "auto",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 4,
                              color: "var(--accent)",
                            }}
                            onClick={() => {
                              onJumpToFolder(item.folderId);
                              onClose();
                            }}
                            title="Jump to folder location"
                          >
                            <Icon name="folder" size={13} />
                            <span>{item.folderId != null ? (folders.find((f) => f.id === item.folderId)?.name || "Root") : "Root"}</span>
                            <Icon name="chevright" size={12} />
                          </button>
                        ) : (
                          <span>{item.folderId != null ? (folders.find((f) => f.id === item.folderId)?.name || "Root") : "Root"}</span>
                        )}
                      </dd>
                      <dt>Size</dt>
                      <dd>{fmtSize(item.size)}</dd>
                      {hasVariants ? (
                        <>
                          <dt>Qualities</dt>
                          <dd>
                            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 2 }}>
                              {item.variants!.map((v) => (
                                <div
                                  key={v.id}
                                  style={{
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: 8,
                                    fontSize: 12,
                                  }}
                                >
                                  <span>
                                    <strong>{v.qualityLabel || `${v.quality}p`}</strong> &bull; {fmtSize(v.size)}
                                    {v.id === item.id && <span style={{ opacity: 0.6, marginLeft: 4 }}>(active)</span>}
                                  </span>
                                  {onUngroupVariant && (
                                    <button
                                      type="button"
                                      className="btn subtle xs"
                                      style={{ padding: "1px 6px", fontSize: 11, height: "auto" }}
                                      title="Pisahkan resolusi ini dari grup menjadi kartu sendiri"
                                      onClick={() => {
                                        const promptTitle = window.prompt(
                                          "Pisahkan dari grup (masukkan judul baru):",
                                          `${v.family} (${v.qualityLabel || `${v.quality}p`})`
                                        );
                                        if (promptTitle && promptTitle.trim()) {
                                          onUngroupVariant(v, promptTitle.trim());
                                        }
                                      }}
                                    >
                                      Ungroup
                                    </button>
                                  )}
                                </div>
                              ))}
                            </div>
                          </dd>
                        </>
                      ) : qualityOptions.length > 1 ? (
                        <>
                          <dt>Qualities</dt>
                          <dd>
                            {qualityOptions.map((q) => q.label).join(", ")}
                          </dd>
                        </>
                      ) : null}
                      {item.parts > 1 && (
                        <>
                          <dt>{item.kind === "media" ? "Contents" : "Parts"}</dt>
                          <dd>
                            {item.parts} {item.kind === "media" ? "files" : "parts"}
                          </dd>
                        </>
                      )}
                      <dt>Added</dt>
                      <dd>{fmtDate(item.added)}</dd>
                      {item.watch && (
                        <>
                          <dt>Watch progress</dt>
                          <dd>
                            {item.watch.completed
                              ? item.watch.durationSec > 0
                                ? `Watched · ${fmtDuration(item.watch.durationSec)}`
                                : "Watched"
                              : item.watch.durationSec > 0
                                ? `${fmtDuration(item.watch.positionSec)} / ${fmtDuration(item.watch.durationSec)}`
                                : fmtDuration(item.watch.positionSec)}
                          </dd>
                        </>
                      )}
                      {item.trashed && item.deletedAt != null && (
                        <>
                          <dt>Trash</dt>
                          <dd>permanently deleted in {trashDaysLeft(item.deletedAt)} days</dd>
                        </>
                      )}
                    </dl>
                  </div>

                  {itemTags.length > 0 && (
                    <div className="dv-section">
                      <h4>Tags</h4>
                      <div className="dv-tags">
                        {itemTags.map((t) => (
                          <span key={t.id} className="chip" style={{ ["--c" as string]: TAG_COLORS[t.color] }}>
                            <i></i>
                            {t.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {item.kind === "media" && !item.trashed && (
                    <div className="dv-section">
                      <h4>Thumbnail</h4>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                        <button className="btn sm" onClick={onRefreshThumb} disabled={thumbBusy}>
                          {thumbBusy ? (
                            <span className="spinner sm" />
                          ) : (
                            <Icon name="refresh" size={14} />
                          )}
                          {item.thumb ? "Re-fetch" : "Fetch from Telegram"}
                        </button>
                        <button
                          className="btn sm"
                          onClick={() => fileInputRef.current?.click()}
                          disabled={thumbBusy}
                        >
                          <Icon name="upload" size={14} />
                          Set thumbnail…
                        </button>
                      </div>
                      <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*,video/*"
                        style={{ display: "none" }}
                        onChange={onUploadThumb}
                      />
                      {thumbMsg && (
                        <p className="dv-hint" style={{ marginTop: 6 }}>
                          {thumbMsg}
                        </p>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Footer only shown in edit mode; other actions are in the top bar. */}
            {editing && (
              <div className="dv-actions">
                <button className="btn primary" onClick={save} disabled={!title.trim()}>
                  <Icon name="check" size={16} />
                  Save
                </button>
                <button className="btn" onClick={() => setEditing(false)}>
                  <Icon name="close" size={16} />
                  Cancel
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}
