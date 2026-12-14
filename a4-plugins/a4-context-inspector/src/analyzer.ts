// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone zero-dependency A4 plugin Worker source.
import * as NodeCrypto from "node:crypto";
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  A4RpcSessionDirs,
  A4ThreadReadProviderThreadSnapshot,
  A4ThreadReadSnapshot,
} from "../../../a4-sdk/index.d.ts";

import type {
  A4ContextBlockCategory,
  A4ContextBlockDiagnostic,
  A4ContextBlockItem,
  A4ContextCallAnomaly,
  A4ContextCallCheckpointItem,
  A4ContextInspectionReport,
  A4ContextSourceTier,
  A4ContextSpineItem,
  A4ContextStructuredToolCall,
  A4ContextTokenPrecision,
  A4ContextToolArgEntry,
  A4ToolExposureKind,
  A4ToolOriginKind,
} from "./types.ts";

const MAX_BLOCK_PREVIEW_CHARS = 8_000;
const MAX_DIFF_SNAPSHOT_CHARS = 4_000;
const MAX_RAW_RECORD_CHARS = 4_000;
const MAX_TOOL_ARG_VALUE_CHARS = 1_600;
const MAX_SPINE_ITEMS = 2_400;
const OVERSIZED_TOOL_RESULT_TOKENS = 6_000;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._:-]+$/u;

const T3_EAGER_CORE_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  "task_cancel",
  "tool_search",
  "tool_call",
]);

const T3_KNOWN_EXACT_TOOLS: ReadonlySet<string> = new Set([
  ...T3_EAGER_CORE_TOOLS,
  "html_preview",
  "html_render",
  "request_secret",
  "create_threads",
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
  "run_scheduled_task_now",
  "link_pull_request",
  "link_pull_requests",
  "watch_pull_request",
  "unwatch_pull_request",
  "ci_logs",
  "ci_rerun",
  "create_issue",
  "read_issue",
  "list_issues",
  "list_thread_issues",
  "link_issue",
  "unlink_issue",
  "comment_on_issue",
  "set_issue_state",
]);

const T3_KNOWN_PREFIXES = [
  "t3_thread_",
  "t3_project_",
  "t3_worktree_",
  "t3_environment_",
  "t3_mcp_",
  "preview_",
  "device_",
  "pull_request_",
] as const;

function isT3McpToolName(toolName: string): boolean {
  if (T3_KNOWN_EXACT_TOOLS.has(toolName)) return true;
  return T3_KNOWN_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function shortSha256(text: string): string {
  return NodeCrypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) <= 0x7f) {
      asciiChars += 1;
    } else {
      nonAsciiChars += 1;
    }
  }
  return Math.max(1, Math.round(asciiChars / 3.85 + nonAsciiChars * 0.68));
}

function truncatePreview(
  text: string,
  limit = MAX_BLOCK_PREVIEW_CHARS,
): {
  readonly content: string;
  readonly truncated: boolean;
  readonly originalCharCount: number;
} {
  if (text.length <= limit) {
    return { content: text, truncated: false, originalCharCount: text.length };
  }
  const headChars = Math.floor(limit * 0.72);
  const tailChars = limit - headChars;
  return {
    content: `${text.slice(0, headChars)}\n\n... [omitted ${text.length - limit} chars] ...\n\n${text.slice(text.length - tailChars)}`,
    truncated: true,
    originalCharCount: text.length,
  };
}

function safeJsonPreview(value: unknown, limit = MAX_RAW_RECORD_CHARS): string {
  const serialized = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
  return truncatePreview(serialized, limit).content;
}

function singleLineSnippet(raw: string, maxChars = 160): string {
  const line =
    raw
      .split("\n")
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0) ?? "";
  return line.length > maxChars ? `${line.slice(0, maxChars)}…` : line;
}

function formatArgEntries(rawArgs: unknown): ReadonlyArray<A4ContextToolArgEntry> {
  if (!isPlainRecord(rawArgs)) {
    if (typeof rawArgs === "string" && rawArgs.trim().length > 0) {
      try {
        const parsed: unknown = JSON.parse(rawArgs);
        if (isPlainRecord(parsed)) return formatArgEntries(parsed);
      } catch {
        const preview = truncatePreview(rawArgs, MAX_TOOL_ARG_VALUE_CHARS).content;
        return [{ key: "input", valueText: preview, isMultiline: preview.includes("\n") }];
      }
    }
    return [];
  }

  const entries: A4ContextToolArgEntry[] = [];
  for (const [key, val] of Object.entries(rawArgs)) {
    if (val === undefined) continue;
    const rawStr =
      typeof val === "string"
        ? val
        : typeof val === "number" || typeof val === "boolean" || val === null
          ? String(val)
          : (JSON.stringify(val, null, 2) ?? "");
    const valueText = truncatePreview(rawStr, MAX_TOOL_ARG_VALUE_CHARS).content;
    entries.push({
      key,
      valueText,
      isMultiline: valueText.includes("\n") || valueText.length > 88,
    });
  }
  return entries;
}

function basenameOfPath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/gu, "/").replace(/\/+$/u, "");
  const slashIdx = normalized.lastIndexOf("/");
  return slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
}

class ToolExposureTracker {
  private readonly driverLabel: string;
  private readonly searchedTools = new Set<string>();
  private readonly lazyReadSchemas = new Set<string>();
  private readonly initialShapeTools = new Set<string>();
  private initialShapeRecorded = false;
  private awaitingToolSearchOutput = false;

  public constructor(driverLabel: string) {
    this.driverLabel = driverLabel;
  }

  public recordShapeTools(toolNames: ReadonlyArray<string>): void {
    if (!this.initialShapeRecorded) {
      this.initialShapeRecorded = true;
      for (const name of toolNames) {
        this.initialShapeTools.add(name);
      }
    }
  }

  public observeToolResultText(text: string): void {
    if (!this.awaitingToolSearchOutput) return;
    this.awaitingToolSearchOutput = false;
    for (const match of text.matchAll(/"name"\s*:\s*"([A-Za-z0-9_:-]+)"/gu)) {
      if (match[1]) this.searchedTools.add(match[1]);
    }
    for (const match of text.matchAll(
      /\b(mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_:-]+|[a-z0-9]+_[a-z0-9_]+)\b/gu,
    )) {
      if (match[1]) this.searchedTools.add(match[1]);
    }
  }

  private recordSearchQuery(rawArgs: Record<string, unknown>): void {
    this.awaitingToolSearchOutput = true;
    const query =
      typeof rawArgs.query === "string"
        ? rawArgs.query
        : typeof rawArgs.pattern === "string"
          ? rawArgs.pattern
          : "";
    if (query.startsWith("select:")) {
      for (const item of query.slice("select:".length).split(",")) {
        const trimmed = item.trim();
        if (trimmed.length > 0) {
          this.searchedTools.add(trimmed);
          const stripped = trimmed.replace(/^mcp__[^_]+__/u, "");
          this.searchedTools.add(stripped);
        }
      }
    } else if (query.trim().length > 0) {
      for (const token of query.split(/[\s,]+/u)) {
        if (token.length > 2) this.searchedTools.add(token.trim());
      }
    }
  }

  private checkLazyMcpSchemaRead(rawArgs: Record<string, unknown>): void {
    const pathVal =
      typeof rawArgs.Path === "string"
        ? rawArgs.Path
        : typeof rawArgs.file_path === "string"
          ? rawArgs.file_path
          : "";
    const normalized = pathVal.replace(/\\/gu, "/");
    const mcpMatch = /\/mcp\/([^/]+)\/([^/]+)\.json$/u.exec(normalized);
    if (mcpMatch?.[1] && mcpMatch[2]) {
      this.lazyReadSchemas.add(`${mcpMatch[1]}:${mcpMatch[2]}`);
    }
  }

  public classifyCall(id: string, rawName: string, rawInput: unknown): A4ContextStructuredToolCall {
    const argsObj: Record<string, unknown> = isPlainRecord(rawInput)
      ? rawInput
      : typeof rawInput === "string"
        ? (() => {
            try {
              const p: unknown = JSON.parse(rawInput);
              return isPlainRecord(p) ? p : {};
            } catch {
              return {};
            }
          })()
        : {};

    if (rawName === "read_file" || rawName === "Read") {
      this.checkLazyMcpSchemaRead(argsObj);
    }
    if (
      rawName === "tool_search" ||
      rawName === "ToolSearch" ||
      rawName === "mcp__t3-code__tool_search"
    ) {
      this.recordSearchQuery(argsObj);
    }

    if (rawName === "call_mcp_tool") {
      const serverName = typeof argsObj.ServerName === "string" ? argsObj.ServerName : "mcp";
      const toolName = typeof argsObj.ToolName === "string" ? argsObj.ToolName : "unknown_tool";
      const innerArgs = isPlainRecord(argsObj.Arguments) ? argsObj.Arguments : argsObj;

      if (toolName === "tool_search") {
        this.recordSearchQuery(innerArgs);
      }
      if (toolName === "tool_call" && typeof innerArgs.name === "string") {
        const targetTool = innerArgs.name;
        const targetArgs = innerArgs.arguments ?? {};
        const wasSearched = this.searchedTools.has(targetTool);
        return {
          id,
          name: targetTool,
          wrapperToolName: "call_mcp_tool -> tool_call",
          mcpServerName: serverName,
          originKind:
            serverName === "t3-code" || isT3McpToolName(targetTool) ? "t3-mcp" : "external-mcp",
          originLabel: serverName === "t3-code" ? "T3 MCP" : `MCP (${serverName})`,
          exposureKind: wasSearched ? "deferred-tool-search" : "deferred-blind-call",
          exposureLabel: wasSearched ? "Deferred (via tool_search)" : "Deferred (catalog call)",
          argsEntries: formatArgEntries(targetArgs),
        };
      }

      const readSchema = this.lazyReadSchemas.has(`${serverName}:${toolName}`);
      return {
        id,
        name: toolName,
        wrapperToolName: "call_mcp_tool",
        mcpServerName: serverName,
        originKind:
          serverName === "t3-code" || isT3McpToolName(toolName) ? "t3-mcp" : "external-mcp",
        originLabel: serverName === "t3-code" ? "T3 MCP" : `MCP (${serverName})`,
        exposureKind: "lazy-file-schema",
        exposureLabel: readSchema ? "Lazy (schema file read)" : "Lazy (zero-schema call)",
        argsEntries: formatArgEntries(innerArgs),
      };
    }

    if (
      (rawName === "tool_call" || rawName === "mcp__t3-code__tool_call") &&
      typeof argsObj.name === "string"
    ) {
      const targetTool = argsObj.name;
      const wasSearched = this.searchedTools.has(targetTool);
      return {
        id,
        name: targetTool,
        wrapperToolName: "tool_call",
        mcpServerName: "t3-code",
        originKind: "t3-mcp",
        originLabel: "T3 MCP",
        exposureKind: wasSearched ? "deferred-tool-search" : "deferred-blind-call",
        exposureLabel: wasSearched ? "Deferred (via tool_search)" : "Deferred (catalog call)",
        argsEntries: formatArgEntries(argsObj.arguments ?? {}),
      };
    }

    const mcpNamespaceMatch = /^mcp__([^_]+(?:-[^_]+)*)__(.+)$/u.exec(rawName);
    if (mcpNamespaceMatch?.[1] && mcpNamespaceMatch[2]) {
      const serverName = mcpNamespaceMatch[1];
      const toolName = mcpNamespaceMatch[2];
      const originKind: A4ToolOriginKind =
        serverName === "t3-code" || isT3McpToolName(toolName) ? "t3-mcp" : "external-mcp";
      const originLabel = serverName === "t3-code" ? "T3 MCP" : `MCP (${serverName})`;

      let exposureKind: A4ToolExposureKind = "eager-mcp";
      let exposureLabel = "Eager MCP";
      if (this.initialShapeRecorded) {
        if (!this.initialShapeTools.has(rawName)) {
          exposureKind = "deferred-tool-search";
          exposureLabel = "Deferred (via ToolSearch)";
        }
      } else if (this.searchedTools.has(rawName) || this.searchedTools.has(toolName)) {
        exposureKind = "deferred-tool-search";
        exposureLabel = "Deferred (via ToolSearch)";
      } else if (serverName === "t3-code" && !T3_EAGER_CORE_TOOLS.has(toolName)) {
        exposureKind = "deferred-tool-search";
        exposureLabel = "Deferred MCP";
      }

      return {
        id,
        name: toolName,
        mcpServerName: serverName,
        originKind,
        originLabel,
        exposureKind,
        exposureLabel,
        argsEntries: formatArgEntries(rawInput),
      };
    }

    const commandStr =
      typeof argsObj.CommandLine === "string"
        ? argsObj.CommandLine
        : typeof argsObj.command === "string"
          ? argsObj.command
          : typeof argsObj.cmd === "string"
            ? argsObj.cmd
            : "";
    const cliBridgeMatch = /\bacp-mcp-call\s+([A-Za-z0-9_:-]+)/u.exec(commandStr);
    if (
      cliBridgeMatch?.[1] &&
      (rawName === "run_command" || rawName === "Bash" || rawName === "exec_command")
    ) {
      return {
        id,
        name: cliBridgeMatch[1],
        wrapperToolName: `${rawName} (acp-mcp-call)`,
        mcpServerName: "t3-code",
        originKind: "t3-mcp",
        originLabel: "T3 MCP (CLI)",
        exposureKind: "cli-fallback",
        exposureLabel: "CLI Fallback",
        argsEntries: formatArgEntries(rawInput),
      };
    }

    if (isT3McpToolName(rawName)) {
      const isCoreEager = T3_EAGER_CORE_TOOLS.has(rawName);
      return {
        id,
        name: rawName,
        mcpServerName: "t3-code",
        originKind: "t3-mcp",
        originLabel: "T3 MCP",
        exposureKind: isCoreEager ? "eager-mcp" : "deferred-tool-search",
        exposureLabel: isCoreEager ? "Eager MCP" : "Deferred (via tool_search)",
        argsEntries: formatArgEntries(rawInput),
      };
    }

    return {
      id,
      name: rawName,
      originKind: "provider-native",
      originLabel: `${this.driverLabel} Native`,
      exposureKind: "native-builtin",
      exposureLabel: "Built-in Schema",
      argsEntries: formatArgEntries(rawInput),
    };
  }
}

function summarizeToolCallsForRow(calls: ReadonlyArray<A4ContextStructuredToolCall>): {
  readonly title: string;
  readonly subtitle?: string;
} {
  if (calls.length === 0) return { title: "tool_call" };
  if (calls.length > 1) {
    return {
      title: `${calls.length} calls`,
      subtitle: calls.map((c) => c.name).join(", "),
    };
  }
  const single = calls[0];
  if (!single) return { title: "tool_call" };

  const argMap = new Map(single.argsEntries.map((entry) => [entry.key, entry.valueText] as const));
  const pathArg = argMap.get("Path") ?? argMap.get("file_path") ?? argMap.get("path");
  if (pathArg) {
    const base = basenameOfPath(pathArg);
    const startLine = argMap.get("StartLine") ?? argMap.get("offset");
    const endLine = argMap.get("EndLine");
    const range =
      startLine && endLine ? `:${startLine}-${endLine}` : startLine ? `:${startLine}` : "";
    return { title: single.name, subtitle: `${base}${range}` };
  }

  const summaryArg =
    argMap.get("toolSummary") ??
    argMap.get("description") ??
    argMap.get("query") ??
    argMap.get("pattern") ??
    argMap.get("CommandLine") ??
    argMap.get("command") ??
    argMap.get("cmd");
  if (summaryArg) {
    return { title: single.name, subtitle: singleLineSnippet(summaryArg, 120) };
  }

  return single.wrapperToolName
    ? { title: single.name, subtitle: `via ${single.wrapperToolName}` }
    : { title: single.name };
}

interface ExtractedPromptSegment {
  readonly slotKey: string | null;
  readonly category: A4ContextBlockCategory;
  readonly injectorTag?: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly content: string;
  readonly isCompactionSummary?: boolean;
}

function summarizeInjectedTagContent(tagKey: string, content: string): string | undefined {
  if (tagKey === "tag:runtime_info") {
    const harnessMatch = /through the ([A-Za-z0-9_-]+) harness, as ([A-Za-z0-9._-]+)/u.exec(
      content,
    );
    if (harnessMatch?.[1] && harnessMatch[2]) {
      return `${harnessMatch[1].toLowerCase()} · ${harnessMatch[2]}`;
    }
  }
  if (
    tagKey === "tag:t3_code_instructions" ||
    tagKey === "tag:t3_code_orchestration_instructions"
  ) {
    const modeMatch = /interaction mode:\s*([A-Za-z]+)/iu.exec(content);
    const hasCatalog = content.includes("<t3_deferred_tool_catalog>");
    const parts = [
      modeMatch?.[1] ? `${modeMatch[1]} mode` : "orchestration rules",
      ...(hasCatalog ? ["deferred catalog"] : []),
    ];
    return parts.join(" · ");
  }
  if (tagKey === "tag:additional_metadata") {
    const timeMatch = /current local time is:\s*([^\n<]+)/iu.exec(content);
    const imgMatch = /uploaded (\d+) image/iu.exec(content);
    const parts = [
      ...(timeMatch?.[1] ? [timeMatch[1].trim()] : []),
      ...(imgMatch?.[1] ? [`${imgMatch[1]} image(s)`] : []),
    ];
    if (parts.length > 0) return parts.join(" · ");
  }
  const stripped = content
    .replace(/^<[^>]+>/u, "")
    .replace(/<\/[^>]+>$/u, "")
    .trim();
  const line = singleLineSnippet(stripped, 120);
  return line.length > 0 ? line : undefined;
}

const INJECTED_TAG_PATTERNS: ReadonlyArray<{
  readonly regex: RegExp;
  readonly slotKey: string;
  readonly injector: "t3" | "harness";
  readonly title: string;
  readonly isCompactionSummary?: boolean;
}> = [
  {
    regex: /<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gu,
    slotKey: "tag:context_summary",
    injector: "harness",
    title: "<CONTEXT_SUMMARY>",
    isCompactionSummary: true,
  },
  {
    regex: /<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gu,
    slotKey: "tag:t3_code_instructions",
    injector: "t3",
    title: "<t3_code_instructions>",
  },
  {
    regex: /<t3_code_orchestration_instructions>[\s\S]*?<\/t3_code_orchestration_instructions>/gu,
    slotKey: "tag:t3_code_orchestration_instructions",
    injector: "t3",
    title: "<t3_code_orchestration_instructions>",
  },
  {
    regex: /<system-reminder>[\s\S]*?<\/system-reminder>/gu,
    slotKey: "tag:system_reminder",
    injector: "harness",
    title: "<system-reminder>",
  },
  {
    regex: /<runtime_info>[\s\S]*?<\/runtime_info>/gu,
    slotKey: "tag:runtime_info",
    injector: "t3",
    title: "<runtime_info>",
  },
  {
    regex: /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gu,
    slotKey: "tag:system_message",
    injector: "harness",
    title: "<SYSTEM_MESSAGE>",
  },
];

export function splitPromptIntoSegments(
  rawText: string,
  harnessTag = "harness",
): ReadonlyArray<ExtractedPromptSegment> {
  if (rawText.trim().length === 0) return [];
  const segments: ExtractedPromptSegment[] = [];
  let remaining = rawText;

  for (const descriptor of INJECTED_TAG_PATTERNS) {
    const matches = remaining.match(descriptor.regex);
    if (!matches) continue;
    for (const matched of matches) {
      const trimmed = matched.trim();
      const subtitle = summarizeInjectedTagContent(descriptor.slotKey, trimmed);
      segments.push({
        slotKey: descriptor.slotKey,
        category: "injected",
        injectorTag: descriptor.injector === "t3" ? "t3" : harnessTag,
        title: descriptor.title,
        ...(subtitle !== undefined ? { subtitle } : {}),
        content: trimmed,
        ...(descriptor.isCompactionSummary ? { isCompactionSummary: true } : {}),
      });
    }
    remaining = remaining.replace(descriptor.regex, "\n");
  }

  const unwrappedUser = remaining
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gu, (meta) => {
      const trimmed = meta.trim();
      const subtitle = summarizeInjectedTagContent("tag:additional_metadata", trimmed);
      segments.push({
        slotKey: null,
        category: "injected",
        injectorTag: harnessTag,
        title: "<ADDITIONAL_METADATA>",
        ...(subtitle !== undefined ? { subtitle } : {}),
        content: trimmed,
      });
      return "";
    })
    .replace(/^[\s]*<USER_REQUEST>[\s]*/u, "")
    .replace(/[\s]*<\/USER_REQUEST>[\s]*$/u, "")
    .replace(/^[\s]*<user_request>[\s]*/u, "")
    .replace(/[\s]*<\/user_request>[\s]*$/u, "")
    .trim();

  if (unwrappedUser.length > 0) {
    segments.push({
      slotKey: null,
      category: "user",
      title: singleLineSnippet(unwrappedUser, 140) || "User message",
      content: unwrappedUser,
    });
  }

  return segments;
}

function classifyAntigravitySystemNotice(rawContent: string): {
  readonly title: string;
  readonly subtitle?: string;
  readonly slotKey: string | null;
  readonly dedupeContent: string;
  readonly isRuntimeRestartNotice: boolean;
} {
  const strippedTimestamp = rawContent.replace(/\btimestamp=\S+\s*/gu, "").trim();
  if (rawContent.includes("stopped due to user force cancellation")) {
    return {
      title: "Subagents stopped",
      subtitle: "user force cancellation (session/close)",
      slotKey: "agy:system_notice:force_cancellation",
      dedupeContent: strippedTimestamp,
      isRuntimeRestartNotice: true,
    };
  }
  if (rawContent.includes("stopped due to server restart")) {
    return {
      title: "Subagents stopped",
      subtitle: "server restart",
      slotKey: "agy:system_notice:server_restart",
      dedupeContent: strippedTimestamp,
      isRuntimeRestartNotice: true,
    };
  }
  if (rawContent.includes("Task id ") && rawContent.includes("finished with result")) {
    const taskMatch = /Task id "[^/]*\/?([^"]+)"/u.exec(rawContent);
    const durMatch = /Duration:\s*([^\n]+)/u.exec(rawContent);
    const exitMatch = /Command exited with code (\d+)/u.exec(rawContent);
    const parts = [
      ...(taskMatch?.[1] ? [taskMatch[1]] : []),
      ...(exitMatch?.[1] ? [`exit ${exitMatch[1]}`] : []),
      ...(durMatch?.[1] ? [durMatch[1].trim()] : []),
    ];
    return {
      title: "Task wakeup",
      ...(parts.length > 0 ? { subtitle: parts.join(" · ") } : {}),
      slotKey: null,
      dedupeContent: strippedTimestamp,
      isRuntimeRestartNotice: false,
    };
  }
  return {
    title: "System notice",
    subtitle: singleLineSnippet(strippedTimestamp, 100),
    slotKey: "agy:system_notice:generic",
    dedupeContent: strippedTimestamp,
    isRuntimeRestartNotice: false,
  };
}

interface SlotTrackerEntry {
  readonly blockId: string;
  readonly hash: string;
  readonly snapshot: string;
  readonly occurrences: number;
  readonly mutations: number;
}

class SpineBuilder {
  private readonly items: A4ContextSpineItem[] = [];
  private readonly slots = new Map<string, SlotTrackerEntry>();
  private sequence = 0;
  private callNumber = 0;
  private prevCallPromptTokens = 0;
  private prevCallHitRate = 0;
  private prevCallModel: string | undefined;
  private prevCallEpochMs: number | null = null;
  private pendingMutatedBlockId: string | undefined;
  private pendingHasCompaction = false;
  private pendingHasRuntimeRestartNotice = false;

  public duplicateInjectionCount = 0;
  public duplicateInjectionTokens = 0;
  public prefixMutationCount = 0;
  public cacheBustCount = 0;
  public compactionCount = 0;
  public totalLostReuseTokens = 0;

  public get currentCallNumber(): number {
    return this.callNumber + 1;
  }

  public get visibleTokensBeforeFirstCall(): number {
    if (this.callNumber > 0) return 0;
    let sum = 0;
    for (const item of this.items) {
      if (item.kind === "block") sum += item.tokens;
    }
    return sum;
  }

  public prependInferredBaseBlock(tokens: number, detail: string): void {
    if (tokens <= 0) return;
    const block: A4ContextBlockItem = {
      kind: "block",
      id: "block-inferred-base",
      sequence: 0,
      callNumber: 1,
      category: "system",
      title: "System Base & Tools Schema",
      subtitle: "inferred from Call #1 total prompt",
      tokens,
      tokenPrecision: "inferred-base",
      content: detail,
      contentTruncated: false,
      originalCharCount: detail.length,
      contentHash: shortSha256(detail),
    };
    this.items.unshift(block);
  }

  public addBlock(input: {
    readonly category: A4ContextBlockCategory;
    readonly injectorTag?: string;
    readonly title: string;
    readonly subtitle?: string;
    readonly timestamp?: string;
    readonly content: string;
    readonly dedupeContent?: string;
    readonly tokens?: number;
    readonly tokenPrecision?: A4ContextTokenPrecision;
    readonly slotKey?: string | null;
    readonly isCompactionSummary?: boolean;
    readonly isRuntimeRestartNotice?: boolean;
    readonly toolCalls?: ReadonlyArray<A4ContextStructuredToolCall>;
    readonly rawRecord?: unknown;
  }): A4ContextBlockItem {
    this.sequence += 1;
    const id = `block-${this.sequence}`;
    const tokens = input.tokens ?? estimateTokens(input.content);
    const contentHash = shortSha256(input.content);
    const slotCompareText = input.dedupeContent ?? input.content;
    const slotCompareHash = shortSha256(slotCompareText);
    const preview = truncatePreview(input.content);
    let diagnostic: A4ContextBlockDiagnostic | undefined;

    if (input.isRuntimeRestartNotice) {
      this.pendingHasRuntimeRestartNotice = true;
    }

    if (input.isCompactionSummary) {
      this.pendingHasCompaction = true;
      diagnostic = {
        severity: "warning",
        code: "compaction_rewrite",
        headline: "Compaction summary replaced earlier conversation history",
        detail: "Prior context was condensed into a summary; the prefix KV-cache resets here.",
      };
    } else if (input.slotKey) {
      const prev = this.slots.get(input.slotKey);
      if (!prev) {
        this.slots.set(input.slotKey, {
          blockId: id,
          hash: slotCompareHash,
          snapshot: slotCompareText.slice(0, MAX_DIFF_SNAPSHOT_CHARS),
          occurrences: 1,
          mutations: 0,
        });
      } else if (prev.hash === slotCompareHash) {
        const nextOccurrences = prev.occurrences + 1;
        this.slots.set(input.slotKey, { ...prev, occurrences: nextOccurrences });
        this.duplicateInjectionCount += 1;
        this.duplicateInjectionTokens += tokens;
        diagnostic = {
          severity: tokens >= 400 ? "error" : "warning",
          code: "duplicate_injection",
          headline: `Duplicate injection (copy #${nextOccurrences}, +${tokens} tok)`,
          detail:
            "Identical payload was already injected earlier in this session and permanently accumulates in transcript history.",
          mutationCount: nextOccurrences,
          previousBlockId: prev.blockId,
        };
      } else {
        const nextOccurrences = prev.occurrences + 1;
        const nextMutations = prev.mutations + 1;
        const isPrefixSlot = input.category === "system" || input.category === "tools";
        if (isPrefixSlot) {
          this.prefixMutationCount += 1;
          this.pendingMutatedBlockId = id;
        } else {
          this.duplicateInjectionCount += 1;
          this.duplicateInjectionTokens += tokens;
        }
        diagnostic = {
          severity: isPrefixSlot ? "error" : "warning",
          code: isPrefixSlot ? "prefix_mutated" : "varying_injection",
          headline: isPrefixSlot
            ? `Unstable prefix: ${input.title} mutated (${nextMutations}x)`
            : `Varying repeated injection (#${nextOccurrences})`,
          detail: isPrefixSlot
            ? "Byte-level changes in leading System / Tools definitions invalidate downstream KV-cache reuse."
            : "Injected block recurred with modified text; inspect Diff to compare.",
          mutationCount: isPrefixSlot ? nextMutations : nextOccurrences,
          previousBlockId: prev.blockId,
          diffBefore: prev.snapshot,
          diffAfter: slotCompareText.slice(0, MAX_DIFF_SNAPSHOT_CHARS),
        };
        this.slots.set(input.slotKey, {
          blockId: id,
          hash: slotCompareHash,
          snapshot: slotCompareText.slice(0, MAX_DIFF_SNAPSHOT_CHARS),
          occurrences: nextOccurrences,
          mutations: nextMutations,
        });
      }
    } else if (input.category === "tool_result" && tokens >= OVERSIZED_TOOL_RESULT_TOKENS) {
      diagnostic = {
        severity: "warning",
        code: "oversized_block",
        headline: `Large tool result (+${tokens.toLocaleString("en-US")} tok)`,
        detail:
          "High-volume tool output stays in the prompt prefix for every subsequent turn until compaction.",
      };
    }

    const serializedRaw =
      input.rawRecord !== undefined ? safeJsonPreview(input.rawRecord) : undefined;
    const distinctRawRecord =
      serializedRaw !== undefined && serializedRaw !== preview.content ? serializedRaw : undefined;

    const block: A4ContextBlockItem = {
      kind: "block",
      id,
      sequence: this.sequence,
      callNumber: this.currentCallNumber,
      category: input.category,
      ...(input.injectorTag !== undefined ? { injectorTag: input.injectorTag } : {}),
      title: input.title,
      ...(input.subtitle !== undefined ? { subtitle: input.subtitle } : {}),
      ...(input.timestamp !== undefined ? { timestamp: input.timestamp } : {}),
      tokens,
      tokenPrecision: input.tokenPrecision ?? "estimated",
      content: preview.content,
      contentTruncated: preview.truncated,
      originalCharCount: preview.originalCharCount,
      contentHash,
      ...(distinctRawRecord !== undefined ? { rawRecord: distinctRawRecord } : {}),
      ...(input.toolCalls !== undefined ? { toolCalls: input.toolCalls } : {}),
      ...(diagnostic !== undefined ? { diagnostic } : {}),
    };
    this.items.push(block);
    return block;
  }

  public addCallCheckpoint(input: {
    readonly timestamp?: string;
    readonly model?: string;
    readonly totalPromptTokens: number;
    readonly cachedReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly uncachedNewTokens: number;
    readonly outputTokens: number;
    readonly reasoningTokens?: number;
    readonly metricsExact: boolean;
  }): A4ContextCallCheckpointItem {
    this.callNumber += 1;
    this.sequence += 1;
    const hitRate =
      input.totalPromptTokens > 0
        ? Math.min(1, Math.max(0, input.cachedReadTokens / input.totalPromptTokens))
        : 0;

    const currentEpochMs = parseIsoEpochMs(input.timestamp);
    const idleDurationSeconds =
      currentEpochMs !== null &&
      this.prevCallEpochMs !== null &&
      currentEpochMs >= this.prevCallEpochMs
        ? Math.round((currentEpochMs - this.prevCallEpochMs) / 1000)
        : undefined;

    let anomaly: A4ContextCallAnomaly | undefined;
    const prevPrompt = this.prevCallPromptTokens;
    if (this.callNumber > 1 && prevPrompt >= 6_000) {
      const shrunkDramatically =
        input.totalPromptTokens < prevPrompt * 0.58 && prevPrompt >= 12_000;
      if (this.pendingHasCompaction || shrunkDramatically) {
        this.compactionCount += 1;
        anomaly = {
          kind: "compaction_reset",
          cause: "compaction_reset",
          headline: `Context compacted (${formatCompactInt(prevPrompt)} -> ${formatCompactInt(input.totalPromptTokens)} tok)`,
          detail: "Conversation history was compressed into a summary, resetting the cache prefix.",
          previousHitRate: this.prevCallHitRate,
          currentHitRate: hitRate,
          lostReuseTokens: 0,
        };
      } else if (
        input.cachedReadTokens < prevPrompt * 0.68 &&
        prevPrompt - input.cachedReadTokens >= 4_000
      ) {
        const lostReuse = Math.max(0, prevPrompt - input.cachedReadTokens);
        this.cacheBustCount += 1;
        this.totalLostReuseTokens += lostReuse;
        const prevPct = Math.round(this.prevCallHitRate * 100);
        const currPct = Math.round(hitRate * 100);
        const culpritId = this.pendingMutatedBlockId;
        const modelChanged =
          this.prevCallModel !== undefined &&
          input.model !== undefined &&
          this.prevCallModel !== input.model;
        const ttlExpired = idleDurationSeconds !== undefined && idleDurationSeconds >= 300;

        if (culpritId) {
          this.attachLostTokensToCulprit(culpritId, lostReuse);
        }

        if (modelChanged) {
          anomaly = {
            kind: "cache_bust",
            cause: "model_changed",
            headline: `Model/tier switched (${this.prevCallModel} -> ${input.model}), ${formatCompactInt(lostReuse)} tok uncached`,
            detail:
              "Verified cause: distinct model weights or thinking-effort endpoints do not share KV-cache tensors.",
            previousHitRate: this.prevCallHitRate,
            currentHitRate: hitRate,
            lostReuseTokens: lostReuse,
            ...(this.prevCallModel !== undefined ? { previousModel: this.prevCallModel } : {}),
            ...(input.model !== undefined ? { currentModel: input.model } : {}),
          };
        } else if (culpritId) {
          anomaly = {
            kind: "cache_bust",
            cause: "prefix_mutated",
            headline: `Prefix mutation busted cache (${prevPct}% -> ${currPct}%), lost ${formatCompactInt(lostReuse)} tok reuse`,
            detail:
              "Verified cause: leading System or Tools Schema changed bytes, invalidating all unchanged history after it.",
            previousHitRate: this.prevCallHitRate,
            currentHitRate: hitRate,
            lostReuseTokens: lostReuse,
            culpritBlockId: culpritId,
          };
        } else if (ttlExpired && idleDurationSeconds !== undefined) {
          const idleLabel = formatDurationSeconds(idleDurationSeconds);
          anomaly = {
            kind: "cache_bust",
            cause: "ttl_expired",
            headline: `Cache TTL expired after ${idleLabel} idle, lost ${formatCompactInt(lostReuse)} tok reuse`,
            detail: `High-confidence cause: ${idleLabel} elapsed since the previous call, exceeding provider KV-cache retention.`,
            previousHitRate: this.prevCallHitRate,
            currentHitRate: hitRate,
            lostReuseTokens: lostReuse,
            idleDurationSeconds,
          };
        } else if (this.pendingHasRuntimeRestartNotice) {
          const idleNote =
            idleDurationSeconds !== undefined
              ? ` (after ${formatDurationSeconds(idleDurationSeconds)})`
              : "";
          anomaly = {
            kind: "cache_bust",
            cause: "session_reconnected",
            headline: `Cold cache after session restart${idleNote} (${prevPct}% -> ${currPct}%, -${formatCompactInt(lostReuse)} tok)`,
            detail:
              "By elimination: same model and <5m gap, but the subprocess restarted/reconnected and likely routed to a cold replica.",
            previousHitRate: this.prevCallHitRate,
            currentHitRate: hitRate,
            lostReuseTokens: lostReuse,
            ...(idleDurationSeconds !== undefined ? { idleDurationSeconds } : {}),
          };
        } else {
          anomaly = {
            kind: "cache_bust",
            cause: "unexplained_bust",
            headline: `Unexpected KV-cache miss (${prevPct}% -> ${currPct}%), lost ${formatCompactInt(lostReuse)} tok reuse`,
            detail:
              "By elimination: model switch, compaction, and >5m idle TTL ruled out; likely an opaque built-in header change or replica eviction.",
            previousHitRate: this.prevCallHitRate,
            currentHitRate: hitRate,
            lostReuseTokens: lostReuse,
            ...(idleDurationSeconds !== undefined ? { idleDurationSeconds } : {}),
          };
        }
      }
    }

    this.prevCallPromptTokens = input.totalPromptTokens;
    this.prevCallHitRate = hitRate;
    if (input.model !== undefined) {
      this.prevCallModel = input.model;
    }
    if (currentEpochMs !== null) {
      this.prevCallEpochMs = currentEpochMs;
    }
    this.pendingMutatedBlockId = undefined;
    this.pendingHasCompaction = false;
    this.pendingHasRuntimeRestartNotice = false;

    const checkpoint: A4ContextCallCheckpointItem = {
      kind: "call",
      id: `call-${this.callNumber}`,
      sequence: this.sequence,
      callNumber: this.callNumber,
      ...(input.timestamp !== undefined ? { timestamp: input.timestamp } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      totalPromptTokens: input.totalPromptTokens,
      cachedReadTokens: input.cachedReadTokens,
      cacheWriteTokens: input.cacheWriteTokens,
      uncachedNewTokens: input.uncachedNewTokens,
      outputTokens: input.outputTokens,
      reasoningTokens: input.reasoningTokens ?? 0,
      cacheHitRate: hitRate,
      metricsExact: input.metricsExact,
      ...(anomaly !== undefined ? { anomaly } : {}),
    };
    this.items.push(checkpoint);
    return checkpoint;
  }

  private attachLostTokensToCulprit(blockId: string, lostReuseTokens: number): void {
    const idx = this.items.findIndex((item) => item.kind === "block" && item.id === blockId);
    if (idx < 0) return;
    const target = this.items[idx];
    if (!target || target.kind !== "block" || !target.diagnostic) return;
    this.items[idx] = {
      ...target,
      diagnostic: {
        ...target.diagnostic,
        lostReuseTokens: (target.diagnostic.lostReuseTokens ?? 0) + lostReuseTokens,
      },
    };
  }

  public buildReport(meta: {
    readonly threadId: string;
    readonly driver: string | null;
    readonly nativeSessionId: string | null;
    readonly sourceTier: A4ContextSourceTier;
    readonly sourceLabel: string;
    readonly probeMethodology: string;
    readonly sourceFileName: string | null;
  }): A4ContextInspectionReport {
    let totalPromptTokens = 0;
    let totalCachedReadTokens = 0;
    let totalCacheWriteTokens = 0;
    let totalUncachedNewTokens = 0;
    let totalOutputTokens = 0;
    let latestContextWindowTokens = 0;
    let totalCalls = 0;
    let blockDiagnostics = 0;

    for (const item of this.items) {
      if (item.kind === "call") {
        totalCalls += 1;
        totalPromptTokens += item.totalPromptTokens;
        totalCachedReadTokens += item.cachedReadTokens;
        totalCacheWriteTokens += item.cacheWriteTokens;
        totalUncachedNewTokens += item.uncachedNewTokens;
        totalOutputTokens += item.outputTokens;
        latestContextWindowTokens = item.totalPromptTokens + item.outputTokens;
      } else if (item.diagnostic) {
        blockDiagnostics += 1;
      }
    }

    const overallCacheHitRate =
      totalPromptTokens > 0 ? Math.min(1, totalCachedReadTokens / totalPromptTokens) : 0;
    const itemsTruncated = this.items.length > MAX_SPINE_ITEMS;
    const boundedItems = itemsTruncated
      ? [...this.items.slice(0, 3), ...this.items.slice(this.items.length - (MAX_SPINE_ITEMS - 3))]
      : this.items;

    return {
      generatedAt: new Date().toISOString(),
      summary: {
        ...meta,
        totalCalls,
        totalPromptTokens,
        totalCachedReadTokens,
        totalCacheWriteTokens,
        totalUncachedNewTokens,
        totalOutputTokens,
        overallCacheHitRate,
        latestContextWindowTokens,
        totalLostReuseTokens: this.totalLostReuseTokens,
        duplicateInjectionCount: this.duplicateInjectionCount,
        duplicateInjectionTokens: this.duplicateInjectionTokens,
        prefixMutationCount: this.prefixMutationCount,
        cacheBustCount: this.cacheBustCount,
        compactionCount: this.compactionCount,
        anomalyCount: blockDiagnostics + this.cacheBustCount,
      },
      items: boundedItems,
      itemsTruncated,
    };
  }
}

function formatCompactInt(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

function parseIsoEpochMs(timestamp: string | undefined): number | null {
  if (!timestamp) return null;
  const ms = Date.parse(timestamp);
  return Number.isFinite(ms) ? ms : null;
}

function formatDurationSeconds(totalSeconds: number): string {
  if (totalSeconds >= 3600) {
    const hours = Math.floor(totalSeconds / 3600);
    const mins = Math.floor((totalSeconds % 3600) / 60);
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  if (totalSeconds >= 60) {
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return secs > 0 && mins < 10 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  return `${totalSeconds}s`;
}

function summarizeGenericToolOutput(
  content: string,
  pendingToolName: string | undefined,
): { readonly title: string; readonly subtitle?: string } {
  const meaningfulLine =
    content
      .split("\n")
      .map((line) => line.trim())
      .find(
        (line) =>
          line.length > 0 &&
          !line.startsWith("Created At:") &&
          !line.startsWith("Completed At:") &&
          !line.startsWith("Duration:") &&
          !line.startsWith("Command output:"),
      ) ?? "";
  const clipped = meaningfulLine.length > 130 ? `${meaningfulLine.slice(0, 130)}…` : meaningfulLine;
  if (pendingToolName) {
    return clipped.length > 0
      ? { title: pendingToolName, subtitle: clipped }
      : { title: pendingToolName };
  }
  return { title: clipped || "Tool result" };
}

function parseJsonLines(jsonlContent: string): ReadonlyArray<Record<string, unknown>> {
  const records: Record<string, unknown>[] = [];
  for (const line of jsonlContent.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainRecord(parsed)) records.push(parsed);
    } catch {
      // Ignore trailing half-written JSONL line while an active turn streams to disk.
    }
  }
  return records;
}

export function analyzeAntigravityTranscriptJsonl(input: {
  readonly threadId: string;
  readonly nativeSessionId: string;
  readonly sourceFileName: string;
  readonly jsonlContent: string;
}): A4ContextInspectionReport {
  const builder = new SpineBuilder();
  const toolTracker = new ToolExposureTracker("AGY");
  const records = parseJsonLines(input.jsonlContent);
  let inferredBaseInserted = false;
  let pendingToolNames: string[] = [];

  for (const record of records) {
    const type = typeof record.type === "string" ? record.type : "";
    const createdAt = typeof record.created_at === "string" ? record.created_at : undefined;

    if (type === "USER_INPUT") {
      const content = typeof record.content === "string" ? record.content : "";
      for (const segment of splitPromptIntoSegments(content, "agy")) {
        builder.addBlock({
          category: segment.category,
          ...(segment.injectorTag !== undefined ? { injectorTag: segment.injectorTag } : {}),
          title: segment.title,
          ...(segment.subtitle !== undefined ? { subtitle: segment.subtitle } : {}),
          ...(createdAt !== undefined ? { timestamp: createdAt } : {}),
          content: segment.content,
          slotKey: segment.slotKey,
          ...(segment.isCompactionSummary ? { isCompactionSummary: true } : {}),
        });
      }
      continue;
    }

    if (type === "SYSTEM_MESSAGE") {
      const content = typeof record.content === "string" ? record.content : "";
      if (content.trim().length > 0) {
        const classified = classifyAntigravitySystemNotice(content);
        builder.addBlock({
          category: "injected",
          injectorTag: "agy",
          title: classified.title,
          ...(classified.subtitle !== undefined ? { subtitle: classified.subtitle } : {}),
          ...(createdAt !== undefined ? { timestamp: createdAt } : {}),
          content: content.trim(),
          dedupeContent: classified.dedupeContent,
          slotKey: classified.slotKey,
          isRuntimeRestartNotice: classified.isRuntimeRestartNotice,
        });
      }
      continue;
    }

    if (type === "GENERIC") {
      const content = typeof record.content === "string" ? record.content : "";
      if (content.trim().length > 0) {
        toolTracker.observeToolResultText(content);
        const matchedToolName = pendingToolNames.shift();
        const summary = summarizeGenericToolOutput(content, matchedToolName);
        builder.addBlock({
          category: "tool_result",
          title: summary.title,
          ...(summary.subtitle !== undefined ? { subtitle: summary.subtitle } : {}),
          ...(createdAt !== undefined ? { timestamp: createdAt } : {}),
          content,
        });
      }
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      const uncachedInput = typeof record.input_tokens === "number" ? record.input_tokens : 0;
      const cacheRead = typeof record.cache_read_tokens === "number" ? record.cache_read_tokens : 0;
      const outputTokens = typeof record.output_tokens === "number" ? record.output_tokens : 0;
      const totalPrompt = uncachedInput + cacheRead;
      const model = typeof record.model === "string" ? record.model : undefined;

      if (!inferredBaseInserted && totalPrompt > 0) {
        inferredBaseInserted = true;
        const visibleBeforeFirst = builder.visibleTokensBeforeFirstCall;
        const inferredBase = Math.max(0, totalPrompt - visibleBeforeFirst);
        if (inferredBase >= 500) {
          builder.prependInferredBaseBlock(
            inferredBase,
            `[Antigravity Built-in Prefix Base]\nIncludes host identity, workspace rules (AGENTS.md / user_global), MCP server index, and built-in tool JSON schemas.\n\nInferred calculation: Call #1 exact total prompt (${totalPrompt.toLocaleString("en-US")} tok) - visible first-turn blocks (${visibleBeforeFirst.toLocaleString("en-US")} tok) = ~${inferredBase.toLocaleString("en-US")} tok.`,
          );
        }
      }

      builder.addCallCheckpoint({
        ...(createdAt !== undefined ? { timestamp: createdAt } : {}),
        ...(model !== undefined ? { model } : {}),
        totalPromptTokens: totalPrompt,
        cachedReadTokens: cacheRead,
        cacheWriteTokens: 0,
        uncachedNewTokens: uncachedInput,
        outputTokens,
        metricsExact: totalPrompt > 0 || outputTokens > 0,
      });

      const thinking = typeof record.thinking === "string" ? record.thinking.trim() : "";
      if (thinking.length > 0) {
        builder.addBlock({
          category: "thinking",
          title: singleLineSnippet(thinking, 150) || "Thinking",
          ...(createdAt !== undefined ? { timestamp: createdAt } : {}),
          content: thinking,
        });
      }

      if (Array.isArray(record.tool_calls) && record.tool_calls.length > 0) {
        const structuredCalls = record.tool_calls.map((call, idx) => {
          const rawName =
            isPlainRecord(call) && typeof call.name === "string"
              ? call.name
              : isPlainRecord(call) &&
                  isPlainRecord(call.function) &&
                  typeof call.function.name === "string"
                ? call.function.name
                : "tool";
          const rawArgs = isPlainRecord(call)
            ? (call.args ??
              call.arguments ??
              (isPlainRecord(call.function) ? call.function.arguments : undefined) ??
              {})
            : {};
          const callId =
            isPlainRecord(call) && typeof call.id === "string" ? call.id : `tc-${idx + 1}`;
          return toolTracker.classifyCall(callId, rawName, rawArgs);
        });
        pendingToolNames = structuredCalls.map((c) => c.name);
        const rowTitle = summarizeToolCallsForRow(structuredCalls);
        builder.addBlock({
          category: "tool_call",
          title: rowTitle.title,
          ...(rowTitle.subtitle !== undefined ? { subtitle: rowTitle.subtitle } : {}),
          ...(createdAt !== undefined ? { timestamp: createdAt } : {}),
          content: JSON.stringify(record.tool_calls, null, 2),
          toolCalls: structuredCalls,
        });
      }

      const replyContent = typeof record.content === "string" ? record.content.trim() : "";
      if (replyContent.length > 0) {
        builder.addBlock({
          category: "assistant",
          title: singleLineSnippet(replyContent, 150) || "Reply",
          ...(createdAt !== undefined ? { timestamp: createdAt } : {}),
          content: replyContent,
        });
      }
    }
  }

  return builder.buildReport({
    threadId: input.threadId,
    driver: "antigravity",
    nativeSessionId: input.nativeSessionId,
    sourceTier: "antigravity-transcript-jsonl",
    sourceLabel: "Antigravity Native Transcript (transcript_full.jsonl)",
    probeMethodology:
      "Read-only parse of local brain/<sessionId>/.system_generated/logs/transcript_full.jsonl. Each inner PLANNER_RESPONSE reports exact cache_read_tokens + uncached input_tokens + output_tokens; the unlogged fixed System+Tools prefix is inferred from Call #1.",
    sourceFileName: input.sourceFileName,
  });
}

function stringifyClaudeContentBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return safeJsonPreview(content);
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!isPlainRecord(part)) return JSON.stringify(part);
      if (typeof part.text === "string") return part.text;
      if (part.type === "tool_result") {
        return typeof part.content === "string"
          ? part.content
          : JSON.stringify(part.content, null, 2);
      }
      return JSON.stringify(part, null, 2);
    })
    .join("\n\n");
}

export function analyzeClaudeSessionJsonl(input: {
  readonly threadId: string;
  readonly nativeSessionId: string;
  readonly sourceFileName: string;
  readonly jsonlContent: string;
}): A4ContextInspectionReport {
  const builder = new SpineBuilder();
  const toolTracker = new ToolExposureTracker("Claude");
  const records = parseJsonLines(input.jsonlContent);
  let lastShapeHash = "";

  for (const record of records) {
    const type = typeof record.type === "string" ? record.type : "";
    const timestamp = typeof record.timestamp === "string" ? record.timestamp : undefined;

    if (type === "api-request-shape" && isPlainRecord(record.shape)) {
      const shapeHash = typeof record.shapeHash === "string" ? record.shapeHash : "";
      if (shapeHash.length > 0 && shapeHash === lastShapeHash) continue;
      lastShapeHash = shapeHash;

      if (Array.isArray(record.shape.system)) {
        const systemText = stringifyClaudeContentBlocks(record.shape.system);
        if (systemText.trim().length > 0) {
          builder.addBlock({
            category: "system",
            title: `System Prompt (${record.shape.system.length} blocks)`,
            subtitle: singleLineSnippet(systemText, 100),
            ...(timestamp !== undefined ? { timestamp } : {}),
            content: systemText,
            slotKey: "claude:shape:system",
          });
        }
      }

      if (Array.isArray(record.shape.tools)) {
        const rawToolNames = record.shape.tools.map((tool) =>
          isPlainRecord(tool) && typeof tool.name === "string" ? tool.name : "?",
        );
        toolTracker.recordShapeTools(rawToolNames);
        const toolNames = rawToolNames.join(", ");
        const toolsSerialized = JSON.stringify(record.shape.tools, null, 2);
        builder.addBlock({
          category: "tools",
          title: `Tools Schema (${record.shape.tools.length})`,
          subtitle: toolNames.slice(0, 120),
          ...(timestamp !== undefined ? { timestamp } : {}),
          content: toolsSerialized,
          slotKey: "claude:shape:tools",
        });
      }
      continue;
    }

    if (type === "attachment") {
      const renderedText = stringifyClaudeContentBlocks(record.rendered);
      const attachmentKind =
        isPlainRecord(record.attachment) && typeof record.attachment.type === "string"
          ? record.attachment.type
          : "context";
      if (renderedText.trim().length > 0) {
        builder.addBlock({
          category: "injected",
          injectorTag: "claude",
          title: `attachment (${attachmentKind})`,
          subtitle: singleLineSnippet(renderedText, 110),
          ...(timestamp !== undefined ? { timestamp } : {}),
          content: renderedText,
          slotKey: `claude:attachment:${attachmentKind}`,
        });
      }
      continue;
    }

    if (type === "user" && isPlainRecord(record.message)) {
      const msgContent = record.message.content;
      if (
        Array.isArray(msgContent) &&
        msgContent.some((item) => isPlainRecord(item) && item.type === "tool_result")
      ) {
        for (const part of msgContent) {
          if (isPlainRecord(part) && part.type === "tool_result") {
            const text = stringifyClaudeContentBlocks(part.content);
            toolTracker.observeToolResultText(text);
            builder.addBlock({
              category: "tool_result",
              title: typeof part.tool_use_id === "string" ? part.tool_use_id.slice(-8) : "result",
              subtitle: singleLineSnippet(text, 120),
              ...(timestamp !== undefined ? { timestamp } : {}),
              content: text,
            });
          } else {
            const text = stringifyClaudeContentBlocks([part]);
            for (const segment of splitPromptIntoSegments(text, "claude")) {
              builder.addBlock({
                category: segment.category,
                ...(segment.injectorTag !== undefined ? { injectorTag: segment.injectorTag } : {}),
                title: segment.title,
                ...(segment.subtitle !== undefined ? { subtitle: segment.subtitle } : {}),
                ...(timestamp !== undefined ? { timestamp } : {}),
                content: segment.content,
                slotKey: segment.slotKey,
                ...(segment.isCompactionSummary ? { isCompactionSummary: true } : {}),
              });
            }
          }
        }
      } else {
        const rawText = stringifyClaudeContentBlocks(msgContent);
        for (const segment of splitPromptIntoSegments(rawText, "claude")) {
          builder.addBlock({
            category: segment.category,
            ...(segment.injectorTag !== undefined ? { injectorTag: segment.injectorTag } : {}),
            title: segment.title,
            ...(segment.subtitle !== undefined ? { subtitle: segment.subtitle } : {}),
            ...(timestamp !== undefined ? { timestamp } : {}),
            content: segment.content,
            slotKey: segment.slotKey,
            ...(segment.isCompactionSummary ? { isCompactionSummary: true } : {}),
          });
        }
      }
      continue;
    }

    if (type === "assistant" && isPlainRecord(record.message)) {
      const message = record.message;
      const usage = isPlainRecord(message.usage) ? message.usage : null;
      if (usage) {
        const uncached = typeof usage.input_tokens === "number" ? usage.input_tokens : 0;
        const cacheWrite =
          typeof usage.cache_creation_input_tokens === "number"
            ? usage.cache_creation_input_tokens
            : 0;
        const cacheRead =
          typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0;
        const output = typeof usage.output_tokens === "number" ? usage.output_tokens : 0;
        const totalPrompt = uncached + cacheWrite + cacheRead;
        const model = typeof message.model === "string" ? message.model : undefined;
        if (totalPrompt > 0 || output > 0) {
          builder.addCallCheckpoint({
            ...(timestamp !== undefined ? { timestamp } : {}),
            ...(model !== undefined ? { model } : {}),
            totalPromptTokens: totalPrompt,
            cachedReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            uncachedNewTokens: uncached,
            outputTokens: output,
            metricsExact: true,
          });
        }
      }

      if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (!isPlainRecord(part)) continue;
          if (
            part.type === "thinking" &&
            typeof part.thinking === "string" &&
            part.thinking.length > 0
          ) {
            builder.addBlock({
              category: "thinking",
              title: singleLineSnippet(part.thinking, 150) || "Thinking",
              ...(timestamp !== undefined ? { timestamp } : {}),
              content: part.thinking,
            });
          } else if (part.type === "tool_use") {
            const toolName = typeof part.name === "string" ? part.name : "tool";
            const callId = typeof part.id === "string" ? part.id : "tc-1";
            const structured = toolTracker.classifyCall(callId, toolName, part.input ?? {});
            const rowTitle = summarizeToolCallsForRow([structured]);
            builder.addBlock({
              category: "tool_call",
              title: rowTitle.title,
              ...(rowTitle.subtitle !== undefined ? { subtitle: rowTitle.subtitle } : {}),
              ...(timestamp !== undefined ? { timestamp } : {}),
              content: JSON.stringify(part, null, 2),
              toolCalls: [structured],
            });
          } else if (
            part.type === "text" &&
            typeof part.text === "string" &&
            part.text.trim().length > 0
          ) {
            builder.addBlock({
              category: "assistant",
              title: singleLineSnippet(part.text, 150) || "Reply",
              ...(timestamp !== undefined ? { timestamp } : {}),
              content: part.text,
            });
          }
        }
      }
    }
  }

  return builder.buildReport({
    threadId: input.threadId,
    driver: "claude",
    nativeSessionId: input.nativeSessionId,
    sourceTier: "claude-wire-jsonl",
    sourceLabel: "Claude Wire Transcript (api-request-shape + usage)",
    probeMethodology:
      "Read-only parse of ~/.claude/projects session JSONL. Extracts raw api-request-shape system & tools schemas, hidden attachment blocks, and exact /v1/messages cache_read / cache_creation / input / output tokens.",
    sourceFileName: input.sourceFileName,
  });
}

export function analyzeCodexSessionJsonl(input: {
  readonly threadId: string;
  readonly nativeSessionId: string;
  readonly sourceFileName: string;
  readonly jsonlContent: string;
}): A4ContextInspectionReport {
  const builder = new SpineBuilder();
  const toolTracker = new ToolExposureTracker("Codex");
  const records = parseJsonLines(input.jsonlContent);
  const hasTokenUsageRecords = records.some((rec) => rec.type === "token_usage_record");
  let currentModel: string | undefined;

  for (const record of records) {
    const type = typeof record.type === "string" ? record.type : "";
    const timestamp = typeof record.timestamp === "string" ? record.timestamp : undefined;
    const payload = isPlainRecord(record.payload) ? record.payload : null;
    if (!payload) continue;

    if (type === "session_meta") {
      if (
        isPlainRecord(payload.base_instructions) &&
        typeof payload.base_instructions.text === "string"
      ) {
        builder.addBlock({
          category: "system",
          title: "Base System Instructions",
          subtitle: singleLineSnippet(payload.base_instructions.text, 100),
          ...(timestamp !== undefined ? { timestamp } : {}),
          content: payload.base_instructions.text,
          slotKey: "codex:base_instructions",
        });
      }
      continue;
    }

    if (type === "turn_context" && typeof payload.model === "string") {
      currentModel = payload.model;
      continue;
    }

    if (type === "response_item") {
      const itemType = typeof payload.type === "string" ? payload.type : "";
      if (itemType === "message") {
        const role = typeof payload.role === "string" ? payload.role : "user";
        const text = stringifyClaudeContentBlocks(payload.content);
        if (role === "developer" || role === "system") {
          builder.addBlock({
            category: "injected",
            injectorTag: "codex",
            title: `${role} message`,
            subtitle: singleLineSnippet(text, 110),
            ...(timestamp !== undefined ? { timestamp } : {}),
            content: text,
            slotKey: `codex:role:${role}`,
          });
        } else if (role === "user") {
          for (const segment of splitPromptIntoSegments(text, "codex")) {
            builder.addBlock({
              category: segment.category,
              ...(segment.injectorTag !== undefined ? { injectorTag: segment.injectorTag } : {}),
              title: segment.title,
              ...(segment.subtitle !== undefined ? { subtitle: segment.subtitle } : {}),
              ...(timestamp !== undefined ? { timestamp } : {}),
              content: segment.content,
              slotKey: segment.slotKey,
              ...(segment.isCompactionSummary ? { isCompactionSummary: true } : {}),
            });
          }
        } else {
          builder.addBlock({
            category: "assistant",
            title: singleLineSnippet(text, 150) || "Reply",
            ...(timestamp !== undefined ? { timestamp } : {}),
            content: text,
          });
        }
      } else if (itemType === "function_call" || itemType === "custom_tool_call") {
        const name = typeof payload.name === "string" ? payload.name : "tool";
        const rawArgs =
          typeof payload.arguments === "string"
            ? payload.arguments
            : typeof payload.input === "string"
              ? payload.input
              : (payload.arguments ?? payload.input ?? {});
        const callId = typeof payload.call_id === "string" ? payload.call_id : "tc-1";
        const structured = toolTracker.classifyCall(callId, name, rawArgs);
        const rowTitle = summarizeToolCallsForRow([structured]);
        builder.addBlock({
          category: "tool_call",
          title: rowTitle.title,
          ...(rowTitle.subtitle !== undefined ? { subtitle: rowTitle.subtitle } : {}),
          ...(timestamp !== undefined ? { timestamp } : {}),
          content: typeof rawArgs === "string" ? rawArgs : JSON.stringify(payload, null, 2),
          toolCalls: [structured],
        });
      } else if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
        const outText = stringifyClaudeContentBlocks(payload.output);
        toolTracker.observeToolResultText(outText);
        builder.addBlock({
          category: "tool_result",
          title: typeof payload.call_id === "string" ? payload.call_id.slice(-8) : "result",
          subtitle: singleLineSnippet(outText, 120),
          ...(timestamp !== undefined ? { timestamp } : {}),
          content: outText,
        });
      } else if (itemType === "reasoning") {
        const summaryText = stringifyClaudeContentBlocks(payload.summary);
        if (summaryText.trim().length > 0) {
          builder.addBlock({
            category: "thinking",
            title: singleLineSnippet(summaryText, 150) || "Reasoning",
            ...(timestamp !== undefined ? { timestamp } : {}),
            content: summaryText,
          });
        }
      }
      continue;
    }

    const usageRecord =
      type === "token_usage_record" && isPlainRecord(payload.usage)
        ? payload.usage
        : !hasTokenUsageRecords &&
            type === "event_msg" &&
            payload.type === "token_count" &&
            isPlainRecord(payload.info) &&
            isPlainRecord(payload.info.last_token_usage)
          ? payload.info.last_token_usage
          : null;

    if (usageRecord) {
      const totalPrompt =
        typeof usageRecord.input_tokens === "number" ? usageRecord.input_tokens : 0;
      const cachedRead =
        typeof usageRecord.cached_input_tokens === "number" ? usageRecord.cached_input_tokens : 0;
      const cacheWrite =
        typeof usageRecord.cache_write_input_tokens === "number"
          ? usageRecord.cache_write_input_tokens
          : 0;
      const uncachedNew = Math.max(0, totalPrompt - cachedRead - cacheWrite);
      const outputTokens =
        typeof usageRecord.output_tokens === "number" ? usageRecord.output_tokens : 0;
      const reasoningTokens =
        typeof usageRecord.reasoning_output_tokens === "number"
          ? usageRecord.reasoning_output_tokens
          : 0;

      if (totalPrompt > 0 || outputTokens > 0) {
        builder.addCallCheckpoint({
          ...(timestamp !== undefined ? { timestamp } : {}),
          ...(currentModel !== undefined ? { model: currentModel } : {}),
          totalPromptTokens: totalPrompt,
          cachedReadTokens: cachedRead,
          cacheWriteTokens: cacheWrite,
          uncachedNewTokens: uncachedNew,
          outputTokens,
          reasoningTokens,
          metricsExact: true,
        });
      }
    }
  }

  return builder.buildReport({
    threadId: input.threadId,
    driver: "codex",
    nativeSessionId: input.nativeSessionId,
    sourceTier: "codex-session-jsonl",
    sourceLabel: "Codex Native Session Log (sessions/*.jsonl)",
    probeMethodology:
      "Read-only parse of ~/.codex/sessions JSONL. Extracts base_instructions, response_item tool stream, and deduplicated token_usage_record inclusive input_tokens, cached_input_tokens, and reasoning_output_tokens.",
    sourceFileName: input.sourceFileName,
  });
}

export function selectOwnProviderThreads(
  snapshot: Pick<A4ThreadReadSnapshot, "threadId" | "activeProviderThreadId" | "providerThreads">,
): ReadonlyArray<A4ThreadReadProviderThreadSnapshot> {
  const targetThreadId = snapshot.threadId;
  const activeId = snapshot.activeProviderThreadId;

  const rootOwned = snapshot.providerThreads.filter(
    (pt) => pt.appThreadId === targetThreadId && pt.ownerNodeId === null,
  );
  const candidates =
    rootOwned.length > 0
      ? rootOwned
      : snapshot.providerThreads.filter((pt) => pt.appThreadId === targetThreadId);

  return [...candidates].sort((left, right) => {
    if (left.id === activeId && right.id !== activeId) return -1;
    if (right.id === activeId && left.id !== activeId) return 1;
    const leftOrd = left.lastRunOrdinal ?? 0;
    const rightOrd = right.lastRunOrdinal ?? 0;
    if (leftOrd !== rightOrd) return rightOrd - leftOrd;
    return right.updatedAtEpochMs - left.updatedAtEpochMs;
  });
}

export function analyzeFromThreadSnapshot(
  snapshot: A4ThreadReadSnapshot,
): A4ContextInspectionReport {
  const builder = new SpineBuilder();
  const ownProviderThreads = selectOwnProviderThreads(snapshot);
  const ownProviderThreadIds = new Set(ownProviderThreads.map((pt) => pt.id));
  const primaryProviderThread = ownProviderThreads[0];
  const driver = primaryProviderThread?.driver ?? null;
  const nativeSessionId = primaryProviderThread?.nativeSessionId ?? null;
  const harnessTag = driver ?? "harness";

  for (const message of snapshot.messages) {
    if (message.role === "user") {
      for (const segment of splitPromptIntoSegments(message.text, harnessTag)) {
        builder.addBlock({
          category: segment.category,
          ...(segment.injectorTag !== undefined ? { injectorTag: segment.injectorTag } : {}),
          title: segment.title,
          ...(segment.subtitle !== undefined ? { subtitle: segment.subtitle } : {}),
          content: segment.content,
          slotKey: segment.slotKey,
          ...(segment.isCompactionSummary ? { isCompactionSummary: true } : {}),
        });
      }
    } else if (message.text.trim().length > 0) {
      builder.addBlock({
        category: "assistant",
        title: singleLineSnippet(message.text, 150) || "Reply",
        content: message.text,
      });
    }
  }

  for (const turn of snapshot.providerTurns) {
    if (ownProviderThreadIds.size > 0 && !ownProviderThreadIds.has(turn.providerThreadId)) {
      continue;
    }
    const { inputTokens, cachedInputTokens, outputTokens } = turn;
    if (inputTokens > 0 || outputTokens > 0) {
      const totalPrompt = Math.max(inputTokens, cachedInputTokens);
      builder.addCallCheckpoint({
        ...(turn.model !== undefined ? { model: turn.model } : {}),
        totalPromptTokens: totalPrompt,
        cachedReadTokens: cachedInputTokens,
        cacheWriteTokens: 0,
        uncachedNewTokens: Math.max(0, totalPrompt - cachedInputTokens),
        outputTokens,
        metricsExact: true,
      });
    }
  }

  return builder.buildReport({
    threadId: snapshot.threadId,
    driver,
    nativeSessionId,
    sourceTier: "t3-projection-fallback",
    sourceLabel: "T3 Orchestration Projection (Fallback)",
    probeMethodology:
      "No local native session JSONL found; reconstructed from T3 ProjectionStoreV2 messages and turn-level token usage.",
    sourceFileName: null,
  });
}

async function findFileNamedRecursive(
  rootDir: string,
  predicate: (fileName: string) => boolean,
  maxDepth = 4,
): Promise<string | null> {
  async function walk(dir: string, depth: number): Promise<string | null> {
    if (depth > maxDepth) return null;
    let entries: NodeFS.Dirent[];
    try {
      entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      const fullPath = NodePath.join(dir, entry.name);
      if (entry.isFile() && predicate(entry.name)) {
        return fullPath;
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const hit = await walk(NodePath.join(dir, entry.name), depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  }
  return walk(rootDir, 0);
}

export async function resolveAndAnalyzeThreadSnapshot(input: {
  readonly snapshot: A4ThreadReadSnapshot;
  readonly sessionDirs?: A4RpcSessionDirs;
}): Promise<A4ContextInspectionReport> {
  const providerThreads = selectOwnProviderThreads(input.snapshot);
  const antigravityBrainDirs = input.sessionDirs?.antigravityBrainDirs ?? [];
  const claudeProjectsRoot = input.sessionDirs?.claudeProjectsDir ?? null;
  const codexSessionsRoot = input.sessionDirs?.codexSessionsDir ?? null;

  for (const providerThread of providerThreads) {
    const nativeId = providerThread.nativeSessionId;
    if (!nativeId || !SAFE_SESSION_ID_RE.test(nativeId)) continue;
    const driver = String(providerThread.driver);

    if (driver === "antigravity" && antigravityBrainDirs.length > 0) {
      for (const brainDir of antigravityBrainDirs) {
        const logsDir = NodePath.join(brainDir, nativeId, ".system_generated", "logs");
        for (const candidateName of ["transcript_full.jsonl", "transcript.jsonl"]) {
          const candidatePath = NodePath.join(logsDir, candidateName);
          try {
            const content = await NodeFSP.readFile(candidatePath, "utf8");
            if (content.trim().length > 0) {
              return analyzeAntigravityTranscriptJsonl({
                threadId: input.snapshot.threadId,
                nativeSessionId: nativeId,
                sourceFileName: candidateName,
                jsonlContent: content,
              });
            }
          } catch {
            // Try next candidate or profile brain directory.
          }
        }
      }
    }

    if ((driver === "claude" || driver.includes("claude")) && claudeProjectsRoot) {
      const targetFileName = `${nativeId}.jsonl`;
      const found = await findFileNamedRecursive(
        claudeProjectsRoot,
        (name) => name === targetFileName,
        3,
      );
      if (found) {
        try {
          const content = await NodeFSP.readFile(found, "utf8");
          if (content.trim().length > 0) {
            return analyzeClaudeSessionJsonl({
              threadId: input.snapshot.threadId,
              nativeSessionId: nativeId,
              sourceFileName: NodePath.basename(found),
              jsonlContent: content,
            });
          }
        } catch {
          // Fall through to fallback.
        }
      }
    }

    if ((driver === "codex" || driver.includes("codex")) && codexSessionsRoot) {
      const found = await findFileNamedRecursive(
        codexSessionsRoot,
        (name) => name.endsWith(".jsonl") && name.includes(nativeId),
        4,
      );
      if (found) {
        try {
          const content = await NodeFSP.readFile(found, "utf8");
          if (content.trim().length > 0) {
            return analyzeCodexSessionJsonl({
              threadId: input.snapshot.threadId,
              nativeSessionId: nativeId,
              sourceFileName: NodePath.basename(found),
              jsonlContent: content,
            });
          }
        } catch {
          // Fall through to fallback.
        }
      }
    }
  }

  return analyzeFromThreadSnapshot(input.snapshot);
}
