import { useEffect, useRef, useState } from "react";

/**
 * Scaled overview of a pane's scrollback (editor-minimap style). Clones the pane's rendered
 * content into a shrunk, non-interactive layer, draws a viewport box, and lets the user
 * click / drag to scrub. Non-TUI only (the caller gates on that).
 *
 * ponytail: clones the live DOM rather than re-projecting each block kind to text — one
 * innerHTML copy reproduces real text/layout for free. Ceiling: a very tall scrollback copies
 * a lot of nodes per resync; resync is throttled to animation frames and fires only on
 * block/scroll/size change.
 */
const WIDTH = 80;

export function Minimap({
  getContainer,
  deps,
}: {
  /** Resolve the pane's scroll element lazily (from scrollContainersRef). */
  getContainer: () => HTMLElement | null;
  /** Changes that should trigger a re-clone (e.g. block count / last block ms). */
  deps: unknown;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const cloneRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLElement | null>(null);
  const scaleRef = useRef(1);
  const [box, setBox] = useState<{ top: number; height: number }>({ top: 0, height: 0 });
  const frame = useRef<number | null>(null);

  // Keep the scaled clone in sync with the pane content + its scroll position.
  useEffect(() => {
    const wrap = wrapRef.current;
    const clone = cloneRef.current;
    if (!wrap || !clone) return;

    const sync = () => {
      frame.current = null;
      const container = getContainer();
      containerRef.current = container;
      const content = container?.firstElementChild as HTMLElement | null;
      if (!container || !content || !wrap) return;
      const srcW = content.clientWidth || container.clientWidth || 1;
      const docH = container.scrollHeight || 1;
      const mapH = wrap.clientHeight || 1;
      // Fit the whole document into the minimap's height; never upscale past the width ratio.
      const scale = Math.min(WIDTH / srcW, mapH / docH);
      scaleRef.current = scale;
      clone.innerHTML = content.innerHTML;
      clone.style.width = srcW + "px";
      clone.style.transform = `scale(${scale})`;
      clone.style.transformOrigin = "top left";
      // Viewport box: the visible slice of the document, in minimap pixels.
      setBox({
        top: container.scrollTop * scale,
        height: Math.max(12, container.clientHeight * scale),
      });
    };
    const schedule = () => {
      if (frame.current == null) frame.current = requestAnimationFrame(sync);
    };

    schedule();
    const container = getContainer();
    const content = container?.firstElementChild as HTMLElement | null;
    container?.addEventListener("scroll", schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    if (container) ro.observe(container);
    if (content) ro.observe(content);
    return () => {
      if (frame.current != null) cancelAnimationFrame(frame.current);
      container?.removeEventListener("scroll", schedule);
      ro.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deps]);

  const scrubTo = (clientY: number) => {
    const wrap = wrapRef.current;
    const container = containerRef.current;
    if (!container || !wrap) return;
    const y = clientY - wrap.getBoundingClientRect().top;
    // Center the viewport on the clicked point.
    const target = y / scaleRef.current - container.clientHeight / 2;
    container.scrollTop = Math.max(
      0,
      Math.min(target, container.scrollHeight - container.clientHeight),
    );
  };
  const onPointerDown = (e: React.PointerEvent) => {
    (e.target as Element).setPointerCapture?.(e.pointerId);
    scrubTo(e.clientY);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (e.buttons === 0) return;
    scrubTo(e.clientY);
  };

  return (
    <div
      ref={wrapRef}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      style={{ width: WIDTH }}
      className="absolute right-0 top-0 bottom-0 z-20 overflow-hidden border-l border-border/40 bg-background/50 cursor-pointer select-none"
      aria-hidden
      data-minimap
    >
      <div ref={cloneRef} className="pointer-events-none absolute left-0 top-0 opacity-90" />
      <div
        className="pointer-events-none absolute left-0 right-0 bg-signal/20 border-y border-signal/50"
        style={{ top: box.top, height: box.height }}
      />
    </div>
  );
}
