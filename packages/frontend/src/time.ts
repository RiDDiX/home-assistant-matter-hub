// An age in its largest whole unit, for texts that name the unit themselves.
export function ageParts(ms: number): {
  unit: "s" | "m" | "h" | "d";
  count: number;
} {
  const s = Math.floor(ms / 1000);
  if (s < 60) return { unit: "s", count: s };
  const m = Math.floor(s / 60);
  if (m < 60) return { unit: "m", count: m };
  const h = Math.floor(m / 60);
  if (h < 24) return { unit: "h", count: h };
  return { unit: "d", count: Math.floor(h / 24) };
}

// Compact "5m ago" / "2h ago" / "3d ago" label from an ISO time.
export function timeAgo(iso: string, now = Date.now()): string {
  const ms = now - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "";
  const { unit, count } = ageParts(ms);
  return `${count}${unit} ago`;
}
