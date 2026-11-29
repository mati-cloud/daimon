import { GitBranchIcon } from "lucide-react";
import { createPortal } from "react-dom";
import type { Block } from "@/lib/daimon/shell";
import { CommandIcon } from "./CommandIcon";

/** Strip HTML tags + decode the few entities the ansi renderer emits, for a plain-text preview. */
function stripHtml(s: string): string {
  return s
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/** Flatten a block's parsed output to plain text lines for the compact preview. */
function previewLines(block: Block | undefined, max = 40): string[] {
  if (!block) return [];
  const lines: string[] = [];
  for (const o of block.out) {
    if (lines.length >= max) break;
    switch (o.kind) {
      case "lines":
        lines.push(...o.lines);
        break;
      case "ansi":
        // o.lines are HTML (<span style=…>); render as plain text in the preview.
        if (o.lines) lines.push(...o.lines.map(stripHtml));
        break;
      case "pretty":
        lines.push(...o.text.split("\n"));
        break;
      case "gitdiff":
        lines.push(...o.raw.split("\n"));
        break;
      case "table":
        lines.push(o.head.join("  "), ...o.rows.map((r) => r.join("  ")));
        break;
      case "pairs":
        lines.push(...o.pairs.map(([k, v]) => `${k}: ${v}`));
        break;
      case "files":
        lines.push(...o.items.map((i) => i.name + (i.dir ? "/" : "")));
        break;
      default:
        lines.push(`[${o.kind}]`);
        break;
    }
  }
  return lines.slice(0, max);
}

/**
 * Hover/keybind preview of a tab: icon, label, cwd, git branch, the last (or running) command
 * with its exit status, and a scrollable snapshot of its output. Rendered in a body portal with
 * fixed positioning so it escapes the sidebar's `overflow-hidden`; `anchor` is the row's rect.
 */
export function TabPreview({
  label,
  cwd,
  gitBranch,
  lastBlock,
  running,
  open,
  anchor,
}: {
  label: string;
  cwd: string;
  gitBranch?: string | null | undefined;
  lastBlock: Block | undefined;
  running: boolean;
  /** Whether the card is shown (hover or keybind-pinned). */
  open: boolean;
  /** The sidebar row's bounding rect, to position the card beside it. */
  anchor: DOMRect | null;
}) {
  if (!open || !anchor) return null;
  const cmd = lastBlock?.input;
  const code = lastBlock?.code ?? 0;
  const lines = previewLines(lastBlock);
  // Beside the row, clamped into the viewport vertically.
  const left = anchor.right + 8;
  const top = Math.min(anchor.top, window.innerHeight - 340);
  return createPortal(
    <div
      className="fixed z-[100] w-[360px] rounded-lg border border-border bg-popover shadow-xl overflow-hidden"
      style={{ left, top: Math.max(8, top) }}
      data-tab-preview
    >
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border/60">
        <span className="shrink-0 flex items-center justify-center size-5 rounded bg-foreground/10">
          <CommandIcon cmd={cmd} fallback=">_" />
        </span>
        <span className="font-mono text-[12px] text-foreground truncate flex-1">{label}</span>
        {gitBranch && (
          <span className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground shrink-0">
            <GitBranchIcon className="size-3" />
            {gitBranch}
          </span>
        )}
      </div>
      <div className="px-3 py-1.5 font-mono text-[10px] text-muted-foreground/70 truncate border-b border-border/40">
        {cwd}
      </div>
      {cmd && (
        <div className="flex items-center gap-2 px-3 py-1.5 font-mono text-[11px] border-b border-border/40">
          <span className="text-muted-foreground/50">$</span>
          <span className="truncate flex-1 text-foreground/80">{cmd}</span>
          <span
            className={`shrink-0 ${running ? "text-signal" : code === 0 ? "text-muted-foreground/50" : "text-alarm"}`}
          >
            {running ? "running" : `exit ${code}`}
          </span>
        </div>
      )}
      {lines.length > 0 && (
        <pre className="max-h-64 overflow-y-auto px-3 py-2 font-mono text-[10px] leading-[1.4] text-foreground/70 whitespace-pre-wrap break-all">
          {lines.join("\n")}
        </pre>
      )}
    </div>,
    document.body,
  );
}
