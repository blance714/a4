import {
  Alert,
  Badge,
  Box,
  Button,
  CodeBlock,
  CopyButton,
  definePanel,
  DiffBlock,
  Input,
  OverviewRuler,
  ProgressBar,
  ScrollArea,
  Spinner,
  Tabs,
  Text,
  Tooltip,
  usePanelContext,
  usePluginRpc,
  type A4TabOption,
} from "@a4/ui";
import {
  AlertTriangleIcon,
  ArrowUpIcon,
  BotIcon,
  BracesIcon,
  BrainIcon,
  CpuIcon,
  InfoIcon,
  LayersIcon,
  RefreshCwIcon,
  TerminalIcon,
  UserIcon,
  WrenchIcon,
  ZapIcon,
} from "lucide-react";
import { useEffect, useState } from "react";

import {
  computeCallBarSegments,
  computeInlineDiffLines,
  computeOverviewRulerMarks,
  deriveNumberedSpineEntries,
  extractHoverPreviewSnippet,
  filterNumberedSpineEntries,
  formatCallTimestampParts,
  formatCompactTokens,
  formatDirectionalBlockTokens,
  formatHitPercent,
  isModelOutputCategory,
} from "./logic";
import type {
  A4ContextBlockCategory,
  A4ContextBlockItem,
  A4ContextCallCheckpointItem,
  A4ContextInspectionReport,
  A4ContextStructuredToolCall,
  A4ContextViewTier,
  A4ToolExposureKind,
  A4ToolOriginKind,
} from "./types";

function CategoryGlyph({ category }: { readonly category: A4ContextBlockCategory }) {
  switch (category) {
    case "system":
      return <CpuIcon className="size-3 shrink-0 text-metric-input/85" />;
    case "tools":
      return <WrenchIcon className="size-3 shrink-0 text-metric-input/85" />;
    case "injected":
      return <BracesIcon className="size-3 shrink-0 text-metric-anomaly/90" />;
    case "user":
      return <UserIcon className="size-3 shrink-0 text-metric-input" />;
    case "tool_result":
      return <LayersIcon className="size-3 shrink-0 text-metric-input/85" />;
    case "thinking":
      return <BrainIcon className="size-3 shrink-0 text-metric-output/85" />;
    case "tool_call":
      return <TerminalIcon className="size-3 shrink-0 text-metric-output" />;
    case "assistant":
      return <BotIcon className="size-3 shrink-0 text-metric-output" />;
  }
}

function categoryHoverHeadingText(category: A4ContextBlockCategory, injectorTag?: string): string {
  switch (category) {
    case "system":
      return "System Prompt · Input";
    case "tools":
      return "Tools Schema · Input";
    case "injected":
      return injectorTag ? `Injected (${injectorTag}) · Input` : "Injected Prompt · Input";
    case "user":
      return "User Message · Input";
    case "tool_result":
      return "Tool Result · Input";
    case "thinking":
      return "Thinking · Output";
    case "tool_call":
      return "Tool Call · Output";
    case "assistant":
      return "Assistant Reply · Output";
  }
}

function originBadgeTone(originKind: A4ToolOriginKind): "neutral" | "metric-input" | "muted" {
  switch (originKind) {
    case "provider-native":
      return "neutral";
    case "t3-mcp":
      return "metric-input";
    case "external-mcp":
      return "muted";
  }
}

function exposureBadgeTone(
  exposureKind: A4ToolExposureKind,
): "muted" | "metric-anomaly" | "metric-hit" {
  switch (exposureKind) {
    case "native-builtin":
      return "muted";
    case "eager-mcp":
    case "cli-fallback":
      return "metric-anomaly";
    case "deferred-tool-search":
    case "lazy-file-schema":
    case "deferred-blind-call":
      return "metric-hit";
  }
}

function BlockHoverPreviewCard({
  item,
  lineNumber,
}: {
  readonly item: A4ContextBlockItem;
  readonly lineNumber: number;
}) {
  const isModelOutput = isModelOutputCategory(item.category);
  const tokenDisplay = formatDirectionalBlockTokens(
    item.tokens,
    item.tokenPrecision,
    item.category,
  );
  const snippet = extractHoverPreviewSnippet(item.content, 6, 360);

  return (
    <Box direction="column" gap={1} py={0.5} widthPreset="hover-card">
      <Box direction="row" align="center" justify="between" gap={2}>
        <Text font="mono" size="3xs" tone="muted" truncate>
          #{String(lineNumber).padStart(2, "0")} ·{" "}
          {categoryHoverHeadingText(item.category, item.injectorTag)}
        </Text>
        <Text
          font="mono"
          size="3xs"
          weight="semibold"
          tabularNums
          tone={isModelOutput ? "metric-output" : "metric-input"}
        >
          {tokenDisplay} tok
        </Text>
      </Box>

      <Box direction="row" wrap align="baseline" gap={1.5}>
        <Text size="xs" weight="medium" leading="snug">
          {item.title}
        </Text>
        {item.subtitle ? (
          <Text font="mono" size="2xs" tone="muted">
            {item.subtitle}
          </Text>
        ) : null}
      </Box>

      {item.diagnostic ? (
        <Badge
          tone={item.diagnostic.code === "compaction_rewrite" ? "metric-hit" : "metric-anomaly"}
          font="default"
          size="2xs"
        >
          <AlertTriangleIcon className="size-3 shrink-0" />
          <Text
            size="2xs"
            weight="medium"
            tone={item.diagnostic.code === "compaction_rewrite" ? "metric-hit" : "metric-anomaly"}
            truncate
          >
            {item.diagnostic.headline}
          </Text>
        </Badge>
      ) : null}

      {snippet ? (
        <Box border="top" pt={1.5} mt={0.5}>
          <CodeBlock code={snippet} maxHeight="sm" />
        </Box>
      ) : null}
    </Box>
  );
}

function ToolCallInspectorCards({
  calls,
}: {
  readonly calls: ReadonlyArray<A4ContextStructuredToolCall>;
}) {
  return (
    <Box direction="column" gap={2}>
      {calls.map((call) => (
        <Box
          key={call.id}
          direction="column"
          border="all"
          rounded="md"
          surface="card"
          overflow="hidden"
        >
          <Box
            direction="row"
            wrap
            align="center"
            justify="between"
            gap={2}
            border="bottom"
            surface="muted"
            px={2.5}
            py={1.5}
          >
            <Box direction="row" align="center" gap={1.5} minW0>
              <Text font="mono" size="xs" weight="semibold" truncate>
                {call.name}
              </Text>
              {call.wrapperToolName ? (
                <Badge tone="muted" size="3xs">
                  via {call.wrapperToolName}
                </Badge>
              ) : null}
            </Box>

            <Box direction="row" wrap align="center" gap={1}>
              <Badge tone={originBadgeTone(call.originKind)} size="3xs">
                {call.originLabel}
              </Badge>
              <Badge tone={exposureBadgeTone(call.exposureKind)} size="3xs">
                {call.exposureLabel}
              </Badge>
            </Box>
          </Box>

          {call.argsEntries.length === 0 ? (
            <Box px={2.5} py={2}>
              <Text font="mono" size="3xs" tone="muted">
                No arguments
              </Text>
            </Box>
          ) : (
            <Box direction="column" divideY>
              {call.argsEntries.map((arg) => (
                <Box
                  key={arg.key}
                  direction={arg.isMultiline ? "column" : "row"}
                  align={arg.isMultiline ? "stretch" : "baseline"}
                  gap={arg.isMultiline ? 1 : 2}
                  px={2.5}
                  py={1.5}
                >
                  <Text font="mono" size="2xs" tone="muted" selectAll>
                    {arg.key}
                  </Text>
                  {arg.isMultiline ? (
                    <CodeBlock code={arg.valueText} maxHeight="md" />
                  ) : (
                    <Text font="mono" size="2xs" wrap="break-all">
                      {arg.valueText}
                    </Text>
                  )}
                </Box>
              ))}
            </Box>
          )}
        </Box>
      ))}
    </Box>
  );
}

function ContextBlockEditorRow({
  item,
  lineNumber,
  expanded,
  rawMode,
  highlighted,
  onToggle,
}: {
  readonly item: A4ContextBlockItem;
  readonly lineNumber: number;
  readonly expanded: boolean;
  readonly rawMode: boolean;
  readonly highlighted: boolean;
  readonly onToggle: () => void;
}) {
  const hasDiff =
    item.diagnostic?.diffBefore !== undefined && item.diagnostic.diffAfter !== undefined;
  const hasToolCalls = item.toolCalls !== undefined && item.toolCalls.length > 0;
  const hasDistinctRawRecord = item.rawRecord !== undefined && item.rawRecord !== item.content;
  const [detailTab, setDetailTab] = useState<string>(
    hasToolCalls ? "panel" : hasDiff ? "diff" : "content",
  );
  const effectiveTab = rawMode
    ? hasDistinctRawRecord
      ? "raw"
      : "content"
    : detailTab === "panel" && !hasToolCalls
      ? hasDiff
        ? "diff"
        : "content"
      : detailTab === "diff" && !hasDiff
        ? "content"
        : detailTab === "raw" && !hasDistinctRawRecord
          ? "content"
          : detailTab;

  const isError = item.diagnostic?.severity === "error";
  const isDuplicateWarning = item.diagnostic?.code === "duplicate_injection";
  const isVaryingNotice = item.diagnostic?.code === "varying_injection";
  const isWarning = item.diagnostic?.severity === "warning" && !isVaryingNotice;
  const isModelOutput = isModelOutputCategory(item.category);
  const showOpen = expanded || rawMode;

  const diffLines =
    showOpen && effectiveTab === "diff" && hasDiff
      ? computeInlineDiffLines(item.diagnostic?.diffBefore ?? "", item.diagnostic?.diffAfter ?? "")
      : [];

  const tokenDisplay = formatDirectionalBlockTokens(
    item.tokens,
    item.tokenPrecision,
    item.category,
  );
  const mutationCount = item.diagnostic?.mutationCount ?? 1;
  const lostText = item.diagnostic?.lostReuseTokens
    ? formatCompactTokens(item.diagnostic.lostReuseTokens)
    : null;

  const detailTabItems: A4TabOption[] = [];
  if (hasToolCalls) detailTabItems.push({ value: "panel", label: "Inspector" });
  if (hasDiff) detailTabItems.push({ value: "diff", label: "Diff" });
  detailTabItems.push({ value: "content", label: hasToolCalls ? "Raw JSON" : "Raw text" });
  if (hasDistinctRawRecord) detailTabItems.push({ value: "raw", label: "JSONL" });

  return (
    <Box
      itemId={item.id}
      direction="column"
      border={isError || isWarning ? "left-metric-anomaly" : "bottom"}
      surface={
        isError || isWarning ? "metric-anomaly" : isModelOutput ? "metric-output-tint" : "none"
      }
      highlighted={highlighted}
    >
      <Tooltip
        side="left"
        sideOffset={8}
        variant="code"
        disabled={showOpen}
        label={<BlockHoverPreviewCard item={item} lineNumber={lineNumber} />}
      >
        <Box
          as="button"
          direction="row"
          align="center"
          gap={1.5}
          px={2}
          py={1}
          fullWidth
          hoverable
          onClick={onToggle}
        >
          <Text
            font="mono"
            size="3xs"
            tone={showOpen ? "default" : "subtle"}
            weight={showOpen ? "semibold" : "normal"}
            align="right"
            widthPreset="line-num"
            tabularNums
            selectNone
          >
            {String(lineNumber).padStart(2, "0")}
          </Text>

          <CategoryGlyph category={item.category} />

          <Box flex="1" minW0>
            <Text size="xs" truncate>
              {item.category === "injected" && item.injectorTag ? (
                <Text font="mono" size="2xs" tone="muted" mr={1.5}>
                  {item.injectorTag} ·
                </Text>
              ) : null}
              <Text
                size="xs"
                weight={isError ? "medium" : "normal"}
                decoration={isError ? "wavy-anomaly" : "none"}
              >
                {item.title}
              </Text>
              {item.subtitle ? (
                <Text font="mono" size="2xs" tone="subtle" ml={1.5}>
                  {item.subtitle}
                </Text>
              ) : null}
            </Text>
          </Box>

          {item.diagnostic ? (
            <Badge
              tone={
                isError || isDuplicateWarning
                  ? "metric-anomaly"
                  : item.diagnostic.code === "compaction_rewrite"
                    ? "metric-hit"
                    : "muted"
              }
              size="3xs"
              tabularNums
            >
              {item.diagnostic.code === "prefix_mutated"
                ? lostText
                  ? `!${mutationCount}x · -${lostText}`
                  : `!${mutationCount}x`
                : item.diagnostic.code === "duplicate_injection"
                  ? `\u00d7${mutationCount}`
                  : item.diagnostic.code === "varying_injection"
                    ? `~${mutationCount}`
                    : item.diagnostic.code === "compaction_rewrite"
                      ? "Compact"
                      : "Large"}
            </Badge>
          ) : null}

          <Text
            font="mono"
            size="2xs"
            weight="medium"
            align="right"
            widthPreset="tok-col"
            tabularNums
            tone={isModelOutput ? "metric-output" : "metric-input"}
          >
            {tokenDisplay}
          </Text>
        </Box>
      </Tooltip>

      {showOpen ? (
        <Box direction="column" gap={1.5} border="top" surface="subtle" px={3} py={2}>
          {item.diagnostic ? (
            <Alert
              tone={item.diagnostic.code === "compaction_rewrite" ? "metric-hit" : "metric-anomaly"}
              title={item.diagnostic.headline}
            >
              {item.diagnostic.detail}
            </Alert>
          ) : null}

          <Box direction="row" align="center" justify="between" gap={2}>
            <Tabs
              variant="inline"
              value={effectiveTab}
              onChange={setDetailTab}
              items={detailTabItems}
            />
            <Box direction="row" align="center" gap={2}>
              <Text font="mono" size="3xs" tone="muted">
                {item.originalCharCount.toLocaleString("en-US")} chars ·{" "}
                {item.contentHash.slice(0, 8)}
              </Text>
              <CopyButton
                text={effectiveTab === "raw" && item.rawRecord ? item.rawRecord : item.content}
              />
            </Box>
          </Box>

          {effectiveTab === "panel" && item.toolCalls ? (
            <ToolCallInspectorCards calls={item.toolCalls} />
          ) : effectiveTab === "diff" && hasDiff ? (
            <DiffBlock lines={diffLines} />
          ) : (
            <CodeBlock
              code={effectiveTab === "raw" && item.rawRecord ? item.rawRecord : item.content}
              maxHeight="lg"
            />
          )}
        </Box>
      ) : null}
    </Box>
  );
}

function CallCheckpointRow({
  call,
  idleSecondsSincePrevCall,
  compactOnly,
  highlighted,
  onJumpToBlock,
}: {
  readonly call: A4ContextCallCheckpointItem;
  readonly idleSecondsSincePrevCall?: number;
  readonly compactOnly: boolean;
  readonly highlighted: boolean;
  readonly onJumpToBlock: (blockId: string) => void;
}) {
  const segments = computeCallBarSegments(call);
  const isBust = call.anomaly?.kind === "cache_bust";
  const isCompaction = call.anomaly?.kind === "compaction_reset";
  const hitPctText = formatHitPercent(call.cacheHitRate);
  const cachedText = formatCompactTokens(call.cachedReadTokens);
  const newText = formatCompactTokens(call.uncachedNewTokens + call.cacheWriteTokens);
  const outText = formatCompactTokens(call.outputTokens);
  const timeParts = formatCallTimestampParts(call.timestamp, idleSecondsSincePrevCall);

  return (
    <Box
      itemId={call.id}
      direction="column"
      gap={1}
      px={2.5}
      py={1.5}
      border={isBust ? "bottom-metric-anomaly" : isCompaction ? "bottom-metric-hit" : "bottom"}
      surface={
        isBust ? "metric-anomaly" : isCompaction ? "metric-hit" : compactOnly ? "card" : "muted"
      }
      hoverable={compactOnly}
      highlighted={highlighted}
    >
      <Box direction="row" wrap align="center" justify="between" gap={2}>
        <Box direction="row" align="center" gap={1.5} minW0>
          <ZapIcon
            className={
              isBust
                ? "size-3 shrink-0 text-metric-anomaly"
                : isCompaction
                  ? "size-3 shrink-0 text-metric-hit"
                  : "size-3 shrink-0 text-muted-foreground"
            }
          />
          <Text
            font="mono"
            size="2xs"
            weight="semibold"
            tabularNums
            tone={isBust ? "metric-anomaly" : "default"}
          >
            Call #{call.callNumber}
          </Text>
          {call.model ? (
            <Text font="mono" size="3xs" tone="muted" truncate widthPreset="model-name">
              {call.model}
            </Text>
          ) : null}
          {timeParts ? (
            <Tooltip side="top" label={timeParts.fullTooltip}>
              <Box direction="row" align="center" gap={1} flex="shrink-0">
                <Text font="mono" size="3xs" tone="subtle" tabularNums>
                  · {timeParts.shortTime}
                </Text>
                {timeParts.idleGapBadge ? (
                  <Text font="mono" size="3xs" tone="metric-anomaly" tabularNums>
                    ({timeParts.idleGapBadge})
                  </Text>
                ) : null}
              </Box>
            </Tooltip>
          ) : null}
        </Box>

        <Box direction="row" align="center" gap={2}>
          <ProgressBar
            width="compact"
            tooltip={`Cache hit ${cachedText}, new input +${newText}, model output ->${outText}`}
            segments={[
              { key: "hit", percent: segments.cachedPercent, tone: "metric-hit" },
              { key: "in", percent: segments.newInputPercent, tone: "metric-input" },
              { key: "out", percent: segments.outputPercent, tone: "metric-output" },
            ]}
          />
          <Text
            font="mono"
            size="3xs"
            tabularNums
            weight={isBust ? "semibold" : "normal"}
            tone={isBust ? "metric-anomaly" : call.cacheHitRate > 0 ? "metric-hit" : "muted"}
          >
            Hit {hitPctText} ({cachedText})
          </Text>
          <Text font="mono" size="3xs" tabularNums tone="metric-input">
            +{newText}
          </Text>
          <Text font="mono" size="3xs" tabularNums tone="metric-output">
            {"\u2192"}
            {outText}
          </Text>
        </Box>
      </Box>

      {call.anomaly ? (
        <Alert
          tone={isBust ? "metric-anomaly" : "metric-hit"}
          title={call.anomaly.headline}
          action={
            call.anomaly.culpritBlockId ? (
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  if (call.anomaly?.culpritBlockId) {
                    onJumpToBlock(call.anomaly.culpritBlockId);
                  }
                }}
              >
                <ArrowUpIcon className="size-2.5 shrink-0" />
                <Text font="mono" size="3xs">
                  Culprit
                </Text>
              </Button>
            ) : undefined
          }
        >
          {call.anomaly.detail}
        </Alert>
      ) : null}
    </Box>
  );
}

interface FetchSnapshotState {
  readonly fetchedKey: string;
  readonly threadId: string;
  readonly report: A4ContextInspectionReport | null;
  readonly error: string | null;
}

function ContextInspectorPanel() {
  const { threadId, environmentId, isThreadActive, visible } = usePanelContext();
  const callRpc = usePluginRpc();

  const [snapshot, setSnapshot] = useState<FetchSnapshotState>({
    fetchedKey: "",
    threadId: "",
    report: null,
    error: null,
  });
  const [tier, setTier] = useState<A4ContextViewTier>("spine");
  const [searchQuery, setSearchQuery] = useState("");
  const [showMethodology, setShowMethodology] = useState(false);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [scrollTargetId, setScrollTargetId] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const requestKey = `${environmentId}:${threadId}:${isThreadActive ? "active" : "idle"}:${refreshNonce}`;
  const activeReport = snapshot.threadId === threadId ? snapshot.report : null;
  const activeError = snapshot.threadId === threadId ? snapshot.error : null;
  const isInitialLoading =
    activeReport === null && activeError === null && snapshot.fetchedKey !== requestKey;

  useEffect(() => {
    if (!visible || !threadId) return;
    let cancelled = false;
    void callRpc<{ readonly report?: A4ContextInspectionReport }>("inspectThread", {
      threadId,
    }).then(
      (res) => {
        if (cancelled) return;
        if (!res?.report) {
          setSnapshot((prev) => ({
            fetchedKey: requestKey,
            threadId,
            report: prev.threadId === threadId ? prev.report : null,
            error: "Missing context report payload.",
          }));
          return;
        }
        setSnapshot({
          fetchedKey: requestKey,
          threadId,
          report: res.report,
          error: null,
        });
      },
      (err: unknown) => {
        if (cancelled) return;
        setSnapshot((prev) => ({
          fetchedKey: requestKey,
          threadId,
          report: prev.threadId === threadId ? prev.report : null,
          error: err instanceof Error ? err.message : String(err),
        }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [visible, requestKey, threadId, callRpc]);

  const toggleExpanded = (id: string) => {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const scrollToItem = (targetId: string, alsoExpand = false) => {
    if (tier === "calls" && targetId.startsWith("block-")) {
      setTier("spine");
    }
    if (alsoExpand) {
      setExpandedIds((current) => {
        const next = new Set(current);
        next.add(targetId);
        return next;
      });
    }
    setHighlightedId(targetId);
    setScrollTargetId(targetId);
  };

  const allNumberedEntries = activeReport ? deriveNumberedSpineEntries(activeReport.items) : [];
  const numberedEntries = filterNumberedSpineEntries(allNumberedEntries, tier, searchQuery);
  const rulerMarks = computeOverviewRulerMarks(numberedEntries);

  const summary = activeReport?.summary ?? null;
  const grandTotal = summary ? summary.totalPromptTokens + summary.totalOutputTokens : 0;
  const hitWidthPct =
    summary && grandTotal > 0 ? (summary.totalCachedReadTokens / grandTotal) * 100 : 0;
  const newWidthPct =
    summary && grandTotal > 0
      ? ((summary.totalUncachedNewTokens + summary.totalCacheWriteTokens) / grandTotal) * 100
      : 0;
  const outWidthPct = summary && grandTotal > 0 ? Math.max(0, 100 - hitWidthPct - newWidthPct) : 0;

  const tierTabs: ReadonlyArray<A4TabOption> = [
    { value: "calls", label: "1·Calls" },
    { value: "spine", label: "2·Spine" },
    {
      value: "issues",
      label:
        summary && summary.anomalyCount > 0 ? `3·Issues (${summary.anomalyCount})` : "3·Issues",
      tone: summary && summary.anomalyCount > 0 ? "metric-anomaly" : "default",
    },
    { value: "raw", label: "4·Raw" },
  ];

  return (
    <Box direction="column" fullHeight minH0 surface="card">
      <Box direction="column" flex="shrink-0" border="bottom" px={3} py={2}>
        <Box direction="row" align="center" justify="between" gap={2}>
          <Box direction="row" wrap align="center" gapX={3} gapY={1} minW0>
            <Box direction="row" align="center" gap={1.5}>
              <Badge tone="metric-hit" size="3xs">
                Hit
              </Badge>
              <Text font="mono" size="2xs" weight="semibold" tone="metric-hit" tabularNums>
                {summary ? formatHitPercent(summary.overallCacheHitRate) : "-"}
              </Text>
              {summary ? (
                <Text font="mono" size="2xs" tone="muted" tabularNums>
                  ({formatCompactTokens(summary.totalCachedReadTokens)})
                </Text>
              ) : null}
            </Box>

            <Box direction="row" align="center" gap={1.5}>
              <Badge tone="metric-input" size="3xs">
                In
              </Badge>
              <Text font="mono" size="2xs" weight="medium" tone="metric-input" tabularNums>
                {summary
                  ? `+${formatCompactTokens(
                      summary.totalUncachedNewTokens + summary.totalCacheWriteTokens,
                    )}`
                  : "-"}
              </Text>
            </Box>

            <Box direction="row" align="center" gap={1.5}>
              <Badge tone="metric-output" size="3xs">
                Out
              </Badge>
              <Text font="mono" size="2xs" weight="medium" tone="metric-output" tabularNums>
                {summary ? `\u2192${formatCompactTokens(summary.totalOutputTokens)}` : "-"}
              </Text>
            </Box>

            {summary && summary.totalLostReuseTokens > 0 ? (
              <Badge tone="metric-anomaly" size="2xs">
                <AlertTriangleIcon className="size-3 shrink-0" />
                <Text font="mono" size="3xs" weight="medium" tone="metric-anomaly">
                  Lost {formatCompactTokens(summary.totalLostReuseTokens)} reuse
                </Text>
              </Badge>
            ) : null}
          </Box>

          <Box direction="row" align="center" gap={0.5} flex="shrink-0">
            <Button
              ariaLabel="Probe methodology"
              variant="ghost-muted"
              size="icon-xs"
              onClick={() => setShowMethodology((v) => !v)}
            >
              <InfoIcon className="size-3.5 shrink-0" />
            </Button>
            <Button
              ariaLabel="Refresh context snapshot"
              variant="ghost-muted"
              size="icon-xs"
              onClick={() => setRefreshNonce((n) => n + 1)}
            >
              <RefreshCwIcon className="size-3.5 shrink-0" />
            </Button>
          </Box>
        </Box>

        <Box mt={1.5}>
          <ProgressBar
            segments={[
              { key: "hit", percent: hitWidthPct, tone: "metric-hit" },
              { key: "in", percent: newWidthPct, tone: "metric-input" },
              { key: "out", percent: outWidthPct, tone: "metric-output" },
            ]}
          />
        </Box>

        {showMethodology && summary ? (
          <Box
            direction="column"
            gap={1}
            mt={2}
            border="all"
            rounded="md"
            surface="muted"
            px={2.5}
            py={2}
          >
            <Box direction="row" wrap align="center" justify="between" gap={1}>
              <Text size="2xs" weight="medium">
                {summary.sourceLabel}
              </Text>
              <Text font="mono" size="3xs" tone="muted">
                {summary.totalCalls} calls · Window{" "}
                {formatCompactTokens(summary.latestContextWindowTokens)} tok
              </Text>
            </Box>
            <Text size="2xs" tone="muted" leading="relaxed">
              {summary.probeMethodology}
            </Text>
            <Text font="mono" size="3xs" tone="muted">
              Colorblind-safe palette: sky-blue (+N) = input, magenta-purple ({"->"}N) = output,
              teal = cache hit, vermilion = cache anomaly.
            </Text>
            {summary.duplicateInjectionCount > 0 ? (
              <Text font="mono" size="3xs" tone="metric-anomaly">
                Detected {summary.duplicateInjectionCount} duplicate prompt injections (+
                {formatCompactTokens(summary.duplicateInjectionTokens)} tok)
              </Text>
            ) : null}
          </Box>
        ) : null}

        <Box direction="row" wrap align="center" justify="between" gap={2} mt={2}>
          <Tabs
            ariaLabel="Context detail tiers"
            value={tier}
            onChange={(val) => setTier(val as A4ContextViewTier)}
            items={tierTabs}
          />
          <Box widthPreset="search-box">
            <Input
              size="sm"
              type="search"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Filter blocks or tools..."
            />
          </Box>
        </Box>
      </Box>

      <Box direction="row" flex="1" minH0>
        <ScrollArea scrollToItemId={scrollTargetId}>
          {isInitialLoading ? (
            <Box direction="row" align="center" justify="center" gap={2} py={8}>
              <Spinner />
              <Text size="xs" tone="muted">
                Inspecting context spine...
              </Text>
            </Box>
          ) : activeError ? (
            <Box p={3}>
              <Alert tone="error" title="Context inspection failed">
                {activeError}
              </Alert>
            </Box>
          ) : numberedEntries.length === 0 ? (
            <Box direction="column" align="center" justify="center" gap={1} px={6} py={8}>
              <Text size="xs" tone="muted" align="center">
                {tier === "issues"
                  ? "No prefix mutations, duplicate injections, or cache busts detected."
                  : "No matching context entries for this thread yet."}
              </Text>
              {summary ? (
                <Text font="mono" size="3xs" tone="subtle">
                  {summary.sourceLabel}
                </Text>
              ) : null}
            </Box>
          ) : (
            <Box direction="column" pb={8}>
              {numberedEntries.map((entry) =>
                entry.kind === "block" ? (
                  <ContextBlockEditorRow
                    key={entry.item.id}
                    item={entry.item}
                    lineNumber={entry.lineNumber}
                    expanded={expandedIds.has(entry.item.id)}
                    rawMode={tier === "raw"}
                    highlighted={highlightedId === entry.item.id}
                    onToggle={() => toggleExpanded(entry.item.id)}
                  />
                ) : (
                  <CallCheckpointRow
                    key={entry.item.id}
                    call={entry.item}
                    idleSecondsSincePrevCall={entry.idleSecondsSincePrevCall}
                    compactOnly={tier === "calls"}
                    highlighted={highlightedId === entry.item.id}
                    onJumpToBlock={(blockId) => scrollToItem(blockId, true)}
                  />
                ),
              )}
            </Box>
          )}
        </ScrollArea>

        <OverviewRuler
          marks={rulerMarks}
          ariaLabel="Anomaly overview ruler"
          onSelectMark={(itemId) => scrollToItem(itemId, itemId.startsWith("block-"))}
        />
      </Box>
    </Box>
  );
}

export default definePanel(ContextInspectorPanel);
