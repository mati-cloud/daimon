/** Shared human datetime: "Nov 27, 2026 at 9:43 AM @ GMT+1". Local timezone. */
export function fmtDateTime(ts: number): string {
  if (!ts) return "unknown";
  const d = new Date(ts);
  const date = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric" }).format(d);
  return `${date} at ${fmtTime(ts)}`;
}

/** Time portion of fmtDateTime: "9:43 AM @ GMT+1". For day-grouped lists where the date is a separator. */
export function fmtTime(ts: number): string {
  if (!ts) return "";
  const d = new Date(ts);
  const time = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true }).format(d);
  const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" })
    .formatToParts(d).find((p) => p.type === "timeZoneName")?.value ?? "local";
  return `${time} @ ${zone}`;
}
