import { memo, useEffect, useRef, useState, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";

const MIN_SEPARATED_SEGMENT_PX = 4;
const MIN_MARKER_PX = 3;
const LABEL_HALF_HEIGHT_PX = 9;
export const PAGE_BAR_ATTR = "data-page-bar";

type Props = {
  pageCount: number;
  pageIndex: number;
  spread: number;
  bookmarks: number[];
  onSelect: (index: number) => void;
};

const markerStyle = (index: number, span: number, pageCount: number) => ({
  top: `min(${(index / pageCount) * 100}%, 100% - ${MIN_MARKER_PX}px)`,
  height: `max(${(span / pageCount) * 100}%, ${MIN_MARKER_PX}px)`,
});

// The page under the pointer comes from its height along the strip, not from per-segment
// handlers, so hover and click still work when a segment is thinner than a pixel.
function PageProgressBar({ pageCount, pageIndex, spread, bookmarks, onSelect }: Props) {
  const { t } = useTranslation();
  const barRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [hovered, setHovered] = useState<number | null>(null);

  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const observer = new ResizeObserver(([entry]) => setHeight(entry.contentRect.height));
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);

  const pageAt = (e: MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const index = Math.floor(((e.clientY - rect.top) / rect.height) * pageCount);
    return Math.max(0, Math.min(index, pageCount - 1));
  };
  const separated = height / pageCount >= MIN_SEPARATED_SEGMENT_PX;
  const lastCurrent = Math.min(pageIndex + spread, pageCount) - 1;

  return (
    <div
      ref={barRef}
      {...{ [PAGE_BAR_ATTR]: "" }}
      role="slider"
      aria-label={t("reader.pageBar")}
      aria-orientation="vertical"
      aria-valuemin={1}
      aria-valuemax={pageCount}
      aria-valuenow={pageIndex + 1}
      className="group fixed left-0 top-0 bottom-0 w-3 z-10 cursor-pointer select-none"
      onMouseDown={(e) => e.preventDefault()}
      onMouseMove={(e) => setHovered(pageAt(e))}
      onMouseLeave={() => setHovered(null)}
      onClick={(e) => onSelect(pageAt(e))}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <div
        className="absolute left-0 top-0 bottom-0 w-[3px] group-hover:w-6 flex flex-col transition-[width] duration-200 ease-out motion-reduce:transition-none"
        style={{ gap: separated ? "1px" : 0, background: "var(--page-bar-gap)" }}
      >
        {Array.from({ length: pageCount }, (_, i) => (
          <div
            key={i}
            className="flex-1 min-h-0"
            style={{ background: i < pageIndex ? "var(--page-bar-read)" : "var(--page-bar-pending)" }}
          />
        ))}

        <div
          className="absolute left-0 right-0 pointer-events-none"
          style={{ ...markerStyle(pageIndex, lastCurrent - pageIndex + 1, pageCount), background: "var(--accent)" }}
        />
        {bookmarks.map((page) => (
          <div
            key={page}
            className="absolute right-0 w-[3px] pointer-events-none"
            style={{ ...markerStyle(page, 1, pageCount), background: "var(--color-favorite)" }}
          />
        ))}
        {hovered !== null && (
          <>
            <div
              className="absolute left-0 right-0 pointer-events-none"
              style={{ ...markerStyle(hovered, 1, pageCount), background: "var(--accent)" }}
            />
            <span
              className="absolute left-full ml-1 -translate-y-1/2 px-1.5 py-0.5 rounded text-[10px] font-mono whitespace-nowrap pointer-events-none"
              style={{
                top: `clamp(${LABEL_HALF_HEIGHT_PX}px, ${((hovered + 0.5) / pageCount) * 100}%, 100% - ${LABEL_HALF_HEIGHT_PX}px)`,
                background: "var(--bg-overlay)",
                color: "var(--text-overlay)",
              }}
            >
              {hovered + 1}
            </span>
          </>
        )}
      </div>
    </div>
  );
}

export default memo(PageProgressBar);
