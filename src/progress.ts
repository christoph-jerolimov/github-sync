import type { ProgressSnapshot } from "./types.js";

/**
 * Single-line terminal progress indicator with ETA.
 *
 * While enumeration ("list") tasks are still pending the total is a lower
 * bound, so the bar shows an `estimating…` marker; once every listing page
 * is registered the total is exact and the ETA stabilizes.
 */
export class ProgressRenderer {
  private lastRender = 0;
  private lastLineLength = 0;

  constructor(
    private readonly stream: NodeJS.WriteStream = process.stderr,
    private readonly minIntervalMs = 100,
  ) {}

  update(snapshot: ProgressSnapshot, force = false): void {
    const now = Date.now();
    if (!force && now - this.lastRender < this.minIntervalMs) return;
    this.lastRender = now;

    const line = formatProgress(snapshot);
    if (this.stream.isTTY) {
      const padded = line.padEnd(this.lastLineLength);
      this.stream.write(`\r${padded}`);
      this.lastLineLength = line.length;
    } else if (force) {
      this.stream.write(`${line}\n`);
    }
  }

  /** Finish the progress line so subsequent output starts on a fresh line. */
  done(snapshot?: ProgressSnapshot): void {
    if (snapshot) this.update(snapshot, true);
    if (this.stream.isTTY && this.lastLineLength > 0) this.stream.write("\n");
    this.lastLineLength = 0;
  }
}

export function formatProgress(s: ProgressSnapshot): string {
  const width = 24;
  const ratio = s.total > 0 ? Math.min(1, s.done / s.total) : 0;
  const filled = Math.round(ratio * width);
  const bar = "█".repeat(filled) + "░".repeat(width - filled);
  const percent = s.total > 0 ? `${Math.floor(ratio * 100)}%`.padStart(4) : "  0%";

  const parts = [
    `[${bar}]`,
    percent,
    `${s.done}/${s.total} tasks`,
    s.estimating ? "(estimating…)" : `ETA ${formatDuration(s.etaSeconds)}`,
  ];
  if (s.failed > 0) parts.push(`${s.failed} failed`);
  parts.push(`api: ${s.apiCallsUsed}`);
  if (s.rateLimitRemaining !== null) parts.push(`limit left: ${s.rateLimitRemaining}`);
  return parts.join("  ");
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null) return "--:--";
  if (seconds < 0) return "--:--";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
