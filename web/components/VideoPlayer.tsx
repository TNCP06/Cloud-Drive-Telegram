"use client";

import { useEffect, useRef, useState } from "react";
import type { WatchProgress } from "@/lib/types";
// plyr 3.8.4 resolves to its untyped source here, and `tsc` and `next build` disagree over whether
// that is an error — so suppress with `@ts-ignore` (never "unused") rather than `@ts-expect-error`.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import type Plyr from "plyr";
import "plyr/dist/plyr.css";

// Volume/mute is remembered across video switches AND browser sessions so moving
// between parts/files never resets it. (Plyr's own storage is disabled; we own it.)
const VOL_KEY = "video-volume";
const MUTE_KEY = "video-muted";
function readSavedVolume(): { volume: number | null; muted: boolean | null } {
  try {
    const v = localStorage.getItem(VOL_KEY);
    const m = localStorage.getItem(MUTE_KEY);
    return {
      volume: v !== null ? Number(v) : null,
      muted: m !== null ? m === "true" : null,
    };
  } catch {
    return { volume: null, muted: null };
  }
}

// Looping is remembered globally (toggled by the loop button in the control bar, or the viewer's
// "P" shortcut) so the next video keeps the same loop setting.
function readLoopPref(): boolean {
  try {
    return localStorage.getItem("video-loop") === "true";
  } catch {
    return false;
  }
}

// Resume playback where the user left off: the last position is remembered PER PART (across
// reopens and browser sessions), so closing a video and opening it again continues from there.
// We ignore the first few seconds (nothing to resume) and the tail (a video watched to the end
// should restart, not jump to the credits).
const PROGRESS_KEY = (id: number) => `video-progress:${id}`;
const RESUME_MIN_S = 5;
const RESUME_TAIL_S = 15;
const SKIP_INTRO_SEC = 83;
const SERVER_SYNC_INTERVAL_MS = 10_000;

function tailThreshold(duration: number): number {
  return duration > 0 ? Math.min(RESUME_TAIL_S, duration * 0.08) : 0;
}

function readProgress(id?: number): { t: number; ts: number } | null {
  if (id == null) return null;
  try {
    const raw = localStorage.getItem(PROGRESS_KEY(id));
    if (raw == null) return null;
    if (raw.startsWith("{")) {
      const parsed = JSON.parse(raw) as { t?: unknown; ts?: unknown };
      const t = Number(parsed.t);
      if (!Number.isFinite(t)) return null;
      return { t, ts: Number(parsed.ts ?? 0) || 0 };
    }
    const t = Number(raw);
    return Number.isFinite(t) ? { t, ts: 0 } : null;
  } catch {
    return null;
  }
}
function writeProgress(id: number, t: number, duration: number) {
  const tail = tailThreshold(duration);
  // Don't persist trivially-early or basically-finished positions.
  if (!(t > RESUME_MIN_S) || (duration > 0 && t >= duration - tail)) return;
  try {
    localStorage.setItem(PROGRESS_KEY(id), JSON.stringify({ t: Math.floor(t), ts: Date.now() }));
  } catch {}
}
function clearProgress(id: number) {
  try {
    localStorage.removeItem(PROGRESS_KEY(id));
  } catch {}
}

// Subtitle language is remembered globally (like volume) so the next video auto-enables the
// same language. Stored value is a lang code, or "off" if the user turned captions off.
const SUB_LANG_KEY = "subtitle-lang";
function readSubPref(): string | null {
  try {
    return localStorage.getItem(SUB_LANG_KEY);
  } catch {
    return null;
  }
}
function writeSubPref(v: string) {
  try {
    localStorage.setItem(SUB_LANG_KEY, v);
  } catch {}
}
// Pick which caption language to activate for a video, given the user's saved preference and the
// languages this video actually has: preferred → Indonesian → original (a non en/id track) → first.
function pickCaptionLang(langs: string[], pref: string | null): string | null {
  if (!langs.length || pref === "off") return null;
  if (pref && langs.includes(pref)) return pref;
  if (langs.includes("id")) return "id";
  return langs.find((l) => l !== "en" && l !== "id") ?? langs[0];
}

// Human-readable labels for the captions menu. Falls back to the upper-cased code.
const LANG_NAMES: Record<string, string> = {
  en: "English", id: "Indonesian", orig: "Original", ms: "Malay", ja: "Japanese",
  ko: "Korean", zh: "Chinese", es: "Spanish", fr: "French", de: "German",
  pt: "Portuguese", ru: "Russian", ar: "Arabic", hi: "Hindi", th: "Thai",
  vi: "Vietnamese", it: "Italian", nl: "Dutch", tr: "Turkish", tl: "Tagalog",
};
function langLabel(code: string): string {
  return LANG_NAMES[code] || code.toUpperCase();
}

/**
 * Plyr-based video player for the lightbox stage.
 *
 * The player fills the whole stage from the very first frame — even while the
 * stream is still loading — instead of collapsing to the tiny intrinsic `<video>`
 * size: Plyr's wrapper/video are 100%×100% and we letterbox the frame with
 * `object-fit: contain` (see globals.css `.viewer-video`).
 *
 * Click behaviour (Plyr's own click-to-play is disabled so we can split it):
 *   • on the video frame  → play / pause
 *   • on the letterbox    → nothing (the viewer only closes via the ✕ button or Esc)
 *   • on the controls      → handled by Plyr
 * The frame vs letterbox split is computed from the displayed `object-fit:
 * contain` rectangle, falling back to the poster's aspect ratio before the
 * video's own dimensions are known (i.e. while still loading).
 */
export interface VideoQualityOption {
  quality: number; // e.g. 1080, 720, 480
  label: string;   // e.g. "1080p", "720p", "480p"
  partId: number;  // parts.id for /api/stream/:partId
  src: string;     // "/api/stream/:partId"
  size?: number;   // file size in bytes
}

function formatSeekTime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

/**
 * Targeted seek-preview optimization for Plyr:
 * 1. Hardware-accelerated GPU translation (`transform: translate3d`) for sprite frames instead of layout-thrashing style.left/top.
 * 2. Strict zero-reflow geometry caching on progress bar hover to eliminate forced synchronous layouts.
 * 3. Fast O(1)/O(log N) binary search for sprite cues, bypassing O(N) linear array scanning.
 * 4. Delta-checked style mutations on position, arrow offset, and text content to prevent redundant DOM updates.
 * 5. Disables redundant multi-image sprite preloading (preloadNearby, getHigherQuality) for sprite sheets.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function setupOptimizedPreviewThumbnails(player: any): () => void {
  const pt = player?.previewThumbnails;
  if (!pt) return () => {};

  // Single sprite-sheet: disable redundant preload loops
  pt.preloadNearby = () => Promise.resolve();
  pt.getHigherQuality = () => {};

  // Disable Plyr's default text seek tooltip when thumbnail preview is loaded
  if (player.config?.tooltips) {
    player.config.tooltips.seek = false;
  }
  if (player.elements?.display?.seekTooltip) {
    player.elements.display.seekTooltip.style.display = "none";
  }

  let cachedProgressRect: DOMRect | null = null;
  let cachedContainerRect: DOMRect | null = null;
  let cachedContainerWidth = 0;
  let cachedThumbHeight = 0;
  let lastClampedPos = -9999;
  let lastArrowOffset = -9999;
  let lastFormattedSecs = -1;

  const updateRects = () => {
    if (player.elements?.progress) {
      cachedProgressRect = player.elements.progress.getBoundingClientRect();
    }
    if (player.elements?.container) {
      cachedContainerRect = player.elements.container.getBoundingClientRect();
    }
    const mediaWidth = player.media?.clientWidth || cachedContainerRect?.width || 0;
    const frame0 = pt.thumbnails?.[0]?.frames?.[0];
    const aspect =
      frame0?.w && frame0?.h
        ? Number(frame0.w) / Number(frame0.h)
        : pt.thumbnails?.[0]?.width && pt.thumbnails?.[0]?.height
        ? Number(pt.thumbnails[0].width) / Number(pt.thumbnails[0].height)
        : 16 / 9;
    const height = Math.max(60, Math.min(180, Math.floor(mediaWidth / aspect / 4)));
    const width = Math.floor(height * aspect);
    cachedThumbHeight = height;
    cachedContainerWidth = width;

    // Set container sizing once during layout update, preventing repetitive DOM writes during mousemove
    const imageContainer = pt.elements?.thumb?.imageContainer;
    if (imageContainer) {
      imageContainer.style.height = `${height}px`;
      imageContainer.style.width = `${width}px`;
    }
    const container = pt.elements?.thumb?.container;
    if (container && container.clientWidth) {
      cachedContainerWidth = container.clientWidth;
    }
  };

  const clearRects = () => {
    cachedProgressRect = null;
    cachedContainerRect = null;
    cachedContainerWidth = 0;
    cachedThumbHeight = 0;
    lastClampedPos = -9999;
    lastArrowOffset = -9999;
    lastFormattedSecs = -1;
  };

  const progressEl = player.elements?.progress;
  if (progressEl) {
    progressEl.addEventListener("mouseenter", updateRects, { passive: true });
    progressEl.addEventListener("mouseleave", clearRects, { passive: true });
  }
  window.addEventListener("resize", clearRects, { passive: true });
  player.on?.("enterfullscreen", clearRects);
  player.on?.("exitfullscreen", clearRects);

  // Guard against Plyr crashes when hovering before VTT cues finish parsing
  Object.defineProperty(pt, "thumbAspectRatio", {
    get() {
      const f = this.thumbnails?.[0]?.frames?.[0];
      if (f?.w && f?.h) return Number(f.w) / Number(f.h);
      const t = this.thumbnails?.[0];
      if (t?.width && t?.height) return Number(t.width) / Number(t.height);
      return 16 / 9;
    },
    configurable: true,
  });

  Object.defineProperty(pt, "usingSprites", {
    get() {
      const f = this.thumbnails?.[0]?.frames?.[0];
      return f ? Object.keys(f).includes("w") : false;
    },
    configurable: true,
  });

  // Prevent Plyr from reading player.media.clientWidth repeatedly on mousemove
  Object.defineProperty(pt, "thumbContainerHeight", {
    get() {
      return cachedThumbHeight || 72;
    },
    configurable: true,
  });

  // Use GPU translation for sprite frames instead of layout-thrashing left/top on the full sprite image
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pt.setImageSizeAndOffset = function (previewImage: HTMLImageElement, frame: any) {
    if (!this.usingSprites || !frame) return;
    const mult = (cachedThumbHeight || 72) / (frame.h || 72);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((previewImage as any)._lastMult !== mult && previewImage.naturalHeight) {
      previewImage.style.height = `${previewImage.naturalHeight * mult}px`;
      previewImage.style.width = `${previewImage.naturalWidth * mult}px`;
      previewImage.style.left = "0px";
      previewImage.style.top = "0px";
      previewImage.style.transformOrigin = "0 0";
      previewImage.style.willChange = "transform";
      previewImage.style.backfaceVisibility = "hidden";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (previewImage as any)._lastMult = mult;
    }
    previewImage.style.transform = `translate3d(-${Math.round(frame.x * mult)}px, -${Math.round(frame.y * mult)}px, 0)`;
  };

  // Prevent Plyr from dirtying imageContainer style.width/height on every mousemove
  pt.setThumbContainerSizeAndPos = function () {
    this.setThumbContainerPos();
  };

  // Zero-reflow position update using cached geometry and delta checks
  const origSetThumbContainerPos = pt.setThumbContainerPos;
  pt.setThumbContainerPos = function () {
    if (!cachedProgressRect || !cachedContainerRect) {
      updateRects();
    }
    const scrubberRect = cachedProgressRect || this.player.elements?.progress?.getBoundingClientRect();
    const containerRect = cachedContainerRect || this.player.elements?.container?.getBoundingClientRect();
    const container = this.elements?.thumb?.container;
    if (!scrubberRect || !containerRect || !container) {
      origSetThumbContainerPos?.call(this);
      return;
    }

    const containerWidth = cachedContainerWidth || container.clientWidth || 256;
    const min = containerRect.left - scrubberRect.left + 10;
    const max = containerRect.right - scrubberRect.left - containerWidth - 10;
    const position = this.mousePosX - scrubberRect.left - containerWidth / 2;
    const clamped = Math.round(Math.max(min, Math.min(max, position)));

    if (lastClampedPos !== clamped) {
      container.style.left = `${clamped}px`;
      lastClampedPos = clamped;
    }
    const arrowOffset = Math.round(position - clamped);
    if (lastArrowOffset !== arrowOffset) {
      container.style.setProperty("--preview-arrow-offset", `${arrowOffset}px`);
      lastArrowOffset = arrowOffset;
    }
  };

  let pendingEvent: MouseEvent | TouchEvent | null = null;
  let rafId: number | null = null;

  const processMove = (event: MouseEvent | TouchEvent) => {
    const duration = pt.player?.media?.duration;
    if (!duration) return;

    if (!cachedProgressRect || !cachedContainerRect) {
      updateRects();
    }
    const scrubberRect = cachedProgressRect;
    if (!scrubberRect || scrubberRect.width <= 0) return;

    const pageX = "pageX" in event ? event.pageX : (event.touches?.[0]?.pageX ?? 0);
    const percentage = Math.max(0, Math.min(100, (100 / scrubberRect.width) * (pageX - scrubberRect.left)));
    const seekTime = Math.max(0, Math.min(duration - 1, duration * (percentage / 100)));

    pt.seekTime = seekTime;
    pt.mousePosX = pageX;

    const intSec = Math.floor(seekTime);
    if (intSec !== lastFormattedSecs) {
      lastFormattedSecs = intSec;
      if (pt.elements?.thumb?.time) {
        pt.elements.thumb.time.textContent = formatSeekTime(seekTime);
      }
    }

    pt.showImageAtCurrentTime();
  };

  // Coalesce high-frequency mousemove events (125-1000Hz) to display vsync (60/120Hz)
  pt.startMove = function (event: MouseEvent | TouchEvent) {
    if (!this.loaded) return;
    if (!event || !["touchmove", "mousemove"].includes(event.type)) return;

    pendingEvent = event;
    if (rafId === null) {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (pendingEvent) {
          processMove(pendingEvent);
          pendingEvent = null;
        }
      });
    }
  };

  const origEndMove = pt.endMove;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pt.endMove = function (...args: any[]) {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    pendingEvent = null;
    origEndMove?.apply(this, args);
  };

  // Fast-path O(1)/O(log N) showImageAtCurrentTime to eliminate linear frame scanning
  pt.showImageAtCurrentTime = function () {
    if (this.mouseDown) {
      this.setScrubbingContainerSize?.();
      return;
    }

    this.setThumbContainerPos();

    const frames = this.thumbnails?.[0]?.frames;
    if (!frames || frames.length === 0) {
      this.toggleThumbContainer(false);
      return;
    }

    // Fast-path check: is seekTime still in the last active frame?
    let thumbNum = this.showingThumb;
    if (
      thumbNum == null ||
      thumbNum < 0 ||
      thumbNum >= frames.length ||
      this.seekTime < frames[thumbNum].startTime ||
      this.seekTime > frames[thumbNum].endTime
    ) {
      // Binary search
      let low = 0;
      let high = frames.length - 1;
      thumbNum = -1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        const f = frames[mid];
        if (this.seekTime < f.startTime) {
          high = mid - 1;
        } else if (this.seekTime > f.endTime) {
          low = mid + 1;
        } else {
          thumbNum = mid;
          break;
        }
      }
    }

    const hasThumb = thumbNum >= 0;
    this.toggleThumbContainer(hasThumb);
    if (!hasThumb) return;

    if (this.showingThumb !== thumbNum || !this.currentImageElement) {
      this.showingThumb = thumbNum;
      this.loadImage(0);
    }
  };

  return () => {
    if (progressEl) {
      progressEl.removeEventListener("mouseenter", updateRects);
      progressEl.removeEventListener("mouseleave", clearRects);
    }
    window.removeEventListener("resize", clearRects);
    player.off?.("enterfullscreen", clearRects);
    player.off?.("exitfullscreen", clearRects);
  };
}

export function VideoPlayer({
  src,
  poster,
  partId,
  itemId,
  initialWatch,
  onWatchProgress,
  nextEpisodeTitle,
  onPlayNextEpisode,
  qualities,
  subVersion = 0,
  onToggleFullscreen,
}: {
  src: string;
  poster?: string;
  partId?: number;
  itemId?: number;
  initialWatch?: WatchProgress | null;
  onWatchProgress?: (itemId: number, watch: WatchProgress) => void;
  nextEpisodeTitle?: string | null;
  onPlayNextEpisode?: () => void;
  qualities?: VideoQualityOption[];
  subVersion?: number;
  onToggleFullscreen?: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const posterDims = useRef<{ w: number; h: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [skipHud, setSkipHud] = useState<string | null>(null);
  const [upNextVisible, setUpNextVisible] = useState(false);
  const skipHudTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Stable refs for callbacks/initial metadata so the main Plyr effect only re-runs
  // when `src`, `partId`, or `subVersion` changes (never destroying the player mid-playback).
  const onToggleFsRef = useRef(onToggleFullscreen);
  onToggleFsRef.current = onToggleFullscreen;
  const qualitiesRef = useRef(qualities);
  qualitiesRef.current = qualities;
  const itemIdRef = useRef(itemId);
  itemIdRef.current = itemId;
  const initialWatchRef = useRef(initialWatch);
  initialWatchRef.current = initialWatch;
  const onWatchProgressRef = useRef(onWatchProgress);
  onWatchProgressRef.current = onWatchProgress;
  const onPlayNextRef = useRef(onPlayNextEpisode);
  onPlayNextRef.current = onPlayNextEpisode;
  const nextTitleRef = useRef(nextEpisodeTitle);
  nextTitleRef.current = nextEpisodeTitle;

  useEffect(() => () => {
    if (skipHudTimerRef.current) clearTimeout(skipHudTimerRef.current);
  }, []);

  // Resolve poster dimensions (a data-URL thumbnail → loads instantly) so the
  // letterbox hit-test works even before the video reports its own size.
  useEffect(() => {
    posterDims.current = null;
    if (!poster) return;
    let alive = true;
    const img = new window.Image();
    img.onload = () => {
      if (alive && img.naturalWidth && img.naturalHeight) {
        posterDims.current = { w: img.naturalWidth, h: img.naturalHeight };
      }
    };
    img.src = poster;
    return () => {
      alive = false;
    };
  }, [poster]);

  // Create / destroy the Plyr instance. Re-runs when the source changes so each
  // part/file gets a fresh player; volume + mute are restored from storage so
  // they never reset between videos.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    setUpNextVisible(false);
    setSkipHud(null);
    let player: Plyr | null = null;
    let destroyed = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let cleanupSeekOpt: (() => void) | undefined;
    let removePageHide: (() => void) | undefined;
    const controller = new AbortController();

    const handleVideoError = () => {
      const err = video.error;
      let msg = "Failed to load video stream.";
      if (err) {
        if (err.code === 2) msg = "Network error loading video stream.";
        else if (err.code === 3) msg = "Video decoding error.";
        else if (err.code === 4) msg = "Video format or source not supported.";
      }
      setError(msg);
    };
    video.addEventListener("error", handleVideoError);

    // Subtitles live at the part-keyed streamer routes (list at `${base}`, one track at
    // `${base}/${lang}`).
    const subBase = partId != null ? `/api/subtitles/${partId}` : undefined;

    (async () => {
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore — see the import at the top of the file
      const PlyrCtor = (await import("plyr")).default;
      if (destroyed || !videoRef.current) return;

      // Append a <track> for any subtitle lang we don't already have. Plyr (captions.update:true)
      // picks up tracks added AFTER init via the textTracks `addtrack` event, so this same helper
      // also loads subtitles that finish generating WHILE the video is open (see the poll below).
      // `captionLangs` is append-ordered to match Plyr's numeric currentTrack indices.
      const captionLangs: string[] = [];
      const addTracks = (langs: string[]): boolean => {
        const vid = videoRef.current;
        if (!vid) return false;
        let added = false;
        for (const lang of langs) {
          if (captionLangs.includes(lang) || vid.querySelector(`track[srclang="${lang}"]`)) continue;
          const track = document.createElement("track");
          track.kind = "captions";
          track.label = langLabel(lang);
          track.srclang = lang;
          track.src = subVersion ? `${subBase}/${lang}?v=${subVersion}` : `${subBase}/${lang}`;
          vid.appendChild(track);
          captionLangs.push(lang);
          added = true;
        }
        return added;
      };

      // Initial load (before Plyr init so the first set shows in the CC menu immediately).
      let subtitlesDone = false;
      if (subBase) {
        try {
          const res = await fetch(subBase, { signal: controller.signal });
          if (!destroyed && res.ok) {
            const data = await res.json();
            subtitlesDone = data?.done === true;
            addTracks(Array.isArray(data?.langs) ? data.langs : []);
          }
        } catch {
          // No captions is fine — never block playback on subtitle loading.
        }
      }
      if (destroyed || !videoRef.current) return;

      // Only enable Plyr's previewThumbnails when a VALID seek-preview VTT already exists. Plyr's
      // thumbnail parser reads `frames[0].text` unconditionally, so a VTT with zero cues — exactly
      // what the API serves for a video with no preview (too short, or not generated yet) — throws
      // "Cannot read properties of undefined (reading 'text')" and breaks the player. Gating here
      // keeps that crash off the player. Previews self-heal: a brand-new video gets them on a later
      // open, once the background sprite job (kicked off by playback) has finished.
      let previewReady = false;
      if (partId) {
        try {
          const res = await fetch(`/api/seek-preview/${partId}`, { signal: controller.signal });
          if (!destroyed && res.ok) {
            const vtt = await res.text();
            previewReady = vtt.includes("-->") && vtt.includes("#xywh=");
            if (previewReady) {
              const preload = new window.Image();
              preload.src = `/api/seek-preview/${partId}/sprite`;
            }
          }
        } catch {
          // No preview is fine — the player just won't show hover thumbnails.
        }
      }
      if (destroyed || !videoRef.current) return;

      // Decide which caption language to auto-activate from the saved global preference.
      const chosenLang = pickCaptionLang(captionLangs, readSubPref());

      // Quality configuration (HTML5 multi-source quality selection)
      const currentQualities = qualitiesRef.current;
      const hasQualities = !!(currentQualities && currentQualities.length > 1);
      const qualityOptions = hasQualities ? currentQualities.map((q) => q.quality) : [];
      const defaultQuality = hasQualities ? qualityOptions[0] : undefined;

      player = new PlyrCtor(videoRef.current, {
        seekTime: 5, // ←/→ seek by 5 seconds
        clickToPlay: false, // we split frame-click (play) vs letterbox-click (close)
        keyboard: { focused: true, global: true },
        storage: { enabled: false }, // we manage volume/mute + caption-lang persistence ourselves
        fullscreen: { enabled: true, fallback: false },
        captions: { active: chosenLang != null, language: chosenLang ?? "auto", update: true },
        settings: hasQualities ? ["quality", "captions", "speed"] : ["captions", "speed"],
        quality: {
          default: defaultQuality ?? qualityOptions[0] ?? 1080,
          options: qualityOptions,
          forced: false,
        },
        controls: [
          "play-large",
          "play",
          "mute",
          "volume",
          "current-time",
          "duration",
          "progress",
          "captions",
          "settings",
          "pip",
          "fullscreen",
        ],
        tooltips: { controls: true, seek: !previewReady },
        // One tooltip scheme for the whole bar: "<what it does> (<key>)", so no button is the odd
        // one out. Fullscreen deliberately reads the same in BOTH directions — we delegate Plyr's
        // toggle to the viewer (see below), so Plyr never learns it is in fullscreen and its default
        // "Enter fullscreen" label would keep claiming that while already fullscreen.
        i18n: {
          play: "Play (K)",
          pause: "Pause (K)",
          mute: "Mute (M)",
          unmute: "Unmute (M)",
          enableCaptions: "Captions (C)",
          disableCaptions: "Captions (C)",
          enterFullscreen: "Fullscreen (F)",
          exitFullscreen: "Fullscreen (F)",
          pip: "Miniplayer (I)",
          settings: "Settings",
          quality: "Quality",
        },
        previewThumbnails:
          previewReady && partId ? { enabled: true, src: `/api/seek-preview/${partId}` } : { enabled: false },
      });

      if (previewReady && partId) {
        cleanupSeekOpt = setupOptimizedPreviewThumbnails(player);
      }

      // Delegate Plyr's fullscreen toggle to the viewer's toggleFullscreen so topbar, filmstrip and controls stay consistent
      player.fullscreen.toggle = () => {
        onToggleFsRef.current?.();
      };

      // Plyr has no loop control of its own (its `loop` settings entry is unimplemented upstream),
      // so add one to the control bar next to PIP: a toggle that lights up while looping — the
      // visual answer to "is loop on?", which the shortcut alone never gave.
      const addLoopButton = () => {
        const bar = videoRef.current?.closest(".plyr")?.querySelector(".plyr__controls");
        const vid = videoRef.current;
        if (!bar || !vid || bar.querySelector(".tcd-loop")) return;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "plyr__controls__item plyr__control tcd-loop";
        // A `.plyr__tooltip` span, not a `title` attribute: `title` pops the OS tooltip — black and
        // delayed, nothing like the rest of the bar. One label for both states, matching the scheme
        // in `i18n` above; the lit-up button is what says whether looping is on.
        btn.innerHTML =
          '<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
          'stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
          '<path d="M17 2.5l3.5 3.5L17 9.5"/><path d="M3.5 12V9a3 3 0 0 1 3-3h14"/>' +
          '<path d="M7 21.5L3.5 18 7 14.5"/><path d="M20.5 12v3a3 3 0 0 1-3 3h-14"/></svg>' +
          '<span class="plyr__tooltip">Loop (P)</span>';
        const sync = () => {
          btn.classList.toggle("plyr__control--pressed", vid.loop);
          btn.setAttribute("aria-pressed", String(vid.loop));
          btn.setAttribute("aria-label", vid.loop ? "Stop loop" : "Loop");
        };
        btn.addEventListener("click", () => {
          vid.loop = !vid.loop;
          try {
            localStorage.setItem("video-loop", String(vid.loop));
          } catch {}
          sync();
        });
        sync();
        // Head of the right-hand cluster (loop → captions → settings → pip → fullscreen): it keeps
        // captions and settings adjacent, the pairing every player puts side by side.
        bar.insertBefore(
          btn,
          bar.querySelector('[data-plyr="captions"]') ??
            bar.querySelector('[data-plyr="settings"]') ??
            bar.querySelector('[data-plyr="pip"]') ??
            bar.querySelector('[data-plyr="fullscreen"]')
        );
      };

      const addSkipIntroButton = () => {
        const bar = videoRef.current?.closest(".plyr")?.querySelector(".plyr__controls");
        const vid = videoRef.current;
        if (!bar || !vid || bar.querySelector(".tcd-skip83")) return;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "plyr__controls__item plyr__control tcd-skip83";
        btn.setAttribute("aria-label", `Skip +${SKIP_INTRO_SEC}s`);
        btn.innerHTML =
          `<span class="tcd-skip83-label">+${SKIP_INTRO_SEC}s</span>` +
          `<span class="plyr__tooltip">Skip +${SKIP_INTRO_SEC}s (S)</span>`;
        btn.addEventListener("click", () => {
          const dur = vid.duration;
          const nextTime =
            Number.isFinite(dur) && dur > 0
              ? Math.min(Math.max(0, dur - 0.5), vid.currentTime + SKIP_INTRO_SEC)
              : vid.currentTime + SKIP_INTRO_SEC;
          if (player) player.currentTime = nextTime;
          else vid.currentTime = nextTime;
          setSkipHud(`+${SKIP_INTRO_SEC}s`);
          if (skipHudTimerRef.current) clearTimeout(skipHudTimerRef.current);
          skipHudTimerRef.current = setTimeout(() => setSkipHud(null), 900);
          vid.dispatchEvent(new Event("tcd-sync-progress"));
        });
        bar.insertBefore(
          btn,
          bar.querySelector(".tcd-loop") ??
            bar.querySelector('[data-plyr="captions"]') ??
            bar.querySelector('[data-plyr="settings"]') ??
            bar.querySelector('[data-plyr="pip"]') ??
            bar.querySelector('[data-plyr="fullscreen"]')
        );
      };

      player.on("ready", () => {
        const { volume, muted } = readSavedVolume();
        if (player) {
          if (volume !== null) player.volume = volume;
          if (muted !== null) player.muted = muted;
        }
        if (videoRef.current) videoRef.current.loop = readLoopPref();
        addLoopButton();
        addSkipIntroButton();
        videoRef.current?.focus();
      });

      const clearVideoError = () => {
        setError(null);
        setUpNextVisible(false);
      };
      player.on("error", handleVideoError);
      player.on("playing", clearVideoError);
      player.on("seeking", () => setUpNextVisible(false));
      player.on("canplay", () => setError(null));

      // Persist any user volume/mute change for the next video and next session.
      player.on("volumechange", () => {
        try {
          if (!player) return;
          localStorage.setItem(VOL_KEY, String(player.volume));
          localStorage.setItem(MUTE_KEY, String(player.muted));
        } catch {}
      });

      // Persist the chosen caption language (or "off") so the next video matches it. Plyr's
      // currentTrack is the active caption index (-1 = off) into the tracks we appended.
      const persistCaptionLang = () => {
        if (!player) return;
        const idx = player.currentTrack;
        writeSubPref(idx != null && idx >= 0 && captionLangs[idx] ? captionLangs[idx] : "off");
      };
      player.on("languagechange", persistCaptionLang);
      player.on("captionsenabled", persistCaptionLang);
      player.on("captionsdisabled", persistCaptionLang);

      // Resume from the last watched position and sync to PostgreSQL + localStorage.
      // Cross-device DB progress takes priority unless localStorage was updated more recently.
      let syncWatchServer: ((cur: number, dur: number, completed: boolean, beacon?: boolean) => void) | null = null;
      if (partId != null) {
        const qualityPartIds = qualitiesRef.current?.map((q) => q.partId);
        let hasResumed = false;
        const resume = () => {
          if (hasResumed) return;
          hasResumed = true;
          const dbWatch = initialWatchRef.current;
          const matchesPart =
            dbWatch &&
            (dbWatch.partId == null ||
              dbWatch.partId === partId ||
              (qualityPartIds?.includes(dbWatch.partId) ?? false));
          let localBest = readProgress(partId);
          if (localBest == null && qualityPartIds) {
            for (const qId of qualityPartIds) {
              const p = readProgress(qId);
              if (p != null) {
                localBest = p;
                break;
              }
            }
          }
          let saved: number | null = null;
          if (matchesPart && dbWatch) {
            if (localBest && localBest.ts > dbWatch.watchedAt) {
              saved = localBest.t;
            } else if (!dbWatch.completed) {
              saved = dbWatch.positionSec;
            }
          } else if (localBest) {
            saved = localBest.t;
          }

          const dur = videoRef.current?.duration ?? 0;
          const tail = tailThreshold(dur);
          if (saved != null && saved > RESUME_MIN_S && (!dur || saved < dur - tail)) {
            try {
              if (player) player.currentTime = saved;
            } catch {}
          }
        };
        player.on("loadedmetadata", resume);
        if ((videoRef.current?.readyState ?? 0) >= 1) resume(); // metadata already loaded

        let lastServerSyncAt = 0;
        let lastSyncSignature = "";
        syncWatchServer = (cur: number, dur: number, completed: boolean, beacon = false) => {
          const targetItemId = itemIdRef.current;
          if (!targetItemId) return;
          const safeDur = Number.isFinite(dur) && dur > 0 ? dur : 0;
          const tail = tailThreshold(safeDur);
          const isCompleted = completed || (safeDur > 20 && cur >= safeDur - tail);
          const pos = isCompleted ? 0 : Math.max(0, Math.floor(cur));
          if (!isCompleted && pos < RESUME_MIN_S) return;

          const sig = `${targetItemId}:${partId}:${pos}:${isCompleted ? 1 : 0}`;
          if (sig === lastSyncSignature) return;
          lastSyncSignature = sig;
          lastServerSyncAt = Date.now();

          onWatchProgressRef.current?.(targetItemId, {
            partId,
            positionSec: pos,
            durationSec: safeDur,
            completed: isCompleted,
            watchedAt: Date.now(),
          });

          const payload = JSON.stringify({
            itemId: targetItemId,
            partId,
            positionSec: pos,
            durationSec: safeDur,
            completed: isCompleted,
          });
          if (beacon && typeof navigator !== "undefined" && navigator.sendBeacon) {
            navigator.sendBeacon("/api/watch-progress", new Blob([payload], { type: "application/json" }));
            return;
          }
          void fetch("/api/watch-progress", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: payload,
            keepalive: beacon,
          }).catch(() => {});
        };

        const saveProg = (forceServer = false, beacon = false) => {
          if (!player) return;
          const cur = player.currentTime;
          const dur = videoRef.current?.duration ?? 0;
          writeProgress(partId, cur, dur);
          if (qualityPartIds) {
            for (const qId of qualityPartIds) writeProgress(qId, cur, dur);
          }
          if (forceServer || Date.now() - lastServerSyncAt >= SERVER_SYNC_INTERVAL_MS) {
            syncWatchServer?.(cur, dur, false, beacon);
          }
        };

        let lastSave = 0;
        player.on("timeupdate", () => {
          const now = Date.now();
          if (!player || now - lastSave < 5000) return; // throttle (timeupdate fires ~4×/s)
          lastSave = now;
          saveProg(false);
        });
        player.on("pause", () => saveProg(true));
        const onSyncEvent = () => saveProg(true);
        video.addEventListener("tcd-sync-progress", onSyncEvent);
        const onPageHide = () => saveProg(true, true);
        window.addEventListener("pagehide", onPageHide);
        removePageHide = () => {
          video.removeEventListener("tcd-sync-progress", onSyncEvent);
          window.removeEventListener("pagehide", onPageHide);
        };

        player.on("ended", () => {
          clearProgress(partId);
          if (qualityPartIds) {
            for (const qId of qualityPartIds) clearProgress(qId);
          }
          const dur = videoRef.current?.duration ?? 0;
          syncWatchServer?.(0, dur, true);
          if (!videoRef.current?.loop && onPlayNextRef.current && nextTitleRef.current) {
            setUpNextVisible(true);
          }
        }); // watched to the end → next open restarts from 00:00 while history marks Watched
      }

      // Live subtitle loading: a just-opened/just-uploaded video is subtitled on demand by the
      // streamer (it jumps the backfill queue — see _enqueue_priority_subtitle). Poll until the
      // part is finalised (`done`) or a safety cap, injecting new tracks live as they land — so
      // the user doesn't have to reopen the video for subtitles to appear.
      if (subBase && !subtitlesDone) {
        let polls = 0;
        const MAX_POLLS = 75; // ~10 min at 8s — generation of a prioritised video is far quicker
        pollTimer = setInterval(async () => {
          if (destroyed || !player) return;
          polls += 1;
          let stop = polls >= MAX_POLLS;
          try {
            const res = await fetch(subBase, { signal: controller.signal });
            if (!destroyed && res.ok) {
              const data = await res.json();
              if (data?.done === true) stop = true;
              const hadNone = captionLangs.length === 0;
              const added = addTracks(Array.isArray(data?.langs) ? data.langs : []);
              // First time captions become available, auto-activate the saved/preferred language
              // so they actually show without the user opening the CC menu (unless pref is "off").
              if (added && hadNone) {
                const chosen = pickCaptionLang(captionLangs, readSubPref());
                const idx = chosen ? captionLangs.indexOf(chosen) : -1;
                if (idx >= 0) {
                  try {
                    player.currentTrack = idx;
                  } catch {}
                }
              }
            }
          } catch {
            // Transient — try again next tick.
          }
          if (stop && pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
          }
        }, 8000);
      }
    })();

    return () => {
      destroyed = true;
      cleanupSeekOpt?.();
      removePageHide?.();
      controller.abort();
      video.removeEventListener("error", handleVideoError);
      if (pollTimer) clearInterval(pollTimer);
      // Save the position on close/source-switch so reopening resumes from the exact spot.
      try {
        if (partId != null && player) {
          const cur = player.currentTime;
          const dur = video?.duration ?? 0;
          writeProgress(partId, cur, dur);
          const qList = qualitiesRef.current;
          if (qList) {
            for (const q of qList) writeProgress(q.partId, cur, dur);
          }
          const targetItemId = itemIdRef.current;
          if (targetItemId) {
            const safeDur = Number.isFinite(dur) && dur > 0 ? dur : 0;
            const tail = tailThreshold(safeDur);
            const isCompleted = safeDur > 20 && cur >= safeDur - tail;
            const pos = isCompleted ? 0 : Math.max(0, Math.floor(cur));
            if (isCompleted || pos >= RESUME_MIN_S) {
              onWatchProgressRef.current?.(targetItemId, {
                partId,
                positionSec: pos,
                durationSec: safeDur,
                completed: isCompleted,
                watchedAt: Date.now(),
              });
              void fetch("/api/watch-progress", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  itemId: targetItemId,
                  partId,
                  positionSec: pos,
                  durationSec: safeDur,
                  completed: isCompleted,
                }),
                keepalive: true,
              }).catch(() => {});
            }
          }
        }
      } catch {}
      try {
        player?.destroy();
      } catch {}
    };
  }, [src, partId, subVersion]);

  const handleClick = (e: React.MouseEvent) => {
    // The player sits inside .viewer-stage (whose click closes the viewer); stop
    // here so a player click never double-fires that. We decide close vs play below.
    e.stopPropagation();
    const target = e.target as HTMLElement;
    // Plyr controls (incl. the large overlaid play button) handle their own clicks.
    if (target.closest(".plyr__controls") || target.closest(".plyr__control")) return;

    const video = videoRef.current;
    if (!video) return;

    // On touch a tap means "show me the controls", not play/pause — that is what every mobile
    // player does, and Plyr already implements it (tap shows, 3s of stillness hides). Bow out and
    // let it: pausing here instead would both stop the video AND raise the controls on one tap.
    if (matchMedia("(hover: none)").matches) return;

    let vw = video.videoWidth;
    let vh = video.videoHeight;
    if (!vw || !vh) {
      const p = posterDims.current;
      if (p) {
        vw = p.w;
        vh = p.h;
      }
    }

    // Determine whether the click landed on the displayed (contain-fitted) frame.
    let insideFrame = true;
    if (vw && vh) {
      const rect = video.getBoundingClientRect();
      const scale = Math.min(rect.width / vw, rect.height / vh);
      const dispW = vw * scale;
      const dispH = vh * scale;
      const offX = (rect.width - dispW) / 2;
      const offY = (rect.height - dispH) / 2;
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      insideFrame =
        x >= offX - 0.5 && x <= offX + dispW + 0.5 && y >= offY - 0.5 && y <= offY + dispH + 0.5;
    }

    if (insideFrame) {
      // Only the frame toggles play/pause; a letterbox click is intentionally inert so the
      // viewer can only be dismissed via the ✕ button or Esc.
      if (video.paused) {
        setError(null);
        video.play().catch(() => {
          const err = video.error;
          if (err) {
            let msg = "Failed to load video stream.";
            if (err.code === 2) msg = "Network error loading video stream.";
            else if (err.code === 3) msg = "Video decoding error.";
            else if (err.code === 4) msg = "Video format or source not supported.";
            setError(msg);
          }
        });
      } else {
        video.pause();
      }
    }
  };

  return (
    <div className="viewer-video" onClick={handleClick}>
      <video
        ref={videoRef}
        src={qualities && qualities.length > 1 ? undefined : src}
        poster={poster}
        autoPlay
        playsInline
        preload="metadata"
      >
        {qualities &&
          qualities.length > 1 &&
          qualities.map((q) => (
            <source
              key={q.partId}
              src={q.src}
              type="video/mp4"
              {...({ size: q.quality } as Record<string, unknown>)}
            />
          ))}
      </video>
      {skipHud && (
        <div className="viewer-skip-hud" aria-live="polite">
          {skipHud}
        </div>
      )}
      {upNextVisible && nextEpisodeTitle && onPlayNextEpisode && (
        <div className="viewer-upnext" onClick={(e) => e.stopPropagation()}>
          <div className="viewer-upnext-meta">Up Next</div>
          <div className="viewer-upnext-title" title={nextEpisodeTitle}>{nextEpisodeTitle}</div>
          <div className="viewer-upnext-actions">
            <button
              type="button"
              className="btn primary sm"
              onClick={() => {
                setUpNextVisible(false);
                onPlayNextEpisode();
              }}
            >
              Play Next
            </button>
            <button
              type="button"
              className="btn subtle sm"
              onClick={() => setUpNextVisible(false)}
            >
              Close
            </button>
          </div>
        </div>
      )}
      {error && (
        <div className="viewer-video-error" onClick={(e) => e.stopPropagation()}>
          <div className="viewer-video-error-card">
            <span>{error}</span>
            <button
              type="button"
              onClick={() => {
                setError(null);
                if (videoRef.current) {
                  videoRef.current.load();
                  videoRef.current.play().catch(() => {});
                }
              }}
            >
              Retry
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
