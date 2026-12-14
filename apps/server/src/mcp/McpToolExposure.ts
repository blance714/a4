import type { McpToolExposureMode } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

// Listed because output requests name it: an agent with its own `tool_search` only finds listed tools.
const PROXY_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  ...DIRECT_TOOLS,
  TOOL_CALL,
  "t3_submit_output",
]);

const MAX_RESULTS = 10;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so JSON schemas never truncate.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

const BM25_K1 = 1.5;
const BM25_B = 0.75;
const BM25_NAME_WEIGHT = 3.0;
const BM25_DESC_WEIGHT = 1.5;
const BM25_SCHEMA_WEIGHT = 1.0;
const EXACT_NAME_BOOST = 100;
const MAX_TOKEN_LENGTH = 64;
const MAX_SCHEMA_DEPTH = 8;
const MAX_SCHEMA_STRINGS = 256;
const MAX_SCHEMA_STRING_CHARS = 512;

const CATALOG_FAMILY_ORDER = [
  "thread",
  "worktree",
  "project",
  "pull_requests",
  "issues",
  "preview",
  "device",
  "visuals",
  "automation",
  "auth_env",
  "other",
] as const;

export type DeferredToolCatalogFamily = (typeof CATALOG_FAMILY_ORDER)[number];

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface ToolSearchResult {
  readonly tools: ReadonlyArray<ListedTool>;
  /** Present when more tools matched than the caps let through. */
  readonly notice?: string;
}

export interface SearchableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly isEnabled?: () => boolean;
}

const DOMAIN_TOOL_GUIDANCE: Readonly<Partial<Record<DeferredToolCatalogFamily, string>>> = {
  preview:
    "Browser (`preview_*`): call `preview_status` first, then `preview_open` only if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if `preview_open` says unsupported, the user asks, or 2 preview calls fail on one step (quote the error). Close any tab you opened before replying unless the user asked for it or uses it.",
  device:
    "Devices (`device_*`): 1) `device_list` unless you have `hostId` and `deviceId`; 2) `device_open(hostId, deviceId)` -> run its returned bound `agent-device` command for every app launch/relaunch, deep link, tap, text entry, alert, setting, screenshot, and recording (`open <app>` first; re-call `device_open` if lost); 3) `device_screenshot` to view. Never drive UI via `xcrun simctl`, `idb`, `adb`, ssh, or wrappers (fine for builds, installs, sync, Metro, port forwards, logs, test runners, `simctl addmedia`/keychain). On rejected/stale selectors retry another bound approach; after 2 ineffective inputs report and move on. On other failures quote the error and follow its advice once without reusing/closing another session unasked; when delegating device work pass `hostId` & `deviceId` and require `device_open`.",
  visuals:
    "Visuals (`html_preview` / `html_render`): pass an HTML file path or inline HTML to `html_preview` first, then `html_render` with its `contentHeight` (do not announce or restate the rendered page; never start a server). Leave `html`, `body`, and the outer element with no background color, outer border, or side padding; never use `vh` or `height:100%`; use `:root` theme CSS variables (`--foreground`, `--card`, `--border`, `--secondary`, `--chart-1..6`, `--radius`, `--font-sans`, `--font-mono`). For an image to post or send elsewhere, output a `.png` file path instead of `html_render`.",
  thread:
    "Threads (`t3_thread_*` / `create_threads`): launch new top-level threads only when the user explicitly asks ('subagent', 'delegate', and 'parallel' never mean one). For a worktree thread set `workspaceStrategy`: honor a requested base; independent work uses default `remote/branch` with `startFromOrigin:true` (or local default if no remote); unpublished commits or dependent work use local base; omitting `workspaceStrategy` targets project root, not your worktree. Read any given thread id with `t3_thread_read` first; settle threads with `t3_thread_organize`; mention threads by their `link` verbatim.",
  auth_env:
    "Secrets & environments: call `request_secret` for any login, token, PIN, pairing code, or sudo password only the user can give (never ask in chat; for `sudo -n <cmd>`, use `delivery:'file'` and run `sudo -S -p '' <cmd> < \"$file\"`). Use `t3_environment_links` to list other machines (pass `environmentId` to act there; `t3_thread_handoff` moves this thread; `t3_environment_link` with a `hint` pairs an unlinked machine; never ask pairing codes in chat). Use `t3_mcp_server_update` to add or edit T3 MCP servers, never `settings.json`.",
  automation:
    "Scheduled tasks (`schedule_task`): pass `schedule` as a structured object (`{type:'interval',everyMs}`, `{type:'fixed_time',timeOfDay,weekdays?}`, `{type:'once',runAt}`, or `{type:'webhook'}`). When asked only to schedule, call `schedule_task` without executing its prompt now, and report the returned next run time or `webhookUrl`.",
};

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and, in dynamic mode, lists them to the session from now on. */
    readonly search: (
      providerSessionId: string,
      query: string,
      options?: { readonly mode?: McpToolExposureMode | undefined },
    ) => Effect.Effect<ToolSearchResult>;
    /** Returns domain usage manuals once per session for matched deferred tool families. */
    readonly takeGuidance: (
      providerSessionId: string,
      matchedTools: ReadonlyArray<Pick<ListedTool, "name">>,
    ) => string | undefined;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      mode?: McpToolExposureMode,
    ) => boolean;
  }
>()("t3/mcp/McpToolExposure") {}

/** CJK-aware token estimator: ASCII at ceil(count / 4), non-ASCII code points at 1 token each. */
export function estimateTextTokens(text: string): number {
  let asciiCount = 0;
  let nonAsciiCount = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x7f) {
      asciiCount += 1;
    } else {
      nonAsciiCount += 1;
    }
  }
  return Math.ceil(asciiCount / 4) + nonAsciiCount;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Extracts parameter names, nested property descriptions, and enum string literals from JSON Schema. */
export function flattenInputSchema(schema: unknown): ReadonlyArray<string> {
  const collected: Array<string> = [];
  const visited = new WeakSet<object>();

  const pushString = (value: unknown) => {
    if (typeof value !== "string" || collected.length >= MAX_SCHEMA_STRINGS) return;
    const trimmed = value.trim();
    if (trimmed.length === 0) return;
    collected.push(
      trimmed.length > MAX_SCHEMA_STRING_CHARS
        ? trimmed.slice(0, MAX_SCHEMA_STRING_CHARS)
        : trimmed,
    );
  };

  const visit = (node: unknown, depth: number) => {
    if (depth > MAX_SCHEMA_DEPTH || collected.length >= MAX_SCHEMA_STRINGS) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth + 1);
      }
      return;
    }
    if (!isPlainRecord(node) || visited.has(node)) return;
    visited.add(node);

    pushString(node.description);
    pushString(node.title);
    pushString(node.const);

    if (Array.isArray(node.enum)) {
      for (const literal of node.enum) {
        pushString(literal);
      }
    }

    if (isPlainRecord(node.properties)) {
      for (const [propName, propSchema] of Object.entries(node.properties)) {
        pushString(propName);
        visit(propSchema, depth + 1);
      }
    }

    if (node.items !== undefined) visit(node.items, depth + 1);
    if (isPlainRecord(node.additionalProperties)) visit(node.additionalProperties, depth + 1);
    if (Array.isArray(node.anyOf)) visit(node.anyOf, depth + 1);
    if (Array.isArray(node.oneOf)) visit(node.oneOf, depth + 1);
    if (Array.isArray(node.allOf)) visit(node.allOf, depth + 1);
    if (Array.isArray(node.prefixItems)) visit(node.prefixItems, depth + 1);
    if (isPlainRecord(node.$defs)) {
      for (const def of Object.values(node.$defs)) {
        visit(def, depth + 1);
      }
    }
    if (isPlainRecord(node.definitions)) {
      for (const def of Object.values(node.definitions)) {
        visit(def, depth + 1);
      }
    }
  };

  visit(schema, 0);
  return collected;
}

function singularizeLatinToken(token: string): string | undefined {
  if (token.length < 4 || !token.endsWith("s")) return undefined;
  if (
    token.endsWith("ss") ||
    token.endsWith("us") ||
    token.endsWith("is") ||
    token.endsWith("as")
  ) {
    return undefined;
  }
  if (token.length >= 5 && token.endsWith("ies")) {
    return `${token.slice(0, -3)}y`;
  }
  if (
    token.length >= 5 &&
    (token.endsWith("ses") ||
      token.endsWith("xes") ||
      token.endsWith("ches") ||
      token.endsWith("shes"))
  ) {
    return token.slice(0, -2);
  }
  return token.slice(0, -1);
}

const LATIN_SEGMENT_RE = /[A-Za-z0-9_]+/gu;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

function tokenizeText(text: string): Array<string> {
  const tokens: Array<string> = [];

  for (const match of text.matchAll(LATIN_SEGMENT_RE)) {
    const raw = match[0];
    if (raw.length === 0 || raw.length > MAX_TOKEN_LENGTH) continue;
    const rawLower = raw.toLowerCase();
    const underscoreParts = raw.split("_").filter(Boolean);
    if (underscoreParts.length > 1) {
      tokens.push(rawLower);
    }
    for (const part of underscoreParts) {
      const camelParts = part
        .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
        .split(" ")
        .filter(Boolean);
      const partLower = part.toLowerCase();
      if (camelParts.length > 1) {
        tokens.push(partLower);
      }
      for (const sub of camelParts) {
        const lower = sub.toLowerCase();
        tokens.push(lower);
        const singular = singularizeLatinToken(lower);
        if (singular !== undefined) {
          tokens.push(singular);
        }
      }
    }
  }

  for (const match of text.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(match[0]);
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      if (ch !== undefined) {
        tokens.push(ch);
      }
      if (i + 1 < chars.length) {
        const next = chars[i + 1];
        if (ch !== undefined && next !== undefined) {
          tokens.push(`${ch}${next}`);
        }
      }
    }
  }

  return tokens;
}

interface FieldStats {
  readonly tfByDoc: ReadonlyArray<ReadonlyMap<string, number>>;
  readonly docLengths: ReadonlyArray<number>;
  readonly avgDocLength: number;
  readonly docFreq: ReadonlyMap<string, number>;
}

function buildFieldStats(docTokens: ReadonlyArray<ReadonlyArray<string>>): FieldStats {
  const tfByDoc: Array<Map<string, number>> = [];
  const docLengths: Array<number> = [];
  const docFreq = new Map<string, number>();
  let totalLength = 0;

  for (const tokens of docTokens) {
    const tf = new Map<string, number>();
    for (const token of tokens) {
      tf.set(token, (tf.get(token) ?? 0) + 1);
    }
    for (const term of tf.keys()) {
      docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
    }
    tfByDoc.push(tf);
    docLengths.push(tokens.length);
    totalLength += tokens.length;
  }

  const avgDocLength = docTokens.length > 0 ? totalLength / docTokens.length : 0;
  return { tfByDoc, docLengths, avgDocLength, docFreq };
}

function scoreFieldBm25(
  stats: FieldStats,
  docIndex: number,
  queryTerms: ReadonlyArray<string>,
  corpusSize: number,
): number {
  const tfMap = stats.tfByDoc[docIndex];
  const dl = stats.docLengths[docIndex] ?? 0;
  if (tfMap === undefined || dl === 0 || stats.avgDocLength === 0) return 0;

  let total = 0;
  const lengthNorm = 1 - BM25_B + BM25_B * (dl / stats.avgDocLength);

  for (const term of queryTerms) {
    const tf = tfMap.get(term) ?? 0;
    if (tf === 0) continue;
    const df = stats.docFreq.get(term) ?? 0;
    const idf = Math.log(1 + (corpusSize - df + 0.5) / (df + 0.5));
    total += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * lengthNorm));
  }

  return total;
}

export function searchTools(
  allTools: ReadonlyArray<SearchableTool>,
  query: string,
  options?: { readonly limit?: number | undefined },
): ReadonlyArray<SearchableTool> {
  const limit = options?.limit ?? MAX_RESULTS;
  const enabledTools = allTools.filter(
    (tool) =>
      tool.name !== TOOL_SEARCH &&
      tool.name !== TOOL_CALL &&
      (tool.isEnabled === undefined || tool.isEnabled()),
  );
  if (enabledTools.length === 0) return [];

  const trimmedQuery = query.trim();
  if (trimmedQuery.length === 0) return [];

  if (trimmedQuery.toLowerCase().startsWith("select:")) {
    const requestedNames = trimmedQuery
      .slice("select:".length)
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const byExactName = new Map<string, SearchableTool>();
    const byLowerName = new Map<string, SearchableTool>();
    for (const tool of enabledTools) {
      byExactName.set(tool.name, tool);
      const lower = tool.name.toLowerCase();
      if (!byLowerName.has(lower)) {
        byLowerName.set(lower, tool);
      }
    }
    const selected: Array<SearchableTool> = [];
    const seen = new Set<string>();
    for (const requested of requestedNames) {
      const matched = byExactName.get(requested) ?? byLowerName.get(requested.toLowerCase());
      if (matched !== undefined && !seen.has(matched.name)) {
        seen.add(matched.name);
        selected.push(matched);
        if (selected.length >= limit) break;
      }
    }
    return selected;
  }

  const rawWords = trimmedQuery
    .toLowerCase()
    .split(/[^a-z0-9_]+/u)
    .filter(Boolean);
  const exactNames = new Set(rawWords);
  const queryTokenList = tokenizeText(trimmedQuery);

  if (rawWords.some((term) => term === "remind" || term === "reminder" || term === "reminders")) {
    exactNames.add("schedule_task");
    queryTokenList.push("schedule_task");
  }
  if (rawWords.some((term) => term === "pr" || term === "prs")) {
    queryTokenList.push("pull_request", "pull", "request");
  }
  if (trimmedQuery.includes("审查")) {
    queryTokenList.push("review");
  }

  const queryTerms = Array.from(new Set(queryTokenList));
  if (queryTerms.length === 0 && exactNames.size === 0) return [];

  const families = enabledTools.map((tool) => classifyDeferredToolFamily(tool.name));
  const nameStats = buildFieldStats(
    enabledTools.map((tool, index) => tokenizeText(`${tool.name} ${families[index]}`)),
  );
  const descStats = buildFieldStats(enabledTools.map((tool) => tokenizeText(tool.description)));
  const schemaStats = buildFieldStats(
    enabledTools.map((tool) => tokenizeText(flattenInputSchema(tool.inputSchema).join(" "))),
  );

  const corpusSize = enabledTools.length;
  return enabledTools
    .map((tool, index) => {
      const exactBoost = exactNames.has(tool.name.toLowerCase()) ? EXACT_NAME_BOOST : 0;
      const familyBoost = exactNames.has(families[index] ?? "") ? EXACT_NAME_BOOST / 2 : 0;
      const bm25Score =
        BM25_NAME_WEIGHT * scoreFieldBm25(nameStats, index, queryTerms, corpusSize) +
        BM25_DESC_WEIGHT * scoreFieldBm25(descStats, index, queryTerms, corpusSize) +
        BM25_SCHEMA_WEIGHT * scoreFieldBm25(schemaStats, index, queryTerms, corpusSize);
      return { tool, score: exactBoost + familyBoost + bm25Score, prefixed: startsWithTerm(tool, rawWords) };
    })
    .filter((match) => match.score > 0)
    .toSorted((a, b) => b.score - a.score || Number(b.prefixed) - Number(a.prefixed))
    .slice(0, limit)
    .map((match) => match.tool);
}

export function classifyDeferredToolFamily(name: string): DeferredToolCatalogFamily {
  if (name.startsWith("t3_thread_") || name === "create_threads") return "thread";
  if (name.startsWith("t3_worktree_")) return "worktree";
  if (name.startsWith("t3_project_")) return "project";
  if (name.startsWith("pull_request_") || name.includes("pull_request") || name.startsWith("ci_")) {
    return "pull_requests";
  }
  if (name.startsWith("issue_") || name.includes("_issue") || name === "link_issue") {
    return "issues";
  }
  if (name.startsWith("preview_") || name.startsWith("t3_preview_")) return "preview";
  if (name.startsWith("device_")) return "device";
  if (name.startsWith("html_")) return "visuals";
  if (
    name === "schedule_task" ||
    name === "list_scheduled_tasks" ||
    name === "delete_scheduled_task" ||
    name === "run_scheduled_task_now"
  ) {
    return "automation";
  }
  if (
    name === "request_secret" ||
    name.startsWith("t3_environment_") ||
    name.startsWith("t3_mcp_")
  ) {
    return "auth_env";
  }
  return "other";
}

/**
 * Renders a deterministic, prefix-frozen `<t3_deferred_tool_catalog>` enforcing the
 * All-or-Count Group Invariant: every group lists either all exact tool names or a count header.
 */
export function renderDeferredToolCatalog(
  tools: ReadonlyArray<SearchableTool>,
  maxTokens = 900,
): string {
  const grouped = new Map<DeferredToolCatalogFamily, Set<string>>();
  for (const tool of tools) {
    if (
      tool.name === TOOL_SEARCH ||
      tool.name === TOOL_CALL ||
      (tool.isEnabled !== undefined && !tool.isEnabled())
    ) {
      continue;
    }
    const family = classifyDeferredToolFamily(tool.name);
    const bucket = grouped.get(family) ?? new Set<string>();
    bucket.add(tool.name);
    grouped.set(family, bucket);
  }

  const groups = CATALOG_FAMILY_ORDER.flatMap((family, orderIndex) => {
    const namesSet = grouped.get(family);
    if (namesSet === undefined || namesSet.size === 0) return [];
    const names = Array.from(namesSet).toSorted((a, b) => a.localeCompare(b));
    const unit = names.length === 1 ? "tool" : "tools";
    const countLine = `${family}: ${names.length} ${unit} - tool_search("${family}")`;
    const fullLine = `${family} (${names.length}): ${names.join(", ")}`;
    return [
      {
        family,
        orderIndex,
        countLine,
        fullLine,
        fullTokens: estimateTextTokens(fullLine),
        upgradeCost: estimateTextTokens(fullLine) - estimateTextTokens(countLine),
      },
    ];
  });

  if (groups.length === 0) return "";

  const expanded = new Set<DeferredToolCatalogFamily>();
  const renderCandidate = () => {
    const lines = groups.map((group) =>
      expanded.has(group.family) ? group.fullLine : group.countLine,
    );
    return `<t3_deferred_tool_catalog>\n${lines.join("\n")}\n</t3_deferred_tool_catalog>`;
  };

  const cheapestFirst = groups.toSorted(
    (a, b) =>
      a.upgradeCost - b.upgradeCost || a.fullTokens - b.fullTokens || a.orderIndex - b.orderIndex,
  );

  for (const group of cheapestFirst) {
    expanded.add(group.family);
    if (estimateTextTokens(renderCandidate()) > maxTokens) {
      expanded.delete(group.family);
    }
  }

  return renderCandidate();
}

const startsWithTerm = (tool: Pick<SearchableTool, "name">, terms: ReadonlyArray<string>) =>
  terms.some((term) => tool.name.toLowerCase().startsWith(term));

const searchResult = (tools: ReadonlyArray<ListedTool>, matched: number): ToolSearchResult => {
  const omitted = matched - tools.length;
  if (omitted === 0) return { tools };
  return {
    tools,
    notice: `More tools matched than shown (${omitted} omitted). Search a more specific name.`,
  };
};

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

export const make = (
  tools: () => ReadonlyArray<SearchableTool>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, Set<string>>();
  const deliveredGuidance = new Map<string, Set<DeferredToolCatalogFamily>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
    }
  };
  const takeGuidance = (
    providerSessionId: string,
    matchedTools: ReadonlyArray<Pick<ListedTool, "name">>,
  ): string | undefined => {
    if (matchedTools.length === 0) return undefined;
    const seen = deliveredGuidance.get(providerSessionId) ?? new Set<DeferredToolCatalogFamily>();
    deliveredGuidance.delete(providerSessionId);
    deliveredGuidance.set(providerSessionId, seen);
    for (const oldest of deliveredGuidance.keys()) {
      if (deliveredGuidance.size <= MAX_SESSIONS) break;
      deliveredGuidance.delete(oldest);
    }
    const blocks: Array<string> = [];
    for (const family of CATALOG_FAMILY_ORDER) {
      if (seen.has(family)) continue;
      const manual = DOMAIN_TOOL_GUIDANCE[family];
      if (manual === undefined) continue;
      if (matchedTools.some((tool) => classifyDeferredToolFamily(tool.name) === family)) {
        seen.add(family);
        blocks.push(manual);
      }
    }
    return blocks.length === 0 ? undefined : blocks.join("\n\n");
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query, options) {
      const matches = searchTools(tools(), query, { limit: Infinity });
      const found = matches.slice(0, MAX_RESULTS);
      if (options?.mode === "deferred-proxy") {
        const results: Array<ListedTool> = [];
        for (const tool of found) {
          const withSchema: ListedTool = {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          };
          if (utf8Bytes({ tools: [...results, withSchema] }) <= MAX_PROXY_SCHEMA_BYTES) {
            results.push(withSchema);
            continue;
          }
          const compact: ListedTool = { name: tool.name, description: tool.description };
          if (utf8Bytes({ tools: [...results, compact] }) <= MAX_PROXY_SCHEMA_BYTES) {
            results.push(compact);
            continue;
          }
          if (results.length === 0) {
            results.push({
              name: tool.name,
              description: `${tool.description.slice(0, 200)} (Truncated: exceeds response budget.)`,
            });
          }
          break;
        }
        return searchResult(results, matches.length);
      }
      if (found.length > 0) {
        load(
          providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return searchResult(
        found.map(({ name, description }) => ({ name, description })),
        matches.length,
      );
    }),
    takeGuidance,
    isListed: (providerSessionId, tool, mode = "deferred") =>
      mode === "deferred-proxy"
        ? PROXY_DIRECT_TOOLS.has(tool)
        : DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true,
  });
};
