"use client";

import { useLayoutEffect, useRef, useState } from "react";

export interface TagLegendProps {
  items: { label: string; color: string }[];
}

const INITIAL_SSR_CAP = 12;

export function TagLegend({ items }: TagLegendProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [{ visibleCount, showMoreCount }, setVisible] = useState(() => ({
    visibleCount: Math.min(items.length, INITIAL_SSR_CAP),
    showMoreCount: Math.max(0, items.length - INITIAL_SSR_CAP),
  }));

  const lastWidthRef = useRef<number>(0);

  useLayoutEffect(() => {
    const updateVisible = (nextVisible: number, nextMore: number) => {
      setVisible((prev) =>
        prev.visibleCount === nextVisible && prev.showMoreCount === nextMore
          ? prev
          : { visibleCount: nextVisible, showMoreCount: nextMore }
      );
    };

    const recalculate = () => {
      const container = containerRef.current;
      if (!container) return;

      const containerWidth = container.getBoundingClientRect().width || container.offsetWidth;
      if (containerWidth === 0) return;

      lastWidthRef.current = containerWidth;

      if (items.length === 0) {
        updateVisible(0, 0);
        return;
      }

      const computedStyle = window.getComputedStyle(container);
      const gap = parseFloat(computedStyle.columnGap) || 14;

      // Each item contains an 8px dot + 6px flex gap before text, so even empty labels take >= 14px.
      // Bounding measured spans by containerWidth avoids ~700 forced layouts when hundreds of tags exist.
      const maxCheck = Math.min(items.length, Math.max(INITIAL_SSR_CAP, Math.ceil(containerWidth / 14) + 2));

      const measureContainer = document.createElement("div");
      measureContainer.className = "legend";
      measureContainer.style.position = "absolute";
      measureContainer.style.visibility = "hidden";
      measureContainer.style.pointerEvents = "none";
      measureContainer.style.left = "-9999px";
      measureContainer.style.top = "-9999px";
      measureContainer.style.whiteSpace = "nowrap";
      measureContainer.style.width = "max-content";
      measureContainer.style.display = "flex";

      const itemSpans: HTMLSpanElement[] = [];
      for (let idx = 0; idx < maxCheck; idx++) {
        const item = items[idx];
        const span = document.createElement("span");
        const dot = document.createElement("i");
        dot.style.background = item.color;
        span.appendChild(dot);
        span.appendChild(document.createTextNode(item.label));
        measureContainer.appendChild(span);
        itemSpans.push(span);
      }

      // Pre-populate candidate "+N more" spans in the same batch so all widths resolve in 1 layout pass.
      const maxCandidateK = maxCheck === items.length ? items.length - 1 : maxCheck;
      const moreSpans = new Map<number, HTMLSpanElement>();
      for (let k = maxCandidateK; k >= 0; k--) {
        const n = items.length - k;
        if (n <= 1 && k > 0) continue;
        const span = document.createElement("span");
        span.className = "more-indicator";
        span.appendChild(document.createTextNode(`+${n} more`));
        measureContainer.appendChild(span);
        moreSpans.set(k, span);
      }

      let itemWidths: number[] = [];
      const moreWidths = new Map<number, number>();
      container.appendChild(measureContainer);
      try {
        itemWidths = itemSpans.map((span) => span.getBoundingClientRect().width);
        for (const [k, span] of moreSpans) {
          moreWidths.set(k, span.getBoundingClientRect().width);
        }
      } finally {
        container.removeChild(measureContainer);
      }

      let selectedVisibleCount = items.length;
      let selectedShowMoreCount = 0;

      const prefixSum: number[] = new Array(itemWidths.length + 1);
      prefixSum[0] = 0;
      for (let i = 0; i < itemWidths.length; i++) {
        prefixSum[i + 1] = prefixSum[i] + itemWidths[i];
      }

      const allMeasuredFit =
        maxCheck === items.length &&
        prefixSum[items.length] + (items.length - 1) * gap <= containerWidth;

      if (!allMeasuredFit) {
        for (let k = maxCandidateK; k >= 0; k--) {
          const n = items.length - k;
          let neededWidth = 0;

          if (k > 0) {
            const itemsWidth = prefixSum[k];
            if (n === 1) {
              neededWidth = itemsWidth + (k - 1) * gap;
            } else {
              neededWidth = itemsWidth + k * gap + (moreWidths.get(k) ?? 0);
            }
          } else {
            neededWidth = moreWidths.get(0) ?? 0;
          }

          if (neededWidth <= containerWidth || k === 0) {
            selectedVisibleCount = k;
            selectedShowMoreCount = n;
            break;
          }
        }
      }

      updateVisible(selectedVisibleCount, selectedShowMoreCount);
    };

    recalculate();

    const container = containerRef.current;
    if (!container) return;

    let rafId: number | null = null;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const width = entry.contentRect.width;
        if (Math.abs(width - lastWidthRef.current) > 0.5) {
          if (rafId != null) window.cancelAnimationFrame(rafId);
          rafId = window.requestAnimationFrame(() => {
            rafId = null;
            recalculate();
          });
        }
      }
    });

    observer.observe(container);
    return () => {
      if (rafId != null) window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [items]);

  const visibleItems = items.slice(0, visibleCount);

  return (
    <div
      ref={containerRef}
      className="legend"
      style={{
        maxHeight: "20px", // Safety net setinggi satu baris
        overflow: "hidden",
        flexWrap: "nowrap", // Ensure nowrap visually
      }}
    >
      {visibleItems.map((item, idx) => (
        <span key={item.label || idx}>
          <i style={{ background: item.color }}></i>
          {item.label}
        </span>
      ))}
      {showMoreCount > 0 && (
        <span className="more-indicator" style={{ color: "var(--muted)", cursor: "pointer" }}>
          +{showMoreCount} more
        </span>
      )}
    </div>
  );
}
