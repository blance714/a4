export type A4ContextSourceTier =
  | "claude-wire-jsonl"
  | "antigravity-transcript-jsonl"
  | "codex-session-jsonl"
  | "t3-projection-fallback";

export type A4ContextBlockCategory =
  | "system"
  | "tools"
  | "injected"
  | "user"
  | "thinking"
  | "tool_call"
  | "tool_result"
  | "assistant";

export type A4ContextTokenPrecision = "exact" | "inferred-base" | "estimated";

export type A4ContextDiagnosticSeverity = "warning" | "error";

export type A4ContextDiagnosticCode =
  | "prefix_mutated"
  | "duplicate_injection"
  | "varying_injection"
  | "compaction_rewrite"
  | "oversized_block";

export interface A4ContextBlockDiagnostic {
  readonly severity: A4ContextDiagnosticSeverity;
  readonly code: A4ContextDiagnosticCode;
  readonly headline: string;
  readonly detail: string;
  readonly mutationCount?: number;
  readonly lostReuseTokens?: number;
  readonly previousBlockId?: string;
  readonly diffBefore?: string;
  readonly diffAfter?: string;
}

export type A4ToolOriginKind = "provider-native" | "t3-mcp" | "external-mcp";

export type A4ToolExposureKind =
  | "native-builtin"
  | "eager-mcp"
  | "deferred-tool-search"
  | "lazy-file-schema"
  | "deferred-blind-call"
  | "cli-fallback";

export interface A4ContextToolArgEntry {
  readonly key: string;
  readonly valueText: string;
  readonly isMultiline: boolean;
}

export interface A4ContextStructuredToolCall {
  readonly id: string;
  readonly name: string;
  readonly wrapperToolName?: string;
  readonly mcpServerName?: string;
  readonly originKind: A4ToolOriginKind;
  readonly originLabel: string;
  readonly exposureKind: A4ToolExposureKind;
  readonly exposureLabel: string;
  readonly argsEntries: ReadonlyArray<A4ContextToolArgEntry>;
}

export interface A4ContextBlockItem {
  readonly kind: "block";
  readonly id: string;
  readonly sequence: number;
  readonly callNumber: number;
  readonly category: A4ContextBlockCategory;
  readonly injectorTag?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly timestamp?: string;
  readonly tokens: number;
  readonly tokenPrecision: A4ContextTokenPrecision;
  readonly content: string;
  readonly contentTruncated: boolean;
  readonly originalCharCount: number;
  readonly contentHash: string;
  readonly rawRecord?: string;
  readonly toolCalls?: ReadonlyArray<A4ContextStructuredToolCall>;
  readonly diagnostic?: A4ContextBlockDiagnostic;
}

export type A4ContextCallAnomalyKind = "cache_bust" | "compaction_reset";

export type A4ContextCacheBustCause =
  | "model_changed"
  | "prefix_mutated"
  | "ttl_expired"
  | "session_reconnected"
  | "compaction_reset"
  | "unexplained_bust";

export interface A4ContextCallAnomaly {
  readonly kind: A4ContextCallAnomalyKind;
  readonly cause: A4ContextCacheBustCause;
  readonly headline: string;
  readonly detail: string;
  readonly previousHitRate: number;
  readonly currentHitRate: number;
  readonly lostReuseTokens: number;
  readonly idleDurationSeconds?: number;
  readonly previousModel?: string;
  readonly currentModel?: string;
  readonly culpritBlockId?: string;
}

export interface A4ContextCallCheckpointItem {
  readonly kind: "call";
  readonly id: string;
  readonly sequence: number;
  readonly callNumber: number;
  readonly timestamp?: string;
  readonly model?: string;
  readonly totalPromptTokens: number;
  readonly cachedReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly uncachedNewTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly cacheHitRate: number;
  readonly metricsExact: boolean;
  readonly anomaly?: A4ContextCallAnomaly;
}

export type A4ContextSpineItem = A4ContextBlockItem | A4ContextCallCheckpointItem;

export interface A4ContextOverviewSummary {
  readonly threadId: string;
  readonly driver: string | null;
  readonly nativeSessionId: string | null;
  readonly sourceTier: A4ContextSourceTier;
  readonly sourceLabel: string;
  readonly probeMethodology: string;
  readonly sourceFileName: string | null;
  readonly totalCalls: number;
  readonly totalPromptTokens: number;
  readonly totalCachedReadTokens: number;
  readonly totalCacheWriteTokens: number;
  readonly totalUncachedNewTokens: number;
  readonly totalOutputTokens: number;
  readonly overallCacheHitRate: number;
  readonly latestContextWindowTokens: number;
  readonly totalLostReuseTokens: number;
  readonly duplicateInjectionCount: number;
  readonly duplicateInjectionTokens: number;
  readonly prefixMutationCount: number;
  readonly cacheBustCount: number;
  readonly compactionCount: number;
  readonly anomalyCount: number;
}

export type A4ContextViewTier = "calls" | "spine" | "issues" | "raw";

export interface A4ContextInspectionReport {
  readonly generatedAt: string;
  readonly summary: A4ContextOverviewSummary;
  readonly items: ReadonlyArray<A4ContextSpineItem>;
  readonly itemsTruncated: boolean;
}
