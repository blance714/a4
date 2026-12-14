// oxlint-disable effecttsgo/global-date -- Pure formatting helper shared by A4 Context Inspector Worker and Web Worker UI.
import type {
  A4ContextBlockCategory,
  A4ContextBlockItem,
  A4ContextCallCheckpointItem,
  A4ContextSpineItem,
  A4ContextViewTier,
  A4ContextTokenPrecision,
} from "./types.ts";

export interface A4OverviewRulerMark {
  readonly itemId: string;
  readonly topPercent: number;
  readonly tone: "error" | "warning" | "compaction";
  readonly title: string;
  readonly label: string;
  readonly mergedCount: number;
}

export interface A4InlineDiffLine {
  readonly id: string;
  readonly kind: "context" | "removed" | "added";
  readonly text: string;
}

export type A4NumberedSpineEntry =
  | {
      readonly kind: "block";
      readonly lineNumber: number;
      readonly item: A4ContextBlockItem;
    }
  | {
      readonly kind: "call";
      readonly item: A4ContextCallCheckpointItem;
      readonly idleSecondsSincePrevCall?: number;
    };

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatDurationCompact(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 1) return "<1s";
  const sec = Math.round(totalSeconds);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) {
    return remSec > 0 && min < 10 ? `${min}m${remSec}s` : `${min}m`;
  }
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h${remMin}m` : `${hr}h`;
}

export function formatCallTimestampParts(
  isoTimestamp: string | undefined,
  idleSecondsSincePrevCall?: number,
): {
  readonly shortTime: string;
  readonly idleGapBadge: string | null;
  readonly fullTooltip: string;
} | null {
  if (!isoTimestamp) return null;
  const epochMs = Date.parse(isoTimestamp);
  if (!Number.isFinite(epochMs)) return null;
  const d = new Date(epochMs);
  const shortTime = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const fullDate = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${shortTime}`;
  const hasIdle =
    idleSecondsSincePrevCall !== undefined &&
    Number.isFinite(idleSecondsSincePrevCall) &&
    idleSecondsSincePrevCall >= 0;
  const idleText = hasIdle ? formatDurationCompact(idleSecondsSincePrevCall) : null;
  return {
    shortTime,
    idleGapBadge:
      hasIdle && idleSecondsSincePrevCall >= 300
        ? `+${formatDurationCompact(idleSecondsSincePrevCall)}`
        : null,
    fullTooltip: idleText ? `${fullDate} · +${idleText} since previous call` : fullDate,
  };
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(2)}k`;
  return String(Math.round(tokens));
}

export function formatHitPercent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return "0%";
  const pct = ratio * 100;
  return pct >= 99.5 ? "100%" : `${pct.toFixed(1)}%`;
}

export function isModelOutputCategory(category: A4ContextBlockCategory): boolean {
  return category === "thinking" || category === "tool_call" || category === "assistant";
}

export function formatDirectionalBlockTokens(
  tokens: number,
  precision: A4ContextTokenPrecision,
  category: A4ContextBlockCategory,
): string {
  const compact = formatCompactTokens(tokens);
  if (isModelOutputCategory(category)) {
    return `\u2192${compact}`;
  }
  if (precision === "inferred-base") {
    return `~${compact}`;
  }
  return `+${compact}`;
}

export function extractHoverPreviewSnippet(content: string, maxLines = 6, maxChars = 360): string {
  const trimmed = content.trim();
  if (trimmed.length === 0) return "";
  const lines = trimmed.split(/\r?\n/u);
  const slicedLines = lines.slice(0, maxLines);
  let joined = slicedLines.join("\n");
  let truncated = lines.length > maxLines;
  if (joined.length > maxChars) {
    joined = joined.slice(0, maxChars).trimEnd();
    truncated = true;
  }
  return truncated ? `${joined}\n...` : joined;
}

export function categoryBadgeLabel(category: A4ContextBlockCategory): string {
  switch (category) {
    case "system":
      return "SYS";
    case "tools":
      return "TOOLS";
    case "injected":
      return "INJECT";
    case "user":
      return "USER";
    case "thinking":
      return "THINK";
    case "tool_call":
      return "CALL";
    case "tool_result":
      return "RESULT";
    case "assistant":
      return "REPLY";
  }
}

export function filterSpineItemsForTier(
  items: ReadonlyArray<A4ContextSpineItem>,
  tier: A4ContextViewTier,
): ReadonlyArray<A4ContextSpineItem> {
  if (tier === "spine" || tier === "raw") return items;
  if (tier === "calls") {
    return items.filter((item) => item.kind === "call");
  }
  return items.filter((item) =>
    item.kind === "block" ? item.diagnostic !== undefined : item.anomaly !== undefined,
  );
}

export function deriveNumberedSpineEntries(
  items: ReadonlyArray<A4ContextSpineItem>,
): ReadonlyArray<A4NumberedSpineEntry> {
  const entries: A4NumberedSpineEntry[] = [];
  let lineNumber = 0;
  let prevCallEpochMs: number | null = null;
  for (const item of items) {
    if (item.kind === "block") {
      lineNumber += 1;
      entries.push({ kind: "block", lineNumber, item });
    } else {
      const epochMs = item.timestamp ? Date.parse(item.timestamp) : Number.NaN;
      const validEpoch = Number.isFinite(epochMs);
      const idleSeconds =
        validEpoch && prevCallEpochMs !== null && epochMs >= prevCallEpochMs
          ? (epochMs - prevCallEpochMs) / 1000
          : undefined;
      if (validEpoch) {
        prevCallEpochMs = epochMs;
      }
      entries.push({
        kind: "call",
        item,
        ...(idleSeconds === undefined ? {} : { idleSecondsSincePrevCall: idleSeconds }),
      });
    }
  }
  return entries;
}

export function filterNumberedSpineEntries(
  entries: ReadonlyArray<A4NumberedSpineEntry>,
  tier: A4ContextViewTier,
  searchQuery = "",
): ReadonlyArray<A4NumberedSpineEntry> {
  const tierFiltered =
    tier === "spine" || tier === "raw"
      ? entries
      : tier === "calls"
        ? entries.filter((entry) => entry.kind === "call")
        : entries.filter((entry) =>
            entry.kind === "block"
              ? entry.item.diagnostic !== undefined
              : entry.item.anomaly !== undefined,
          );

  const trimmed = searchQuery.trim().toLowerCase();
  if (trimmed.length === 0) return tierFiltered;

  const lineQuery = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;

  return tierFiltered.filter((entry) => {
    if (entry.kind === "block") {
      const { item, lineNumber } = entry;
      const paddedLine = String(lineNumber).padStart(2, "0");
      return (
        (lineQuery.length > 0 && (String(lineNumber) === lineQuery || paddedLine === lineQuery)) ||
        item.title.toLowerCase().includes(trimmed) ||
        (item.subtitle?.toLowerCase().includes(trimmed) ?? false) ||
        (item.injectorTag?.toLowerCase().includes(trimmed) ?? false) ||
        item.content.toLowerCase().includes(trimmed) ||
        (item.diagnostic?.headline.toLowerCase().includes(trimmed) ?? false)
      );
    }
    const { item } = entry;
    return (
      `call #${item.callNumber}`.includes(trimmed) ||
      (item.model?.toLowerCase().includes(trimmed) ?? false) ||
      (item.anomaly?.headline.toLowerCase().includes(trimmed) ?? false)
    );
  });
}

export function computeCallBarSegments(call: A4ContextCallCheckpointItem): {
  readonly cachedPercent: number;
  readonly newInputPercent: number;
  readonly outputPercent: number;
} {
  const total =
    call.cachedReadTokens + call.cacheWriteTokens + call.uncachedNewTokens + call.outputTokens;
  if (total <= 0) {
    return { cachedPercent: 0, newInputPercent: 0, outputPercent: 0 };
  }
  const cachedPercent = (call.cachedReadTokens / total) * 100;
  const newInputPercent = ((call.uncachedNewTokens + call.cacheWriteTokens) / total) * 100;
  const outputPercent = Math.max(0, 100 - cachedPercent - newInputPercent);
  return { cachedPercent, newInputPercent, outputPercent };
}

function toneRank(tone: A4OverviewRulerMark["tone"]): number {
  switch (tone) {
    case "error":
      return 3;
    case "warning":
      return 2;
    case "compaction":
      return 1;
  }
}

export function computeOverviewRulerMarks(
  visibleItems: ReadonlyArray<A4ContextSpineItem | A4NumberedSpineEntry>,
  minGapPercent = 1.8,
): ReadonlyArray<A4OverviewRulerMark> {
  const total = visibleItems.length;
  if (total === 0) return [];
  const rawMarks: A4OverviewRulerMark[] = [];
  let fallbackBlockLine = 0;

  for (let index = 0; index < total; index += 1) {
    const rawEntry = visibleItems[index];
    if (!rawEntry) continue;
    const isNumberedEntry = "item" in rawEntry;
    const item = isNumberedEntry ? rawEntry.item : rawEntry;
    let blockLine = fallbackBlockLine;
    if (item.kind === "block") {
      fallbackBlockLine += 1;
      blockLine =
        isNumberedEntry && rawEntry.kind === "block" ? rawEntry.lineNumber : fallbackBlockLine;
    }
    const topPercent = total === 1 ? 50 : Math.min(98, Math.max(2, (index / (total - 1)) * 96 + 2));

    if (item.kind === "block" && item.diagnostic) {
      rawMarks.push({
        itemId: item.id,
        topPercent,
        tone: item.diagnostic.severity === "error" ? "error" : "warning",
        title: `#${String(blockLine).padStart(2, "0")} · ${item.title}`,
        label: item.diagnostic.headline,
        mergedCount: 1,
      });
    } else if (item.kind === "call" && item.anomaly) {
      rawMarks.push({
        itemId: item.id,
        topPercent,
        tone: item.anomaly.kind === "cache_bust" ? "error" : "compaction",
        title: `#${item.callNumber}${item.model ? ` · ${item.model}` : ""}`,
        label: item.anomaly.headline,
        mergedCount: 1,
      });
    }
  }

  // Coalesce marks that fall within minGapPercent so adjacent rows stay sharp 1px lines instead of stacking.
  const clustered: A4OverviewRulerMark[] = [];
  for (const mark of rawMarks) {
    const prev = clustered.at(-1);
    if (prev && Math.abs(mark.topPercent - prev.topPercent) < minGapPercent) {
      const pickNew = toneRank(mark.tone) > toneRank(prev.tone);
      const chosen = pickNew ? mark : prev;
      clustered[clustered.length - 1] = {
        ...chosen,
        topPercent: prev.topPercent,
        mergedCount: prev.mergedCount + 1,
      };
    } else {
      clustered.push(mark);
    }
  }

  return clustered;
}

export function findNearestRulerMarkIndex(
  marks: ReadonlyArray<A4OverviewRulerMark>,
  pointerPercent: number,
  maxDistancePercent = 6,
): number | null {
  let bestIndex: number | null = null;
  let bestDistance = maxDistancePercent;
  for (let index = 0; index < marks.length; index += 1) {
    const mark = marks[index];
    if (!mark) continue;
    const distance = Math.abs(mark.topPercent - pointerPercent);
    if (distance <= bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }
  return bestIndex;
}

export function computeInlineDiffLines(
  beforeText: string,
  afterText: string,
  maxLines = 140,
): ReadonlyArray<A4InlineDiffLine> {
  const beforeLines = beforeText.split("\n").slice(0, maxLines);
  const afterLines = afterText.split("\n").slice(0, maxLines);
  const mLen = beforeLines.length;
  const nLen = afterLines.length;

  const dp: number[][] = Array.from({ length: mLen + 1 }, () => Array<number>(nLen + 1).fill(0));
  for (let i = mLen - 1; i >= 0; i -= 1) {
    const row = dp[i];
    const nextRow = dp[i + 1];
    if (!row || !nextRow) continue;
    for (let j = nLen - 1; j >= 0; j -= 1) {
      if (beforeLines[i] === afterLines[j]) {
        row[j] = (nextRow[j + 1] ?? 0) + 1;
      } else {
        row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
      }
    }
  }

  const rawDiff: Array<{ readonly kind: "context" | "removed" | "added"; readonly text: string }> =
    [];
  let i = 0;
  let j = 0;
  while (i < mLen && j < nLen) {
    if (beforeLines[i] === afterLines[j]) {
      rawDiff.push({ kind: "context", text: beforeLines[i] ?? "" });
      i += 1;
      j += 1;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      rawDiff.push({ kind: "removed", text: beforeLines[i] ?? "" });
      i += 1;
    } else {
      rawDiff.push({ kind: "added", text: afterLines[j] ?? "" });
      j += 1;
    }
  }
  while (i < mLen) {
    rawDiff.push({ kind: "removed", text: beforeLines[i] ?? "" });
    i += 1;
  }
  while (j < nLen) {
    rawDiff.push({ kind: "added", text: afterLines[j] ?? "" });
    j += 1;
  }

  const compacted: A4InlineDiffLine[] = [];
  let contextStreak = 0;
  let ordinal = 0;
  for (const entry of rawDiff) {
    if (entry.kind === "context") {
      contextStreak += 1;
      if (contextStreak <= 2) {
        ordinal += 1;
        compacted.push({ id: `line-${ordinal}`, kind: entry.kind, text: entry.text });
      } else if (contextStreak === 3) {
        ordinal += 1;
        compacted.push({ id: `ellipsis-${ordinal}`, kind: "context", text: "  ..." });
      }
    } else {
      contextStreak = 0;
      ordinal += 1;
      compacted.push({ id: `line-${ordinal}`, kind: entry.kind, text: entry.text });
    }
  }

  return compacted;
}
