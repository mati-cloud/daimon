import { useEffect, useRef, useState } from "react";
import { FolderIcon, FileIcon, ClockIcon } from "lucide-react";
import { applySuggestion, completeNative, currentToken, type Suggestion } from "@/lib/daimon/complete";
import { displayPath } from "@/lib/daimon/world";
import { sendRaw, onAltScreenChange, getAltScreen } from "@/lib/daimon/shell";
import { shell } from "@/lib/daimon/rpc";

function formatTs(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "yesterday";
  const diffDays = Math.floor((now.getTime() - ts) / 86400000);
  if (diffDays < 7) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}


function commonPrefix(values: string[]): string {
  let p = values[0] ?? "";
  for (const v of values) while (!v.startsWith(p)) p = p.slice(0, -1);
  return p;
}

/** Inline ghost text: what the top suggestion adds beyond the typed input. */
function ghostOf(top: Suggestion | undefined, token: string, input: string): string {
  if (!top) return "";
  // History items (replace="all"): ghost is the rest of the full command
  if (top.replace === "all" && top.value.toLowerCase().startsWith(input.toLowerCase()) && top.value.length > input.length)
    return top.value.slice(input.length);
  // Token-replace items: ghost is the rest of the current token
  return top.replace === "token" && token && top.value.toLowerCase().startsWith(token.toLowerCase())
    ? top.value.slice(token.length)
    : "";
}

/** Returns true if a line looks like a standalone command (plain binary name, or starts with /./~/). */
function looksLikeCommand(line: string): boolean {
  const first = line.trimStart().split(/\s/)[0] ?? "";
  if (!first) return false;
  // Env-var prefix like VAR=... cmd → still a command
  if (/^[A-Z_][A-Z0-9_]*=/.test(first)) return true;
  // Absolute/relative path
  if (first.startsWith("/") || first.startsWith("./") || first.startsWith("~/")) return true;
  // Plain word with no slash = bare binary name
  return !first.includes("/");
}

/**
 * If the input has multiple lines and the continuation lines don't look like
 * independent commands (e.g. they're bare path arguments), join everything
 * with spaces into one command. Otherwise return the input unchanged so the
 * submit handler can split it into separate blocks.
 */
function resolveMultiline(raw: string): string {
  const lines = raw.split("\n").filter((l) => l.trim());
  if (lines.length <= 1) return raw;
  // If every line after the first doesn't look like a command, join all as one
  const allContinuations = lines.slice(1).every((l) => !looksLikeCommand(l));
  if (allContinuations) return lines.join(" ");
  return raw;
}

export function Composer({
  cwd,
  ctx,
  history,
  historyTs = [],
  onSubmit,
  onDraftChange,
  initialValue = "",
  sessionId = "",
  disabled = false,
  streamingActive: _streamingActive = false,
  promptingForInput = false,
  secretInput = false,
}: {
  cwd: string[];
  ctx: string;
  history: string[];
  historyTs?: number[];
  /** `secret`: typed with a leading space — run it, but keep it out of history and saved blocks. */
  onSubmit: (cmd: string, secret?: boolean) => void;
  onDraftChange?: (v: string) => void;
  initialValue?: string;
  gitBranch?: string | null;
  gitDirty?: boolean;
  gitAhead?: number;
  gitBehind?: number;
  sessionId?: string;
  disabled?: boolean;
  streamingActive?: boolean;
  promptingForInput?: boolean;
  /** The running command is asking for a password/passphrase — mask what's typed. */
  secretInput?: boolean;
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const activeItemRef = useRef<HTMLLIElement>(null);
  const valueRef = useRef(initialValue);
  const [value, setValue] = useState(initialValue);
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(false);
  const dismissed = useRef(false);
  const justAccepted = useRef(false);
  const histNavPrefix = useRef<string | null>(null); // frozen prefix for history navigation
  const [histIndex, setHistIndex] = useState<number | null>(null);
  const [items, setItems] = useState<Suggestion[]>([]);
  const [token, setToken] = useState("");
  const completeDebounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  const completePromise = useRef<Promise<{ items: Suggestion[]; token: string }> | null>(null);

  const setInputValue = (v: string) => {
    valueRef.current = v;
    setValue(v);
    onDraftChange?.(v);
    if (inputRef.current) {
      inputRef.current.value = v;
      const end = v.length;
      inputRef.current.setSelectionRange(end, end);
      autoResize();
    }
  };

  const autoResize = () => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const MAX_H = 24 * 6; // 6 lines × 24px line-height
    el.style.height = Math.min(el.scrollHeight, MAX_H) + "px";
    el.style.overflowY = el.scrollHeight > MAX_H ? "auto" : "hidden";
  };

  useEffect(() => {
    setItems([]);
    setToken("");
    if (!justAccepted.current) dismissed.current = false;
    justAccepted.current = false;
    if (completeDebounce.current) clearTimeout(completeDebounce.current);
    // stdin mode: no completions (and never ship a typed password to the completer)
    if (!value.trim() || disabled) { completePromise.current = null; return; }
    const cwdStr = "/" + cwd.join("/");
    const p = completeNative(value, cwdStr, history, historyTs, sessionId || undefined);
    completePromise.current = p;
    completeDebounce.current = setTimeout(async () => {
      const result = await p;
      if (completePromise.current === p) { setItems(result.items); setToken(result.token); }
    }, 60);
    return () => { if (completeDebounce.current) clearTimeout(completeDebounce.current); };
  }, [value, cwd, history, disabled]);

  useEffect(() => {
    activeItemRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [active]);

  const visible = open && items.length >= 2;
  const top = items[Math.min(active, items.length - 1)];
  // Inline ghost: the rest of the top suggestion (history full-line or token extension).
  const specGhost = ghostOf(top, token, value);

  // History ghost fallback: only when complete.ts found nothing at all
  const hasNativeItems = items.some(i => i.kind !== "history");
  const historyGhost = !specGhost && !hasNativeItems && items.length === 0 && value.trim().length > 0
    ? (() => {
        const lower = value.toLowerCase();
        for (let i = history.length - 1; i >= 0; i--) {
          const h = history[i]!;
          if (h.toLowerCase().startsWith(lower) && h.length > value.length) return h.slice(value.length);
        }
        return "";
      })()
    : "";

  const ghost = specGhost || historyGhost;

  useEffect(() => {
    setActive(0);
    if (items.length === 0) { setOpen(false); }
    // Auto-open only for non-filesystem completions (flags, subcommands, commands)
    // When all items are history, require trailing space — prevents dropdown on a fully-typed command with no new argument started
    else if (!dismissed.current && items.length >= 2 && items.every(i => i.kind !== "file" && i.kind !== "dir")) {
      const allHistory = items.every(i => i.kind === "history");
      if (!allHistory || value.endsWith(" ")) setOpen(true);
    }
  }, [items]);

  const [interactive, setInteractive] = useState(false);

  useEffect(() => {
    setInteractive(getAltScreen(sessionId));
    return onAltScreenChange(sessionId, setInteractive);
  }, [sessionId]);
  useEffect(() => { if (interactive) inputRef.current?.blur(); }, [interactive]);

  // On mount (e.g. tab switched back): grow to fit the restored draft and put the cursor at end.
  useEffect(() => {
    autoResize();
    if (initialValue && inputRef.current) {
      const len = initialValue.length;
      inputRef.current.setSelectionRange(len, len);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const focus = (e: KeyboardEvent) => {
      if (e.key !== "/" || interactive || e.defaultPrevented) return;
      const el = inputRef.current;
      if (!el || document.activeElement === el) return;
      // Don't steal "/" from another text field (e.g. a pager's search input).
      const ae = document.activeElement as HTMLElement | null;
      if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable)) return;
      // Hidden (pager/TUI open in this pane) or in the unfocused split pane.
      if (el.offsetParent === null) return;
      if ((el.closest("[data-pane]") as HTMLElement | null)?.dataset["paneFocused"] === "false") return;
      e.preventDefault();
      el.focus();
    };
    const focusFromEvent = (e: Event) => {
      const sid = (e as CustomEvent).detail?.sessionId;
      if (sid && sid !== sessionId) return;
      // Don't steal focus from an inline TUI terminal (non-altscreen full-screen program).
      const inlineTui = document.querySelector(`[data-pane="${sessionId}"] [data-tui] textarea, [data-pane-focused="true"] [data-tui] textarea`);
      if (!interactive && !inlineTui) inputRef.current?.focus();
    };
    const prefillFromEvent = (e: Event) => {
      const { sessionId: sid, text } = (e as CustomEvent).detail ?? {};
      if (sid && sid !== sessionId) return;
      if (!interactive && typeof text === "string") {
        setValue(text);
        valueRef.current = text;
        setTimeout(() => {
          inputRef.current?.focus();
          inputRef.current?.setSelectionRange(text.length, text.length);
        }, 0);
      }
    };
    window.addEventListener("keydown", focus);
    window.addEventListener("focus-composer", focusFromEvent);
    window.addEventListener("prefill-composer", prefillFromEvent);
    return () => {
      window.removeEventListener("keydown", focus);
      window.removeEventListener("focus-composer", focusFromEvent);
      window.removeEventListener("prefill-composer", prefillFromEvent);
    };
  }, [interactive]);

  const accept = (i = active, fromItems?: Suggestion[], withToken?: string): string => {
    const src = fromItems ?? items;
    const s = src[Math.min(i, src.length - 1)];
    if (!s) return valueRef.current;
    const tok = withToken ?? token;
    const next = applySuggestion(valueRef.current, tok, s.value, s);
    const trailing = (s.kind === "file" || s.kind === "dir") && s.value.endsWith("/") ? next : next + " ";
    const final = s.replace === "all" ? next + " " : trailing;
    // Suppress the re-completion that fires immediately after Tab acceptance
    dismissed.current = true;
    justAccepted.current = true;
    setInputValue(final);
    setOpen(false);
    return final;
  };

  const acceptGhost = async () => {
    // If dropdown visible, Tab accepts highlighted item
    if (visible) { accept(); return; }
    // If no items yet but completion in-flight, wait for it
    let current = items;
    let resolvedToken = token;
    if (current.length === 0 && completePromise.current) {
      const result = await completePromise.current;
      // After async wait, check the input hasn't changed — stale result causes "cd proprojects/" duplication
      if (result && result.token === currentToken(valueRef.current)) {
        current = result.items; resolvedToken = result.token; setItems(result.items); setToken(result.token);
      } else {
        // Input changed while waiting; completions are for a different buffer — bail out
        return;
      }
    }
    // Compute ghost inline from current (state may not have updated yet)
    const currentTop = current[0];
    const currentGhost = ghostOf(currentTop, resolvedToken, valueRef.current);
    // Paths with several matches complete like a shell: the part they share, then the list.
    const isPath = currentTop?.kind === "file" || currentTop?.kind === "dir";
    if (current.length === 1 || (current.length > 0 && currentGhost && !isPath)) {
      // Shell-like: unique match completes + trailing slash, dropdown stays closed.
      // Second Tab on the drilled-in buffer re-completes and opens the listing.
      accept(0, current, resolvedToken);
      return;
    }
    if (current.length > 1 && isPath) {
      const common = commonPrefix(current.map((i) => i.value));
      if (common.length > resolvedToken.length && !/[\s'"\\]/.test(common)) {
        setInputValue(valueRef.current.slice(0, valueRef.current.length - resolvedToken.length) + common);
        return;
      }
    }
    // Several path matches, no shared prefix left to extend. If the user has typed a partial
    // name (non-empty basename) and a ghost of the top match is shown, Tab takes it (like →).
    // Just drilled into a dir (empty basename) → open the list to pick instead.
    const typedBasename = resolvedToken.slice(resolvedToken.lastIndexOf("/") + 1);
    if (current.length > 1 && isPath && currentGhost && typedBasename) { accept(0, current, resolvedToken); return; }
    if (current.length > 1) { dismissed.current = false; setOpen(true); return; }
    if (historyGhost) { setInputValue(valueRef.current + historyGhost); setOpen(false); return; }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (interactive) return;
    // Home / End (Fn+←/→ on a Mac, which would otherwise only scroll): very start / end of
    // the command; with Shift, select up to there.
    if ((e.key === "Home" || e.key === "End") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      const el = e.currentTarget;
      const to = e.key === "Home" ? 0 : el.value.length;
      if (!e.shiftKey) el.setSelectionRange(to, to);
      else {
        // Extend from the end the selection was anchored at.
        const anchor = el.selectionDirection === "backward" ? el.selectionEnd : el.selectionStart;
        el.setSelectionRange(Math.min(anchor, to), Math.max(anchor, to), to < anchor ? "backward" : "forward");
      }
      return;
    }
    // disabled = command running (stdin mode) — allow input but skip completions/history
    if (disabled) {
      if (e.ctrlKey && e.key === "c") {
        e.preventDefault();
        e.stopPropagation();
        e.nativeEvent.stopImmediatePropagation();
        onSubmit("\x03");
        setInputValue("");
        return;
      }
      // Ctrl+D on an empty line = EOF (cat, python REPL, `read` loops)
      if (e.ctrlKey && e.key === "d" && !(inputRef.current?.value ?? "")) {
        e.preventDefault();
        onSubmit("\x04");
        return;
      }
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        const val = inputRef.current?.value ?? "";
        onSubmit(val);
        setInputValue("");
      }
      return;
    }

    if (e.key === "Tab") {
      e.preventDefault();
      acceptGhost();
      return;
    }

    if (e.key === "ArrowRight") {
      // Accept ghost only when cursor is at end of input
      const el = inputRef.current;
      if (ghost && el && el.selectionStart === value.length && el.selectionEnd === value.length) {
        e.preventDefault();
        // → takes exactly the ghost shown (Tab may complete only a shared prefix).
        if (specGhost) { accept(0); return; }
        acceptGhost();
        return;
      }
    }

    if (e.key === "Escape") {
      dismissed.current = true;
      setOpen(false);
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key === "a") {
      e.stopPropagation();
      inputRef.current?.select();
      return;
    }

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
      const dir = e.key === "ArrowDown" ? 1 : -1;
      if (visible) {
        e.preventDefault();
        setActive((a) => (a + dir + items.length) % items.length);
        return;
      }
      // In multiline input, only navigate history when at the first/last line boundary
      if (value.includes("\n")) {
        const el = inputRef.current;
        if (el) {
          const pos = el.selectionStart ?? 0;
          const text = el.value;
          if (dir === -1) {
            // ArrowUp: only history if cursor is on the first line
            const firstNewline = text.indexOf("\n");
            if (firstNewline !== -1 && pos > firstNewline) return;
          } else {
            // ArrowDown: only history if cursor is on the last line
            const lastNewline = text.lastIndexOf("\n");
            if (lastNewline !== -1 && pos <= lastNewline) return;
          }
        }
      }
      if (history.length) {
        e.preventDefault();
        // Freeze the prefix when navigation starts; reuse it on subsequent arrow presses
        if (histIndex === null) histNavPrefix.current = valueRef.current;
        const prefix = histNavPrefix.current ?? "";
        const filtered = prefix.trim()
          ? history.filter((h) => h.toLowerCase().startsWith(prefix.toLowerCase()) && h !== prefix)
          : history;
        if (!filtered.length) return;
        const i =
          histIndex === null
            ? dir === -1 ? filtered.length - 1 : null
            : Math.min(filtered.length, Math.max(0, histIndex + dir));
        if (i === null || i >= filtered.length) {
          setHistIndex(null);
          histNavPrefix.current = null;
          if (!prefix.trim()) setInputValue("");
          else setInputValue(prefix);
        } else {
          setHistIndex(i);
          setInputValue(filtered[i] ?? "");
        }
      }
      return;
    }

    if (e.key === "Enter") {
      // Shift+Enter = newline in textarea
      if (e.shiftKey) return;
      if (visible) {
        e.preventDefault();
        const final = accept();
        const cmd = final.trim();
        if (cmd) { onSubmit(cmd, final.startsWith(" ")); setInputValue(""); setHistIndex(null); }
        return;
      }
      e.preventDefault();
      const raw = inputRef.current?.value ?? "";
      const resolved = resolveMultiline(raw);
      const cmd = resolved.trim();
      if (!cmd) return;
      onSubmit(cmd, resolved.startsWith(" "));
      setInputValue("");
      setHistIndex(null);
      setOpen(false);
    }
  };

  if (interactive) return null;

  return (
    <div className="relative">
      {visible && (
        <div className="absolute bottom-[calc(100%+0.5rem)] left-0 w-full max-w-md overflow-hidden rounded-xl border border-border bg-card shadow-[0_18px_50px_-24px_oklch(0.2_0.02_265_/_0.35)]">
          <ul className="max-h-64 overflow-y-auto py-1">
            {items.map((s, i) => (
              <li key={`${s.kind}:${s.value}:${i}`} ref={i === active ? activeItemRef : null}>
                <button
                  onMouseDown={(e) => { e.preventDefault(); accept(i); }}
                  onMouseEnter={() => setActive(i)}
                  className={`flex w-full items-baseline justify-between gap-6 px-3.5 py-1.5 text-left ${i === active ? "bg-accent" : ""}`}
                >
                  <span className="truncate font-mono text-[13px] text-foreground">{s.label}</span>
                  {s.kind === "file"
                    ? <FileIcon className="size-3.5 shrink-0 text-muted-foreground/60" />
                    : s.kind === "dir"
                    ? <FolderIcon className="size-3.5 shrink-0 text-muted-foreground/60" />
                    : s.kind === "history"
                    ? <span className="flex items-center gap-1 shrink-0 text-[10px] text-muted-foreground/50"><ClockIcon className="size-3 shrink-0" />{s.ts ? formatTs(s.ts) : ""}</span>
                    : <span className="truncate font-sans text-[11px] text-muted-foreground">{s.hint}</span>
                  }
                </button>
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-3 border-t border-border px-3.5 py-1.5 font-mono text-[10px] text-muted-foreground">
            <span>tab accept</span>
            <span>↑↓ move</span>
            <span>esc dismiss</span>
          </div>
        </div>
      )}

      {/* Borderless full-area composer */}
        <div
        className="flex items-start gap-3 px-1 py-2"
        onClick={() => { if (!interactive) inputRef.current?.focus(); }}
      >
        {interactive
          ? <span className="flex items-center gap-1.5 font-mono text-[11px] text-signal pt-0.5">
              <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-signal" />
              interactive — keys forwarded to terminal
            </span>
          : <span className="font-mono text-[13px] text-muted-foreground/60 pt-0.5 shrink-0 select-none">{displayPath(cwd)}</span>
        }
        <span className="font-mono text-[13px] text-signal pt-0.5 shrink-0 select-none">›</span>
        <div className="relative flex-1 min-w-0">
          {ghost && !disabled && (
            <div className="pointer-events-none absolute top-0 left-0 right-0 font-mono text-[14px] leading-6 whitespace-pre-wrap break-words">
              <span className="invisible">{value}</span>
              <span className="text-muted-foreground/45">{ghost}</span>
            </div>
          )}
          {/* Spaces are invisible in a mono textarea: mirror the buffer behind it, painting each
              space as a faint middot (other chars transparent, so widths line up) so you can see
              exactly where the blanks are. Off while masking a secret. */}
          {!disabled && !secretInput && value.includes(" ") && (
            <div className="pointer-events-none absolute top-0 left-0 right-0 font-mono text-[14px] leading-6 whitespace-pre-wrap break-words" aria-hidden>
              {value.split("").map((ch, i) =>
                ch === " "
                  ? <span key={i} className="text-muted-foreground/30">·</span>
                  : <span key={i} className="text-transparent">{ch}</span>
              )}
            </div>
          )}
          <textarea
            ref={inputRef}
            data-composer=""
            rows={1}
            defaultValue={initialValue}
            onChange={(e) => {
              valueRef.current = e.target.value;
              setValue(e.target.value);
              // stdin text (possibly a password) is never kept as a session draft
              if (!disabled) onDraftChange?.(e.target.value);
              setHistIndex(null);
              histNavPrefix.current = null;
              autoResize();
            }}
            onKeyDown={onKeyDown}
            onBlur={() => setOpen(false)}
            disabled={interactive}
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            aria-label={`Command in ${ctx}`}
            placeholder={
              !disabled ? "Run a command"
              : secretInput ? "password (hidden), Enter to send"
              : promptingForInput ? "answer, Enter to send"
              : "running… type to send input, Ctrl+C to interrupt"
            }
            className={`relative w-full resize-none bg-transparent font-mono text-[14px] leading-6 text-foreground [caret-color:var(--color-foreground)] outline-none placeholder:text-muted-foreground/40 ${secretInput ? "[-webkit-text-security:disc]" : ""}`}
            style={{ height: "1.5rem", overflowY: "hidden", minHeight: "1.5rem" }}
          />
          {!disabled && value.includes("\n") && (
            <div className="pointer-events-none mt-0.5 flex gap-2 font-mono text-[10px] text-muted-foreground/40 select-none">
              <span><kbd className="text-muted-foreground/60">⏎</kbd> run</span>
              <span><kbd className="text-muted-foreground/60">⇧⏎</kbd> newline</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
