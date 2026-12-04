import React from "react";
import { createPortal } from "react-dom";
import { ServerIcon } from "lucide-react";
import { useHeaderButtons, useStatusItems, useBackgrounds, useMidgrounds, useShellContext, reportPluginError, type UseStatusItem } from "@/lib/daimon/plugins";

/** Built in (not a plugin, so it can't be missing or unapproved): where commands run when
 *  the focused tab is in an SSH session. Gone as soon as the local prompt is back. */
const useSshStatus: UseStatusItem = () => {
  const { ssh } = useShellContext();
  if (!ssh) return null;
  const at = ssh.lastIndexOf("@");
  return {
    icon: <ServerIcon className="text-amber" />,
    label: <>{ssh.slice(0, at)}<span className="mx-1 text-muted-foreground/50">@</span>{ssh.slice(at + 1)}</>,
    color: "var(--amber)",
    title: `Connected via SSH as ${ssh}: commands run on the remote host`,
  };
};

/** Keeps a crashing plugin button from taking the header down with it. */
class PluginBoundary extends React.Component<{ id: string; children: React.ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  override componentDidCatch(err: unknown) { reportPluginError(this.props.id, err); }
  override render() { return this.state.failed ? null : this.props.children; }
}

/** Renders all plugin-registered header buttons. Drop this into the header right-side area. */
export function HeaderButtonSlot() {
  const buttons = useHeaderButtons();
  return (
    <>
      {buttons.map(({ id, render: R }) => (
        <PluginBoundary key={id} id={id}>{typeof R === "function" ? <R /> : R}</PluginBoundary>
      ))}
    </>
  );
}

export type StatusVariant = "badge" | "powerline";

/** Plugin status items, drawn as header badges or powerline segments. */
export function StatusItemSlot({ variant }: { variant: StatusVariant }) {
  const items = useStatusItems();
  return (
    <>
      <StatusItemHost use={useSshStatus} variant={variant} />
      {items.map(({ id, use, serial }) => (
        <PluginBoundary key={`${id}:${serial}`} id={id}><StatusItemHost use={use} variant={variant} /></PluginBoundary>
      ))}
    </>
  );
}

function StatusItemHost({ use, variant }: { use: UseStatusItem; variant: StatusVariant }) {
  const item = use();
  if (!item) return null;
  const { icon, label, detail, color, title, onClick } = item;
  const clickable = onClick ? { onClick, role: "button", tabIndex: 0 } : {};
  if (variant === "powerline") {
    return (
      <PowerlineSegment icon={icon} value={label} sub={detail} title={title} className={onClick ? "cursor-pointer" : ""} {...clickable} />
    );
  }
  return (
    <div
      title={title}
      {...clickable}
      className={`flex items-center gap-2.5 rounded-md border border-border/40 bg-card/60 veil-surface px-2.5 py-1 ${onClick ? "no-drag cursor-pointer hover:border-border" : ""}`}
    >
      {icon && <span className="flex size-3.5 shrink-0 items-center [&>*]:size-3.5">{icon}</span>}
      <div className="flex items-center gap-1.5 font-mono text-[11px]">
        <span className="font-medium" style={color ? { color } : undefined}>{label}</span>
        {detail != null && detail !== "" && (
          <>
            <span className="text-muted-foreground/40">·</span>
            <span className="text-foreground/80">{detail}</span>
          </>
        )}
      </div>
    </div>
  );
}

/** Flat, calm statusline segment: glyph + value, optional sub joined with a muted "·". */
export function PowerlineSegment({ icon, value, sub, children, ...rest }: { icon?: React.ReactNode; value: React.ReactNode; sub?: React.ReactNode; children?: React.ReactNode } & React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span {...rest} className={`flex items-center gap-2 ${rest.className ?? ""}`}>
      {icon && <span className="flex items-center text-muted-foreground/60 [&>img]:size-3.5 [&>svg]:size-3.5">{icon}</span>}
      <span className="text-foreground/80">{value}</span>
      {sub != null && sub !== "" && <span className="text-muted-foreground/40">· {sub}</span>}
      {children}
    </span>
  );
}

/** Plugin-registered full-window backgrounds, portaled behind the window base (z-index:-2,
 *  under body::after's opacity veil so the user's "Background opacity" still tints it, and
 *  under <main> so its blur still applies). While any is active, `html.has-plugin-bg` drops
 *  html's solid fill so the canvas shows; the solid fill returns when none are left, so a
 *  window can never render blank. Mount this once at the app root. */
export function BackgroundSlot() {
  const backgrounds = useBackgrounds();
  const active = backgrounds.length > 0;
  React.useEffect(() => {
    document.documentElement.classList.toggle("has-plugin-bg", active);
    return () => document.documentElement.classList.remove("has-plugin-bg");
  }, [active]);
  if (!active) return null;
  return createPortal(
    <div style={{ position: "fixed", inset: 0, zIndex: -2, pointerEvents: "none" }}>
      {backgrounds.map(({ id, render: R }) => (
        <PluginBoundary key={id} id={id}><R /></PluginBoundary>
      ))}
    </div>,
    document.body,
  );
}

/** Plugin-registered midgrounds: a layer inside the glass <main> but behind the terminal
 *  content, so the glass blur does NOT apply to it. Mount as the first child of <main>; it
 *  fills the element (absolute inset-0) behind the content, which paints on top. */
export function MidgroundSlot() {
  const midgrounds = useMidgrounds();
  if (midgrounds.length === 0) return null;
  return (
    <div className="absolute inset-0 z-0 pointer-events-none">
      {midgrounds.map(({ id, render: R }) => (
        <PluginBoundary key={id} id={id}><R /></PluginBoundary>
      ))}
    </div>
  );
}
