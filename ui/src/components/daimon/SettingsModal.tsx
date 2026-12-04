import {
  BellIcon,
  InfoIcon,
  KeyboardIcon,
  MapIcon,
  PaletteIcon,
  PuzzleIcon,
  SearchIcon,
  TerminalIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  GLASS_DEFAULT,
  GLASS_MIN_OPACITY,
  type Glass,
  loadGlass,
  nativeBlurLabel,
  nativeBlurMode,
  saveGlass,
} from "@/lib/daimon/appearance";
import { setKeyLock } from "@/lib/daimon/keyLock";
import {
  getShortcuts,
  hasAnyConflict,
  type ResolvedShortcut,
  setOverride,
  subscribeKeymaps,
} from "@/lib/daimon/keymaps";
import { useSettingsPanels } from "@/lib/daimon/plugins";
import { Keys } from "./Kbd";

/** The Linux app's window is opaque (see app/src/bun/index.ts): Electrobun delivers no
 *  keyboard input to a see-through CEF window there. DAIMON_TRANSPARENT=1 opts in. */
/** A function, read at render: this module is imported before main.tsx marks <html>
 *  `native-transparent` (imports run first), so a constant would always say opaque. */
const linuxOpaque = () =>
  /Linux/.test(navigator.platform) &&
  !document.documentElement.classList.contains("native-transparent");
const LINUX_OPAQUE_WHY =
  "Opacity needs a see-through window. On Linux the app's engine (Electrobun / CEF) doesn't deliver keyboard input to see-through windows yet, so the window stays opaque until that is fixed.";
const IS_LINUX = /Linux/.test(navigator.platform);
const LINUX_BLUR_WHY =
  "Blur behind the window is done by the desktop's compositor. On Linux they offer at most on/off with one global strength for all windows (KDE Plasma), or nothing (GNOME) — no per-app blur radius as on Windows and macOS.";

import { setLinkPreviewsEnabled, useLinkPreviewsEnabled } from "@/lib/daimon/linkPreview";
import { setAutoRedact, useAutoRedact } from "@/lib/daimon/redactMode";
import { usePresence } from "@/lib/daimon/presence";
import { shell } from "@/lib/daimon/rpc";

type Theme = "light" | "dracula";

type Props = {
  open: boolean;
  onClose: () => void;
  theme: Theme;
  onTheme: (t: Theme) => void;
  fontSize: number;
  onFontSize: (n: number) => void;
  showBadges: boolean;
  onShowBadges: (v: boolean) => void;
  showPowerline: boolean;
  onShowPowerline: (v: boolean) => void;
  hideKeys: boolean;
  onHideKeys: (v: boolean) => void;
  minimapEnabled: boolean;
  onMinimapEnabled: (v: boolean) => void;
  tabPreviewKeybindEnabled: boolean;
  onTabPreviewKeybindEnabled: (v: boolean) => void;
};

const CATEGORIES = [
  { id: "appearance", label: "Appearance", Icon: PaletteIcon },
  { id: "terminal", label: "Terminal", Icon: TerminalIcon },
  { id: "notif", label: "Notifications", Icon: BellIcon },
  { id: "shortcuts", label: "Shortcuts", Icon: KeyboardIcon },
  { id: "keymaps", label: "Keymaps", Icon: MapIcon },
  { id: "plugins", label: "Plugins", Icon: PuzzleIcon },
  { id: "about", label: "About", Icon: InfoIcon },
] as const;

type CategoryId = (typeof CATEGORIES)[number]["id"];

const SHORTCUTS_LIST = [
  { key: "Tab", label: "Complete" },
  { key: "↑ ↓", label: "History" },
  { key: "⌘K", label: "Keyboard shortcuts" },
  { key: "⌘F", label: "Search" },
  { key: "⌘T", label: "New session" },
  { key: "⌘D", label: "Split pane" },
  { key: "⌘B", label: "Sidebar" },
  { key: "⌘P", label: "Commands" },
  { key: "⌘,", label: "Settings" },
];

type RowProps = { label: string; children: React.ReactNode };
function Row({ label, children }: RowProps) {
  return (
    <div className="flex items-center justify-between px-4 py-2.5 border-b border-border/30">
      <span className="font-sans text-sm text-foreground/90">{label}</span>
      {children}
    </div>
  );
}

function Toggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      onClick={() => onChange(!value)}
      className={`relative inline-flex h-5 w-9 items-center rounded-full transition-colors ${value ? "bg-signal" : "bg-muted"}`}
      aria-checked={value}
      role="switch"
    >
      <span
        className={`inline-block size-3.5 rounded-full bg-white shadow transition-transform ${value ? "translate-x-4" : "translate-x-0.5"}`}
      />
    </button>
  );
}

/** Convert a KeyboardEvent into a human-readable combo string like "⌘⇧ F". */
function eventToCombo(e: KeyboardEvent): string {
  const parts: string[] = [];
  if (e.metaKey) parts.push("⌘");
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("⇧");
  const k = e.key;
  // Ignore pure modifier presses
  if (["Meta", "Control", "Alt", "Shift"].includes(k)) return parts.join("") || "";
  const display: Record<string, string> = {
    " ": "Space",
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
    Enter: "Enter",
    Escape: "Esc",
    Tab: "Tab",
    Backspace: "⌫",
    Delete: "Del",
  };
  parts.push(display[k] ?? (k.length === 1 ? k.toUpperCase() : k));
  return parts.join(e.metaKey || e.ctrlKey || e.altKey ? " " : "");
}

function KeyCapture({
  shortcutDesc,
  initial,
  onConfirm,
  onCancel,
}: {
  shortcutDesc: string;
  initial: string;
  onConfirm: (combo: string) => void;
  onCancel: () => void;
}) {
  const [combo, setCombo] = useState("");
  const [phase, setPhase] = useState<"waiting" | "captured">("waiting");
  const [osWarning, setOsWarning] = useState(false);
  const divRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    divRef.current?.focus();
  }, []);
  useEffect(() => {
    setKeyLock(true);
    return () => setKeyLock(false);
  }, []);

  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Escape cancels — don't let the modal's own Escape handler close the modal.
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        onCancelRef.current();
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      const c = eventToCombo(e);
      if (!c) return;
      // Warn about combos the OS intercepts before the browser sees them.
      // These arrive only when the OS happens to pass them through (rare/partial).
      const osIntercepted =
        /^(⌘ Space|⌘ ⇧ Space|⌘ Tab|⌘ ⇧ Tab|⌘ H|⌘ M|⌘ W|⌘ Q|Ctrl ↑|Ctrl ↓|Ctrl ←|Ctrl →|Ctrl Space|⌘ F3)$/.test(
          c,
        );
      setOsWarning(osIntercepted);
      setCombo(c);
      setPhase("captured");
    };
    // document capture fires before window capture — beats all other listeners.
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <div
      ref={divRef}
      tabIndex={0}
      data-key-lock-allow=""
      className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-5 bg-background/90 backdrop-blur-lg rounded-[inherit] outline-none"
      onClick={(e) => e.stopPropagation()}
    >
      {/* Subtle glow behind content */}
      <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
        <div className="w-48 h-48 rounded-full bg-signal/5 blur-3xl" />
      </div>

      <div className="relative flex flex-col items-center gap-1 text-center z-10">
        <span className="font-mono text-[10px] uppercase tracking-[0.25em] text-signal/50">
          Rebinding
        </span>
        <span className="font-sans text-[17px] font-semibold text-foreground">{shortcutDesc}</span>
        {initial && (
          <span className="font-mono text-[10px] text-muted-foreground/35">
            was <span className="text-muted-foreground/50">{initial}</span>
          </span>
        )}
      </div>

      {/* Key display */}
      <div className="relative flex flex-col items-center justify-center gap-2.5 z-10 min-h-[5.5rem]">
        {phase === "waiting" ? (
          <>
            <div className="relative flex items-center justify-center w-10 h-10">
              <div
                className="absolute inset-0 rounded-full border border-signal/20 animate-ping"
                style={{ animationDuration: "1.8s" }}
              />
              <div className="absolute inset-0 rounded-full border border-signal/15" />
              <svg
                className="w-4 h-4 text-signal/35"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
              >
                <rect x="2" y="6" width="20" height="12" rx="2.5" />
                <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M6 14h12" />
              </svg>
            </div>
            <span className="font-mono text-[11px] text-muted-foreground/35">
              press your key combination
            </span>
          </>
        ) : (
          <>
            <div className="flex items-center gap-2">
              {combo.split(" ").map((k, i) => (
                <span key={i} className="flex items-center gap-2">
                  {i > 0 && (
                    <span className="font-mono text-[11px] text-muted-foreground/30">+</span>
                  )}
                  <kbd className="inline-flex items-center justify-center rounded-xl border border-signal/50 bg-signal/10 shadow-[0_0_20px_-6px_var(--color-signal),inset_0_1px_0_oklch(1_0_0_/_0.06)] px-4 py-2.5 font-mono text-[22px] font-semibold text-signal min-w-[3.25rem] leading-none">
                    {k}
                  </kbd>
                </span>
              ))}
            </div>
            <span className="font-mono text-[10px] text-muted-foreground/35">
              press again to change
            </span>
          </>
        )}
      </div>

      {/* Actions */}
      {osWarning && (
        <div className="relative z-10 flex items-start gap-2 max-w-[18rem] rounded-lg border border-amber-500/30 bg-amber-500/8 px-3 py-2">
          <span className="font-mono text-[10px] text-amber-400/80 leading-snug">
            This combo may be intercepted by the OS before daimon can receive it.
          </span>
        </div>
      )}
      {/* Actions */}
      <div className="relative flex items-center gap-2 z-10">
        <button
          onClick={onCancel}
          className="rounded-lg border border-border/50 px-5 py-1.5 font-mono text-[11px] text-muted-foreground/70 hover:text-foreground hover:border-border transition-colors"
        >
          Cancel
        </button>
        <button
          disabled={phase !== "captured"}
          onClick={() => phase === "captured" && onConfirm(combo)}
          className={`rounded-lg px-5 py-1.5 font-mono text-[11px] font-medium transition-all ${
            phase === "captured"
              ? "bg-signal text-background hover:brightness-110 shadow-[0_0_18px_-5px_var(--color-signal)]"
              : "bg-signal/8 text-signal/20 cursor-not-allowed border border-signal/10"
          }`}
        >
          Confirm
        </button>
      </div>
    </div>
  );
}

function KeymapsPanel({
  onStartCapture,
}: {
  onStartCapture: (s: { id: string; desc: string; current: string }) => void;
}) {
  const [shortcuts, setShortcuts] = useState<ResolvedShortcut[]>(() => getShortcuts());

  useEffect(() => subscribeKeymaps(() => setShortcuts(getShortcuts())), []);

  const anyConflict = shortcuts.some((s) => s.conflict);
  const conflicting = shortcuts.filter((s) => s.conflict);
  const categories = Array.from(new Set(shortcuts.map((s) => s.category)));

  return (
    <div>
      {anyConflict && (
        <div className="mx-4 mt-3 mb-1 flex flex-col gap-1.5 rounded-md border border-alarm/40 bg-alarm/8 px-3 py-2.5">
          <span className="font-mono text-[13px] font-semibold text-alarm leading-snug">
            Shortcut conflict — key-bindings are blocked until it is resolved
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {conflicting.map((s) => (
              <button
                key={s.id}
                onClick={() =>
                  onStartCapture({ id: s.id, desc: s.description, current: s.effectiveCombo })
                }
                title={`Remap "${s.description}"`}
                className="rounded border border-alarm/50 bg-alarm/10 px-2 py-1 font-mono text-[12px] text-alarm hover:border-alarm hover:bg-alarm/20 transition-colors"
              >
                {s.description} <span className="opacity-70">({s.effectiveCombo})</span>
              </button>
            ))}
          </div>
        </div>
      )}
      {categories.map((cat) => (
        <div key={cat}>
          <div className="px-4 pt-4 pb-1 font-mono text-[11px] text-muted-foreground/60 uppercase tracking-widest">
            {cat}
          </div>
          {shortcuts
            .filter((s) => s.category === cat)
            .map((s) => (
              <div
                key={s.id}
                className={`flex items-center justify-between px-4 py-2 border-b border-border/30 ${s.conflict ? "bg-alarm/5" : ""}`}
              >
                <div className="flex flex-col min-w-0 mr-3">
                  <span className="font-sans text-base text-foreground/90">{s.description}</span>
                  {s.source === "plugin" && s.pluginName && (
                    <span className="font-mono text-[11px] text-muted-foreground/50">
                      plugin: {s.pluginName}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {s.conflict && (
                    <span className="font-mono text-[11px] text-alarm bg-alarm/10 px-1.5 py-0.5 rounded">
                      conflict
                    </span>
                  )}
                  {s.overridden && (
                    <button
                      onClick={() => {
                        setOverride(s.id, "");
                        setShortcuts(getShortcuts());
                      }}
                      className="font-mono text-[11px] text-muted-foreground/50 hover:text-foreground"
                      title="Reset to default"
                    >
                      reset
                    </button>
                  )}
                  <button
                    onClick={() =>
                      onStartCapture({ id: s.id, desc: s.description, current: s.effectiveCombo })
                    }
                    title="Click to remap"
                    className={`rounded border px-2 py-0.5 font-mono text-[14px] transition-colors hover:border-signal/60 ${s.conflict ? "border-alarm/60 bg-alarm/5 text-alarm" : s.overridden ? "border-signal/40 text-signal" : "border-border text-foreground/80"}`}
                  >
                    {s.effectiveCombo || (
                      <span className="text-muted-foreground/40 italic">none</span>
                    )}
                  </button>
                </div>
              </div>
            ))}
        </div>
      ))}
    </div>
  );
}

export function SettingsModal({
  open,
  onClose,
  theme,
  onTheme,
  fontSize,
  onFontSize,
  showBadges,
  onShowBadges,
  showPowerline,
  onShowPowerline,
  hideKeys,
  onHideKeys,
  minimapEnabled,
  onMinimapEnabled,
  tabPreviewKeybindEnabled,
  onTabPreviewKeybindEnabled,
}: Props) {
  const shown = usePresence(open); // stays mounted while it animates out
  const [category, setCategory] = useState<CategoryId>("appearance");
  const [search, setSearch] = useState("");
  const [keymapCapturing, setKeymapCapturing] = useState<{
    id: string;
    desc: string;
    current: string;
  } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const pluginPanels = useSettingsPanels();

  // Pref state (loaded once on open)
  const [fontFamily, setFontFamily] = useState("JetBrains Mono");
  const [scrollback, setScrollback] = useState(10000);
  const [bell, setBell] = useState(false);
  const [notifEnabled, setNotifEnabled] = useState(false);
  const [notifThreshold, setNotifThreshold] = useState(10);
  const linkPreviews = useLinkPreviewsEnabled();
  const autoRedact = useAutoRedact();
  const [glass, setGlassState] = useState<Glass>(loadGlass);
  const setGlass = (patch: Partial<Glass>) =>
    setGlassState((g) => {
      const n = { ...g, ...patch };
      saveGlass(n);
      return n;
    });

  useEffect(() => {
    (
      window as unknown as { __electrobunSendToHost?: (m: unknown) => void }
    ).__electrobunSendToHost?.({ type: "keymap-lock", on: keymapCapturing !== null });
  }, [keymapCapturing]);

  useEffect(() => {
    if (!open) return;
    setSearch("");
    setTimeout(() => searchRef.current?.focus(), 50);
    // Load prefs
    Promise.all([
      shell.prefGet("font-family"),
      shell.prefGet("scrollback-limit"),
      shell.prefGet("bell"),
      shell.prefGet("notif-enabled"),
      shell.prefGet("notif-threshold"),
    ])
      .then(([ff, sb, bl, ne, nt]) => {
        if (ff) setFontFamily(ff);
        if (sb) setScrollback(parseInt(sb, 10) || 10000);
        if (bl) setBell(bl === "1");
        if (ne) setNotifEnabled(ne === "1");
        if (nt) setNotifThreshold(parseInt(nt, 10) || 10);
      })
      .catch(() => {});
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (!keymapCapturing) onClose();
        return;
      }
      if (e.key === "/" && document.activeElement !== searchRef.current) {
        e.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const idx = CATEGORIES.findIndex((c) => c.id === category);
        const next =
          e.key === "ArrowLeft" ? Math.max(0, idx - 1) : Math.min(CATEGORIES.length - 1, idx + 1);
        setCategory(CATEGORIES[next]!.id);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open, onClose, category]);

  if (!shown) return null;

  const q = search.toLowerCase();

  type SettingRow = { category: CategoryId; label: string; node: React.ReactNode };

  const allRows: SettingRow[] = [
    // Appearance
    {
      category: "appearance",
      label: "Font Size",
      node: (
        <div className="flex items-center gap-2">
          <span className="font-mono text-xs text-muted-foreground w-6 text-right">{fontSize}</span>
          <input
            type="range"
            min={10}
            max={20}
            value={fontSize}
            onChange={(e) => onFontSize(parseInt(e.target.value, 10))}
            className="w-28 accent-[hsl(var(--signal))]"
          />
        </div>
      ),
    },
    {
      category: "appearance",
      label: "Background opacity",
      node: (
        <div className="flex items-center gap-2">
          {linuxOpaque() ? (
            <span className="font-mono text-[10px] text-amber/80" title={LINUX_OPAQUE_WHY}>
              not on Linux yet
            </span>
          ) : (
            !document.documentElement.classList.contains("native-transparent") && (
              <span
                className="font-mono text-[10px] text-amber/80"
                title="The window was started opaque (DAIMON_TRANSPARENT=0, or a browser tab): opacity only shows in the see-through app window"
              >
                window is opaque
              </span>
            )
          )}
          {!linuxOpaque() && (
            <span className="font-mono text-xs text-muted-foreground w-9 text-right tabular-nums">
              {glass.opacity}%
            </span>
          )}
          <input
            type="range"
            min={GLASS_MIN_OPACITY}
            max={100}
            value={glass.opacity}
            disabled={linuxOpaque()}
            onChange={(e) => setGlass({ opacity: parseInt(e.target.value, 10) })}
            className="w-28 accent-[var(--signal)] disabled:cursor-not-allowed disabled:opacity-40"
          />
        </div>
      ),
    },
    {
      category: "appearance",
      label: "Background blur",
      node: (
        <div className="flex items-center gap-2">
          {IS_LINUX ? (
            <span className="font-mono text-[10px] text-amber/80" title={LINUX_BLUR_WHY}>
              not on Linux
            </span>
          ) : nativeBlurMode() ? (
            <span
              className="font-mono text-xs text-muted-foreground w-14 text-right tabular-nums"
              title={
                nativeBlurMode() === "variable"
                  ? "How strongly the desktop behind the window is blurred"
                  : "Windows blurs the desktop behind the window in three steps: off, soft, frosted"
              }
            >
              {nativeBlurLabel(glass.blur, nativeBlurMode()!)}
            </span>
          ) : (
            <span className="font-mono text-xs text-muted-foreground w-9 text-right tabular-nums">
              {glass.blur}px
            </span>
          )}
          <input
            type="range"
            min={0}
            max={60}
            value={glass.blur}
            disabled={IS_LINUX || nativeBlurMode() === "none"}
            onChange={(e) => setGlass({ blur: parseInt(e.target.value, 10) })}
            className="w-28 accent-[var(--signal)] disabled:cursor-not-allowed disabled:opacity-40"
          />
          {(glass.opacity !== GLASS_DEFAULT.opacity || glass.blur !== GLASS_DEFAULT.blur) && (
            <button
              onClick={() => setGlass(GLASS_DEFAULT)}
              className="font-mono text-[11px] text-muted-foreground/60 hover:text-foreground"
              title="Reset opacity & blur to defaults"
            >
              reset
            </button>
          )}
        </div>
      ),
    },
    {
      category: "appearance",
      label: "Font Family",
      node: (
        <select
          value={fontFamily}
          onChange={(e) => {
            setFontFamily(e.target.value);
            shell.prefSet("font-family", e.target.value).catch(() => {});
          }}
          className="bg-muted border border-border font-mono text-[12px] text-foreground/90 px-2 py-1 outline-none"
        >
          {["JetBrains Mono", "Fira Code", "Cascadia Code", "SF Mono", "Menlo"].map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      ),
    },
    {
      category: "appearance",
      label: "Theme",
      node: (
        <Toggle
          value={theme === "dracula"}
          onChange={(v) => {
            const t: Theme = v ? "dracula" : "light";
            onTheme(t);
            shell.prefSet("theme", t).catch(() => {});
          }}
        />
      ),
    },
    {
      category: "appearance",
      label: "Context badges",
      node: (
        <Toggle
          value={showBadges}
          onChange={(v) => {
            onShowBadges(v);
            shell.prefSet("show-badges", v ? "1" : "0").catch(() => {});
          }}
        />
      ),
    },
    {
      category: "appearance",
      label: "Context powerline",
      node: (
        <Toggle
          value={showPowerline}
          onChange={(v) => {
            onShowPowerline(v);
            shell.prefSet("show-powerline", v ? "1" : "0").catch(() => {});
          }}
        />
      ),
    },
    {
      category: "appearance",
      label: "Hide keyboard hints",
      node: (
        <Toggle
          value={hideKeys}
          onChange={(v) => {
            onHideKeys(v);
            shell.prefSet("hide-keys", v ? "1" : "0").catch(() => {});
          }}
        />
      ),
    },
    {
      category: "appearance",
      label: "Tab minimap",
      node: (
        <Toggle
          value={minimapEnabled}
          onChange={(v) => {
            onMinimapEnabled(v);
            shell.prefSet("minimap-enabled", v ? "1" : "0").catch(() => {});
          }}
        />
      ),
    },
    {
      category: "appearance",
      label: "Tab preview keybind (⌘⇧+number)",
      node: (
        <Toggle
          value={tabPreviewKeybindEnabled}
          onChange={(v) => {
            onTabPreviewKeybindEnabled(v);
            shell.prefSet("tab-preview-keybind", v ? "1" : "0").catch(() => {});
          }}
        />
      ),
    },
    // Terminal
    {
      category: "terminal",
      label: "Scrollback",
      node: (
        <input
          type="number"
          min={1000}
          max={100000}
          value={scrollback}
          onChange={(e) => {
            const v = parseInt(e.target.value, 10);
            if (v >= 1000 && v <= 100000) {
              setScrollback(v);
              shell.prefSet("scrollback-limit", String(v)).catch(() => {});
            }
          }}
          className="w-24 bg-muted border border-border font-mono text-[12px] text-foreground/90 px-2 py-1 outline-none text-right"
        />
      ),
    },
    {
      category: "terminal",
      label: "Bell",
      node: (
        <Toggle
          value={bell}
          onChange={(v) => {
            setBell(v);
            shell.prefSet("bell", v ? "1" : "0").catch(() => {});
          }}
        />
      ),
    },
    {
      category: "terminal",
      label: "Link previews",
      node: <Toggle value={linkPreviews} onChange={setLinkPreviewsEnabled} />,
    },
    {
      category: "terminal",
      label: "Hide secrets in output",
      node: <Toggle value={autoRedact} onChange={setAutoRedact} />,
    },
    // Notifications
    {
      category: "notif",
      label: "Enable",
      node: (
        <Toggle
          value={notifEnabled}
          onChange={(v) => {
            setNotifEnabled(v);
            shell.prefSet("notif-enabled", v ? "1" : "0").catch(() => {});
          }}
        />
      ),
    },
    {
      category: "notif",
      label: "Threshold (seconds)",
      node: (
        <input
          type="number"
          min={5}
          max={300}
          value={notifThreshold}
          onChange={(e) => {
            const v = parseInt(e.target.value, 10);
            if (v >= 5 && v <= 300) {
              setNotifThreshold(v);
              shell.prefSet("notif-threshold", String(v)).catch(() => {});
            }
          }}
          className="w-20 bg-muted border border-border font-mono text-[12px] text-foreground/90 px-2 py-1 outline-none text-right"
        />
      ),
    },
  ];

  const visibleRows = q
    ? allRows.filter((r) => r.label.toLowerCase().includes(q))
    : allRows.filter((r) => r.category === category);

  const showingSearch = q.length > 0;

  return (
    <div
      data-state={open ? "open" : "closed"}
      className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
      onClick={keymapCapturing ? undefined : onClose}
    >
      <div
        data-state={open ? "open" : "closed"}
        className="modal-panel w-[760px] h-[520px] bg-card/90 glass border border-border flex overflow-hidden shadow-2xl relative"
        onClick={(e) => e.stopPropagation()}
      >
        {keymapCapturing && (
          <KeyCapture
            shortcutDesc={keymapCapturing.desc}
            initial={keymapCapturing.current}
            onConfirm={(combo) => {
              setOverride(keymapCapturing.id, combo);
              setKeymapCapturing(null);
            }}
            onCancel={() => setKeymapCapturing(null)}
          />
        )}
        {/* Sidebar */}
        <aside className="w-44 border-r border-border flex flex-col shrink-0">
          <div className="px-4 pt-4 pb-3 border-b border-border/50">
            <span className="font-sans text-[13px] font-semibold text-foreground">Settings</span>
          </div>
          <nav className="flex-1 py-2">
            {CATEGORIES.filter(({ id }) => id !== "plugins" || pluginPanels.length > 0).map(
              ({ id, label, Icon }) => (
                <button
                  key={id}
                  onClick={() => {
                    setCategory(id);
                    setSearch("");
                  }}
                  className={`w-full flex items-center gap-2.5 px-4 py-2 text-left font-sans text-[13px] transition-colors ${
                    !showingSearch && category === id
                      ? "bg-signal/10 text-foreground"
                      : "text-foreground/60 hover:bg-accent hover:text-foreground"
                  }`}
                >
                  <Icon className="size-3.5 shrink-0" />
                  {label}
                </button>
              ),
            )}
          </nav>
          <div className="px-4 pb-3">
            <span className="font-mono text-[10px] text-muted-foreground/40">
              / to search · Esc close
            </span>
          </div>
        </aside>

        {/* Content */}
        <div className="flex-1 flex flex-col overflow-hidden">
          {/* Search */}
          <div className="flex items-center gap-2.5 border-b border-border px-4 py-3">
            <SearchIcon className="size-3.5 shrink-0 text-muted-foreground/50" />
            <input
              ref={searchRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search settings…"
              className="flex-1 bg-transparent font-mono text-[13px] outline-none placeholder:text-muted-foreground/40"
              autoComplete="off"
              spellCheck={false}
            />
            {search && (
              <button
                onClick={() => setSearch("")}
                className="font-mono text-[11px] text-muted-foreground/50 hover:text-foreground"
              >
                clear
              </button>
            )}
          </div>

          {/* Panel */}
          <div className="flex-1 overflow-y-auto">
            {category === "shortcuts" && !showingSearch ? (
              <div>
                {SHORTCUTS_LIST.map(({ key, label }) => (
                  <div
                    key={key}
                    className="flex items-center justify-between px-4 py-2.5 border-b border-border/30"
                  >
                    <span className="font-sans text-sm text-foreground/90">{label}</span>
                    <Keys combo={key} size="md" />
                  </div>
                ))}
              </div>
            ) : category === "keymaps" && !showingSearch ? (
              <KeymapsPanel onStartCapture={setKeymapCapturing} />
            ) : category === "plugins" && !showingSearch ? (
              <div>
                {pluginPanels.length === 0 ? (
                  <p className="px-4 py-4 font-mono text-[12px] text-muted-foreground/50">
                    No plugins have registered settings.
                  </p>
                ) : (
                  pluginPanels.map((panel) => {
                    const Panel = panel.render;
                    return (
                      <div key={panel.id} className="border-b border-border/30">
                        <div className="px-4 pt-4 pb-1 font-mono text-[11px] text-muted-foreground/60 uppercase tracking-widest">
                          {panel.label}
                        </div>
                        <Panel />
                      </div>
                    );
                  })
                )}
              </div>
            ) : category === "about" && !showingSearch ? (
              <div className="px-4 py-6">
                <p className="font-sans text-sm text-foreground/80">
                  daimon v0.1.0 — a terminal for developers
                </p>
              </div>
            ) : visibleRows.length > 0 ? (
              <div>
                {visibleRows.map((r) => (
                  <Row key={r.category + r.label} label={r.label}>
                    {r.node}
                  </Row>
                ))}
              </div>
            ) : (
              <p className="px-4 py-4 font-mono text-[12px] text-muted-foreground/50">
                No settings match "{search}"
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
