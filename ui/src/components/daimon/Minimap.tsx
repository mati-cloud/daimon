import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Block, Out } from "@/lib/daimon/shell";

/**
 * Scrollback minimap: a thin strip right of the pane. One mark per block, colored by kind
 * (failed/slow/error/image/link/pinned); ordinary blocks get faint split ticks (command input
 * on the right half, output on the left). A viewport rectangle tracks the visible slice. Click a
 * colored mark to jump+flash that block; click/drag empty strip to scrub. Hovering floats a
 * readable "peek" of the real rows next to the cursor WITHOUT scrolling the pane. Non-TUI only
 * (the caller gates on that).
 *
 * ponytail: classifies from the already-parsed Block[] and clones the live DOM for the peek — no
 * re-projection of each block kind to text. Ceiling: the peek clones the whole scrollback on each
 * `deps` change (O(nodes)); during streaming that fires per chunk. Gate the clone on block-count
 * change if a tall pane janks.
 */
const DEFAULT_WIDTH = 32;
const GAP = 12; // strip ↔ content/peek gap; keep in sync with index.tsx pane right padding
const PEEK_W = 680;
const PEEK_H = 300;
const LONG_MS = 10_000; // ponytail: mirrors notifThreshold (shell.ts:190); local const avoids coupling
const URL_RE = /https?:\/\/[^\s<>"{}|\\^`[\]]+/; // ponytail: linkPreview.ts URL_RE is not exported

const ALARM = "var(--alarm)";
const AMBER = "var(--amber)";
const SIGNAL = "var(--signal)";
const IMAGE_BLUE = "oklch(0.7 0.14 230)"; // no blue theme token
const HISTORY_COLOR = "oklch(0.65 0.08 280)"; // muted violet — distinct from live block colors

type Kind = "pinned" | "failed" | "slow" | "error" | "image" | "link" | "history";

function hasLink(o: Out): boolean {
  if (o.kind === "lines") return o.lines.some((l) => URL_RE.test(l));
  if (o.kind === "ansi") return o.html.includes("href=") || URL_RE.test(o.html);
  return false;
}

/** First match wins; null = ordinary block (tick only). Exported for the unit test. */
export function classify(
  b: Block,
  pinned: Set<string>,
): { kind: Kind; color: string } | null {
  if (b.fromHistory) return { kind: "history", color: HISTORY_COLOR };
  if (pinned.has(b.id)) return { kind: "pinned", color: ALARM };
  if (!b.pending && b.code !== 0) return { kind: "failed", color: ALARM };
  if (b.ms > LONG_MS) return { kind: "slow", color: AMBER };
  if (b.out.some((o) => o.kind === "lines" && o.tone === "bad"))
    return { kind: "error", color: AMBER };
  if (b.out.some((o) => o.kind === "image")) return { kind: "image", color: IMAGE_BLUE };
  if (b.out.some(hasLink)) return { kind: "link", color: SIGNAL };
  return null;
}

/** Content-relative top of `el` by walking the offsetParent chain up to `root`. */
function topWithin(el: HTMLElement, root: HTMLElement): number {
  let y = 0;
  let node: HTMLElement | null = el;
  while (node && node !== root) {
    y += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return y;
}

type Mark = {
  id: string;
  top: number;
  height: number;
  inputH: number; // strip px of the command-input slice (top of the block)
  cls: { kind: Kind; color: string } | null;
};

export function Minimap({
  getContainer,
  deps,
  blocks,
  pinnedBlockIds,
  width = DEFAULT_WIDTH,
}: {
  /** Resolve the pane's scroll element lazily (from scrollContainersRef). */
  getContainer: () => HTMLElement | null;
  /** Changes that should trigger a rebuild (block count / last block ms / out length / pins). */
  deps: unknown;
  blocks: Block[];
  pinnedBlockIds: Set<string>;
  width?: number;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLElement | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const peekWrapRef = useRef<HTMLDivElement>(null);
  const peekCloneRef = useRef<HTMLDivElement>(null);
  // One linear scale: everything maps through [bandTop, bandTop+bandH] of the document.
  const bandRef = useRef({ top: 0, h: 1, stripH: 1 });
  const marksRef = useRef<Mark[]>([]);
  const rafRef = useRef<number | null>(null);
  const draggingRef = useRef(false);
  const flashRef = useRef<{ el: Element; t: number } | null>(null);
  const outlinedRef = useRef<HTMLElement | null>(null);

  const [scrollable, setScrollable] = useState(false);
  const [marks, setMarks] = useState<Mark[]>([]);

  // Rebuild marks + peek clone on content change; reposition the viewport box on every scroll.
  useEffect(() => {
    const positionBox = () => {
      const container = containerRef.current;
      const vp = viewportRef.current;
      const { top: bandTop, h: bandH, stripH } = bandRef.current;
      if (!container || !vp) return;
      vp.style.top = ((container.scrollTop - bandTop) / bandH) * stripH + "px";
      vp.style.height = Math.max(12, (container.clientHeight / bandH) * stripH) + "px";
    };

    const rebuild = () => {
      const wrap = wrapRef.current;
      const container = getContainer();
      containerRef.current = container;
      const content = container?.firstElementChild as HTMLElement | null;
      if (!container || !content) return;
      const totalH = container.scrollHeight || 1;
      const overflow = totalH - container.clientHeight > 1;
      setScrollable(overflow);
      if (!overflow || !wrap) return;
      const stripH = wrap.clientHeight || 1;

      const els = new Map<string, HTMLElement>();
      container.querySelectorAll<HTMLElement>("[data-block-id]").forEach((el) => {
        const id = el.dataset["blockId"];
        if (id) els.set(id, el);
      });

      // Band = first block top … last block bottom, so top/bottom padding leaves no blank strip.
      let bandTop = Infinity;
      let bandBottom = 0;
      const geo = blocks.map((b) => {
        const el = els.get(b.id);
        if (!el) return null;
        const y = topWithin(el, content);
        const h = el.offsetHeight;
        bandTop = Math.min(bandTop, y);
        bandBottom = Math.max(bandBottom, y + h);
        return { b, y, h };
      });
      if (!Number.isFinite(bandTop)) return;
      const bandH = Math.max(1, bandBottom - bandTop);
      bandRef.current = { top: bandTop, h: bandH, stripH };

      // One line of the block = the command-input slice (split-tick: input right / output left).
      const lineH =
        parseFloat(getComputedStyle(content).getPropertyValue("--terminal-font-size")) * 1.5 ||
        20;
      const next: Mark[] = [];
      for (const g of geo) {
        if (!g) continue;
        next.push({
          id: g.b.id,
          top: ((g.y - bandTop) / bandH) * stripH,
          height: Math.max(3, (g.h / bandH) * stripH),
          inputH: Math.max(1, (Math.min(lineH, g.h) / bandH) * stripH),
          cls: classify(g.b, pinnedBlockIds),
        });
      }
      marksRef.current = next;
      setMarks(next);

      // Peek: clone the whole doc once; hovering only re-translates it.
      const peek = peekCloneRef.current;
      if (peek) {
        peek.innerHTML = content.innerHTML;
        // Clone at the panel's own width so text wraps at the visible edge (not the pane width).
        peek.style.width = PEEK_W + "px";
        // Drop the sticky pinned header from the clone so it doesn't float at the peek's top.
        peek.querySelector("[data-pinned-strip]")?.remove();
        // The command/input row renders nowrap in the pane; force it to wrap in the peek so long
        // one-liners aren't clipped by the panel edge. ponytail: wrapping shifts row heights, so the
        // translateY pan drifts slightly on wrapped rows — acceptable for a hover preview.
        peek.querySelectorAll<HTMLElement>("*").forEach((el) => {
          const ws = getComputedStyle(el).whiteSpace;
          if (ws === "nowrap" || ws === "pre") {
            el.style.whiteSpace = "pre-wrap";
            el.style.overflowWrap = "anywhere";
          }
        });
      }
      positionBox();
    };

    rebuild();
    const container = getContainer();
    const content = container?.firstElementChild as HTMLElement | null;
    const wrap = wrapRef.current;
    container?.addEventListener("scroll", positionBox, { passive: true });
    const ro = new ResizeObserver(rebuild);
    if (container) ro.observe(container);
    if (content) ro.observe(content);
    if (wrap) ro.observe(wrap);
    return () => {
      container?.removeEventListener("scroll", positionBox);
      ro.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deps]);

  // ---- geometry helpers (strip-Y ↔ doc-Y via the single band scale) ----
  const stripYOf = (clientY: number) => {
    const wrap = wrapRef.current;
    return wrap ? clientY - wrap.getBoundingClientRect().top : 0;
  };
  const docYOf = (stripY: number) => {
    const { top, h, stripH } = bandRef.current;
    return top + (stripY / stripH) * h;
  };
  const hitTest = (stripY: number): Mark | null => {
    // marks are sorted by top; small N → linear scan is fine (ponytail: binary search if it ever bites)
    for (const m of marksRef.current) {
      if (stripY >= m.top && stripY <= m.top + m.height) return m;
    }
    return null;
  };

  const scrollCenter = (stripY: number, behavior: ScrollBehavior) => {
    const container = containerRef.current;
    if (!container) return;
    const target = Math.max(
      0,
      Math.min(docYOf(stripY) - container.clientHeight / 2, container.scrollHeight - container.clientHeight),
    );
    if (behavior === "smooth") container.scrollTo({ top: target, behavior: "smooth" });
    else container.scrollTop = target;
  };

  const jumpFlash = (id: string) => {
    const el = containerRef.current?.querySelector(`[data-block-id="${CSS.escape(id)}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    flashRef.current?.el.removeAttribute("data-flash");
    el.setAttribute("data-flash", "on");
    const t = window.setTimeout(() => el.removeAttribute("data-flash"), 1400);
    flashRef.current = { el, t };
  };

  const hidePeek = () => {
    if (peekWrapRef.current) peekWrapRef.current.style.opacity = "0";
    outlinedRef.current?.style.removeProperty("outline");
    outlinedRef.current = null;
  };

  const updatePeek = (clientY: number) => {
    const wrap = wrapRef.current;
    const peekWrap = peekWrapRef.current;
    const peek = peekCloneRef.current;
    if (!wrap || !peekWrap || !peek) return;
    const wrapRect = wrap.getBoundingClientRect();
    const stripY = clientY - wrapRect.top;
    const docY = docYOf(stripY);
    peek.style.transform = `translateY(${-(docY - PEEK_H / 2)}px)`;
    // peekWrap is position:fixed → viewport coords. Center on the cursor, but keep it inside the
    // strip's vertical span so it never slides under the sticky top bar or past the bottom.
    const topMin = wrapRect.top;
    const topMax = wrapRect.bottom - PEEK_H;
    peekWrap.style.top = Math.max(topMin, Math.min(clientY - PEEK_H / 2, topMax)) + "px";
    peekWrap.style.opacity = "1";

    // Outline the hovered block inside the clone + label its kind.
    outlinedRef.current?.style.removeProperty("outline");
    outlinedRef.current = null;
    const hit = hitTest(stripY);
    const label = peekWrap.querySelector<HTMLElement>("[data-peek-label]");
    if (hit?.cls) {
      const cloneEl = peek.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(hit.id)}"]`);
      if (cloneEl) {
        cloneEl.style.outline = `2px solid ${hit.cls.color}`;
        outlinedRef.current = cloneEl;
      }
      if (label) {
        label.textContent = hit.cls.kind;
        label.style.display = "block";
        label.style.color = hit.cls.color;
      }
    } else if (label) {
      label.style.display = "none";
    }
  };

  const onPointerDown = (e: React.PointerEvent) => {
    (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    draggingRef.current = true;
    hidePeek();
    const stripY = stripYOf(e.clientY);
    const hit = hitTest(stripY);
    if (hit?.cls) {
      draggingRef.current = false; // a mark click is a jump, not a drag-scrub
      jumpFlash(hit.id);
      return;
    }
    const vp = viewportRef.current;
    const inside =
      vp && stripY >= parseFloat(vp.style.top) && stripY <= parseFloat(vp.style.top) + parseFloat(vp.style.height);
    scrollCenter(stripY, inside ? "auto" : "smooth");
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (draggingRef.current) {
      scrollCenter(stripYOf(e.clientY), "auto"); // continuous, pointer-centered
      return;
    }
    if (rafRef.current != null) return; // throttle hover to one rAF
    const y = e.clientY;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      updatePeek(y);
    });
  };
  const onPointerUp = (e: React.PointerEvent) => {
    (e.currentTarget as Element).releasePointerCapture?.(e.pointerId);
    draggingRef.current = false;
  };
  const onPointerLeave = () => {
    if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    hidePeek();
  };

  return (
    <div
      ref={wrapRef}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerLeave={onPointerLeave}
      style={{ width, display: scrollable ? undefined : "none" }}
      className="group absolute right-0 top-0 bottom-0 z-20 overflow-hidden border-l border-border/40 bg-background/50 hover:bg-background/80 cursor-pointer select-none transition-colors"
      aria-hidden
      data-minimap
    >
      {/* Marks */}
      {marks.map((m) =>
        m.cls ? (
          <div
            key={m.id}
            className="pointer-events-none absolute left-0 right-0 rounded-[1px] transition-transform"
            style={{
              top: m.top,
              height: Math.max(3, m.height),
              background: m.cls.color,
              boxShadow: `0 0 4px ${m.cls.color}`,
              opacity: 0.9,
            }}
          />
        ) : (
          // Ordinary: split ticks — input on the right half, output on the left half.
          <div key={m.id} className="pointer-events-none absolute left-0 right-0" style={{ top: m.top, height: m.height }}>
            <div
              className="absolute right-0 bg-foreground"
              style={{ top: 0, height: Math.max(1, m.inputH), width: "50%", opacity: 0.35 }}
            />
            <div
              className="absolute left-0 bg-foreground"
              style={{ top: m.inputH, height: Math.max(1, m.height - m.inputH), width: "50%", opacity: 0.22 }}
            />
          </div>
        ),
      )}
      {/* Viewport indicator (mutated imperatively on scroll). */}
      <div
        ref={viewportRef}
        className="pointer-events-none absolute left-0 right-0 bg-signal/20 border-y border-signal/50"
        style={{ top: 0, height: 12 }}
      />
      {/* Live peek: portaled to body so this fixed overlay can never intercept the strip's pointer
          events (a fixed child inside overflow:hidden confused hit-testing in the webview). */}
      {createPortal(
        <div
          ref={peekWrapRef}
          className="pointer-events-none fixed z-[60] overflow-hidden rounded-md border border-border bg-background shadow-2xl opacity-0 transition-opacity duration-100"
          style={{ width: PEEK_W, height: PEEK_H, right: width + GAP, top: 0 }}
          inert
        >
          <div ref={peekCloneRef} className="absolute left-0 top-0" />
          <div
            data-peek-label
            className="absolute right-1 top-1 rounded bg-background/80 px-1 font-mono text-[10px] uppercase tracking-wider"
            style={{ display: "none" }}
          />
        </div>,
        document.body,
      )}
    </div>
  );
}
