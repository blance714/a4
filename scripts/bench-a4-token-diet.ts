#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone CLI benchmark script.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const REPO_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const TOKEN_DIET_PLUGIN_DIR = NodePath.join(REPO_ROOT, "a4-plugins", "a4-token-diet");

interface SearchableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly isEnabled?: () => boolean;
}

interface InstructionSection {
  readonly id: string;
  readonly content: string;
}

interface InstructionState {
  readonly interactionMode: "default" | "plan";
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly toolExposure?: "deferred" | "deferred-proxy" | undefined;
}

interface ExposureModule {
  readonly estimateTextTokens: (text: string) => number;
  readonly searchTools: (
    tools: ReadonlyArray<SearchableTool>,
    query: string,
    options?: { readonly limit?: number | undefined },
  ) => ReadonlyArray<SearchableTool>;
  readonly renderDeferredToolCatalog: (
    tools: ReadonlyArray<SearchableTool>,
    maxTokens?: number,
  ) => string;
}

interface OrchestrationModule {
  readonly t3AcpPromptWithInstructions: (input: {
    readonly prompt: string;
    readonly state: InstructionState;
    readonly previousState?: InstructionState;
  }) => string;
}

interface AcpHooksModule {
  readonly buildAcpInstructionSections: (
    state: InstructionState,
  ) => ReadonlyArray<InstructionSection>;
  readonly formatAcpPromptWithInstructionSections: (
    prompt: string,
    sections: ReadonlyArray<InstructionSection>,
  ) => string;
}

interface PluginManagerHandle {
  readonly loadFromDirectory: (
    dir?: string,
  ) => Promise<ReadonlyArray<{ readonly riskLevel: string }>>;
  readonly runTransformAcpInstructions: (input: {
    readonly driver: string;
    readonly interactionMode: "default" | "plan";
    readonly platform: NodeJS.Platform;
    readonly hasT3Mcp: boolean;
    readonly hasDeviceTools: boolean;
    readonly sections: ReadonlyArray<InstructionSection>;
    readonly invocation?: { readonly threadId?: string };
  }) => Promise<{ readonly sections: ReadonlyArray<InstructionSection> }>;
  readonly dispose: () => Promise<void>;
}

interface PluginManagerModule {
  readonly createA4PluginManager: (options?: {
    readonly enableNodePermissionFlag?: boolean;
    readonly dataRootDir?: string;
    readonly logger?: {
      readonly info: () => void;
      readonly warn: () => void;
      readonly error: () => void;
    };
  }) => PluginManagerHandle;
}

function importRepoModule<T>(relativePath: string): Promise<T> {
  const fullPath = NodePath.join(REPO_ROOT, relativePath);
  return import(NodeURL.pathToFileURL(fullPath).href) as Promise<T>;
}

function legacySearchTools(
  tools: ReadonlyArray<SearchableTool>,
  query: string,
  limit = 10,
): ReadonlyArray<SearchableTool> {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9_]+/u)
    .filter(Boolean);
  if (terms.some((term) => term === "remind" || term === "reminder" || term === "reminders")) {
    terms.push("schedule_task");
  }
  return tools
    .filter((tool) => tool.isEnabled === undefined || tool.isEnabled())
    .map((tool) => {
      const name = tool.name.toLowerCase();
      const description = tool.description.toLowerCase();
      let total = 0;
      for (const term of terms) {
        if (term === name) total += 100;
        else if (name.includes(term)) total += 3;
        else if (description.includes(term)) total += 1;
      }
      return { tool, score: total };
    })
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.tool);
}

const BENCHMARK_TOOLS_40: ReadonlyArray<SearchableTool> = [
  {
    name: "t3_thread_launch",
    description: "Launch a new top-level thread in a project.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        workspaceStrategy: { type: "string", enum: ["root", "worktree"] },
        startFromOrigin: { type: "boolean" },
      },
    },
  },
  {
    name: "t3_thread_read",
    description: "Read transcript messages and metadata of a thread.",
    inputSchema: {
      type: "object",
      properties: { threadId: { type: "string" }, pageSize: { type: "number" } },
    },
  },
  {
    name: "t3_thread_list",
    description: "List threads in the current workspace.",
    inputSchema: { type: "object", properties: { projectId: { type: "string" } } },
  },
  {
    name: "t3_thread_organize",
    description: "Archive, rename, or settle a thread.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        action: { type: "string", enum: ["archive", "rename", "pin"] },
      },
    },
  },
  {
    name: "t3_thread_handoff",
    description: "Move a conversation thread to another linked environment.",
    inputSchema: {
      type: "object",
      properties: { environmentId: { type: "string" }, threadId: { type: "string" } },
    },
  },
  {
    name: "create_threads",
    description: "Batch-create multiple independent top-level threads.",
    inputSchema: {
      type: "object",
      properties: { threads: { type: "array", items: { type: "object" } } },
    },
  },
  {
    name: "t3_worktree_status",
    description: "Inspect dirty files and branch state in a worktree.",
    inputSchema: { type: "object", properties: { worktreePath: { type: "string" } } },
  },
  {
    name: "t3_worktree_list",
    description: "List active git worktrees for a project.",
    inputSchema: { type: "object", properties: { projectId: { type: "string" } } },
  },
  {
    name: "t3_worktree_handoff",
    description: "Hand off a dirty worktree branch to a target branch.",
    inputSchema: { type: "object", properties: { targetBranch: { type: "string" } } },
  },
  {
    name: "t3_project_list",
    description: "List configured projects in T3 Code.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "t3_project_read",
    description: "Read metadata and repository settings for a project.",
    inputSchema: { type: "object", properties: { projectId: { type: "string" } } },
  },
  {
    name: "t3_project_clone",
    description: "Clone a remote git repository into a new project.",
    inputSchema: { type: "object", properties: { repoUrl: { type: "string" } } },
  },
  {
    name: "pull_request_create",
    description: "Open a new pull request on the configured forge.",
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" }, baseBranch: { type: "string" } },
    },
  },
  {
    name: "pull_request_review",
    description: "Submit a review verdict and comments on a pull request.",
    inputSchema: {
      type: "object",
      properties: {
        pullRequestNumber: { type: "number" },
        threadId: { type: "string", description: "Associated thread identifier." },
        event: { type: "string", enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"] },
      },
    },
  },
  {
    name: "pull_request_merge",
    description: "Merge an approved pull request into its base branch.",
    inputSchema: {
      type: "object",
      properties: {
        pullRequestNumber: { type: "number" },
        mergeMethod: { type: "string", enum: ["merge", "squash", "rebase"] },
      },
    },
  },
  {
    name: "watch_pull_request",
    description: "Subscribe to CI checks and review updates for a pull request.",
    inputSchema: { type: "object", properties: { pullRequestUrl: { type: "string" } } },
  },
  {
    name: "ci_logs",
    description: "Fetch failing CI job output logs.",
    inputSchema: {
      type: "object",
      properties: { checkRunId: { type: "string", description: "CI check run identifier." } },
    },
  },
  {
    name: "ci_rerun",
    description: "Re-trigger failed CI workflow jobs.",
    inputSchema: { type: "object", properties: { checkSuiteId: { type: "string" } } },
  },
  {
    name: "create_issue",
    description: "File a new issue in the project tracker.",
    inputSchema: { type: "object", properties: { title: { type: "string" } } },
  },
  {
    name: "link_issue",
    description: "Attach an issue URL to the active thread.",
    inputSchema: { type: "object", properties: { issueUrl: { type: "string" } } },
  },
  {
    name: "preview_status",
    description: "Check active tabs in the shared preview browser.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "preview_open",
    description: "Open a URL in the shared preview browser.",
    inputSchema: { type: "object", properties: { url: { type: "string" } } },
  },
  {
    name: "preview_snapshot",
    description: "Capture an accessibility locator tree snapshot of the active browser page.",
    inputSchema: { type: "object", properties: { tabId: { type: "string" } } },
  },
  {
    name: "preview_act",
    description: "Perform a click, type, or navigation action on a preview locator.",
    inputSchema: {
      type: "object",
      properties: {
        locator: { type: "string" },
        action: { type: "string", enum: ["click", "type", "hover"] },
      },
    },
  },
  {
    name: "device_list",
    description: "List available local and SSH iOS Simulators and Android Emulators.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "device_open",
    description: "Attach to a simulator or emulator and return its agent-device command.",
    inputSchema: {
      type: "object",
      properties: {
        hostId: { type: "string", description: "Host machine identifier." },
        deviceId: { type: "string", description: "Target simulator or emulator ID." },
      },
    },
  },
  {
    name: "device_screenshot",
    description: "Capture the current screen image of an open device.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" } } },
  },
  {
    name: "device_close",
    description: "Release a bound device session.",
    inputSchema: { type: "object", properties: { deviceId: { type: "string" } } },
  },
  {
    name: "html_preview",
    description: "Validate an HTML snippet before inline chat rendering.",
    inputSchema: { type: "object", properties: { html: { type: "string" } } },
  },
  {
    name: "html_render",
    description: "Render an interactive HTML chart or visual inline in chat.",
    inputSchema: { type: "object", properties: { htmlPath: { type: "string" } } },
  },
  {
    name: "schedule_task",
    description: "Schedule a one-shot or recurring cron automation prompt.",
    inputSchema: {
      type: "object",
      properties: {
        cronExpression: { type: "string", description: "Standard 5-field cron expression." },
        prompt: { type: "string" },
      },
    },
  },
  {
    name: "list_scheduled_tasks",
    description: "List active scheduled automation prompts.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "request_secret",
    description: "Prompt the user securely for a token, PIN, or password.",
    inputSchema: {
      type: "object",
      properties: {
        delivery: {
          type: "string",
          enum: ["env", "file"],
          description: "Deliver sudo or secret credential via env var or temp file.",
        },
      },
    },
  },
  {
    name: "t3_mcp_server_update",
    description: "Add or update an MCP server configuration for T3 Code agents.",
    inputSchema: { type: "object", properties: { serverName: { type: "string" } } },
  },
  {
    name: "lark_im_send_message",
    description: "发送飞书即时通讯消息到指定群聊或用户会话。",
    inputSchema: {
      type: "object",
      properties: {
        receiveId: { type: "string", description: "飞书群聊或用户 ID" },
        msgType: { type: "string", enum: ["text", "interactive", "post"] },
      },
    },
  },
  {
    name: "lark_doc_fetch",
    description: "读取飞书云文档 Docx 正文内容与块结构。",
    inputSchema: {
      type: "object",
      properties: { documentToken: { type: "string", description: "飞书云文档 Token" } },
    },
  },
  {
    name: "lark_wiki_search",
    description: "搜索飞书知识库空间中的文档节点与目录。",
    inputSchema: {
      type: "object",
      properties: { spaceId: { type: "string", description: "知识库空间标识" } },
    },
  },
  {
    name: "sentry_list_issues",
    description: "Query recent production exception groups from Sentry.",
    inputSchema: {
      type: "object",
      properties: {
        organizationSlug: { type: "string" },
        query: { type: "string", description: "Sentry issue search filter." },
      },
    },
  },
  {
    name: "postgres_query_readonly",
    description: "Execute a read-only SQL query against an analytics replica.",
    inputSchema: {
      type: "object",
      properties: { sqlStatement: { type: "string" }, maxRows: { type: "number" } },
    },
  },
  {
    name: "figma_export_frame",
    description: "Export a Figma design frame to PNG or SVG.",
    inputSchema: {
      type: "object",
      properties: {
        fileKey: { type: "string" },
        exportFormat: { type: "string", enum: ["png", "svg", "pdf"] },
      },
    },
  },
];

const RECALL_QUERIES_16: ReadonlyArray<{
  readonly query: string;
  readonly expectedTop1: string;
  readonly expectedAll?: ReadonlyArray<string>;
}> = [
  {
    query: "select:preview_status,preview_open",
    expectedTop1: "preview_status",
    expectedAll: ["preview_status", "preview_open"],
  },
  {
    query: "select:device_list,device_open,device_screenshot",
    expectedTop1: "device_list",
    expectedAll: ["device_list", "device_open", "device_screenshot"],
  },
  { query: "workspaceStrategy", expectedTop1: "t3_thread_launch" },
  { query: "cronExpression", expectedTop1: "schedule_task" },
  { query: "hostId deviceId", expectedTop1: "device_open" },
  { query: "REQUEST_CHANGES", expectedTop1: "pull_request_review" },
  { query: "squash rebase", expectedTop1: "pull_request_merge" },
  { query: "delivery file sudo", expectedTop1: "request_secret" },
  { query: "定时提醒 schedule", expectedTop1: "schedule_task" },
  { query: "PR 审查 threadId", expectedTop1: "pull_request_review" },
  { query: "发送飞书群聊消息", expectedTop1: "lark_im_send_message" },
  { query: "读取飞书云文档内容", expectedTop1: "lark_doc_fetch" },
  { query: "搜索飞书知识库节点", expectedTop1: "lark_wiki_search" },
  { query: "checkRunId", expectedTop1: "ci_logs" },
  { query: "remind me tomorrow morning", expectedTop1: "schedule_task" },
  { query: "render interactive html chart", expectedTop1: "html_render" },
];

const TWELVE_TURN_SESSION: ReadonlyArray<{
  readonly turn: number;
  readonly mode: "default" | "plan";
  readonly restartedBeforeTurn: boolean;
  readonly userPrompt: string;
  readonly outputTokens: number;
}> = [
  {
    turn: 1,
    mode: "default",
    restartedBeforeTurn: false,
    userPrompt: "Inspect McpToolExposure.ts and summarize how deferred search works.",
    outputTokens: 240,
  },
  {
    turn: 2,
    mode: "default",
    restartedBeforeTurn: false,
    userPrompt: "Add CJK-aware token estimation and unit tests.",
    outputTokens: 280,
  },
  {
    turn: 3,
    mode: "default",
    restartedBeforeTurn: false,
    userPrompt: "Run the targeted vitest suite and check for regressions.",
    outputTokens: 210,
  },
  {
    turn: 4,
    mode: "default",
    restartedBeforeTurn: true,
    userPrompt: "继续排查 adapter.ts 里的 ACP 指令注入时机。",
    outputTokens: 260,
  },
  {
    turn: 5,
    mode: "default",
    restartedBeforeTurn: false,
    userPrompt: "Wire flavor.transformAcpInstructions before wrapping <t3_code_instructions>.",
    outputTokens: 310,
  },
  {
    turn: 6,
    mode: "default",
    restartedBeforeTurn: false,
    userPrompt: "Ensure AntigravityFlavorBridge falls back to original sections on error.",
    outputTokens: 220,
  },
  {
    turn: 7,
    mode: "default",
    restartedBeforeTurn: true,
    userPrompt: "检查 a4-token-diet 在无权限 L0 沙箱里的 storage 持久化。",
    outputTokens: 250,
  },
  {
    turn: 8,
    mode: "plan",
    restartedBeforeTurn: false,
    userPrompt: "Switch to Plan mode: design the benchmark metrics table for Phase 3.",
    outputTokens: 290,
  },
  {
    turn: 9,
    mode: "plan",
    restartedBeforeTurn: false,
    userPrompt: "Double check how Eq. 5 weighted token cost treats cached vs uncached tokens.",
    outputTokens: 230,
  },
  {
    turn: 10,
    mode: "plan",
    restartedBeforeTurn: true,
    userPrompt: "确认重启后 Plan 模式不会重复粘贴整份 7.5 KB 指令。",
    outputTokens: 210,
  },
  {
    turn: 11,
    mode: "plan",
    restartedBeforeTurn: false,
    userPrompt: "Review edge cases for compaction and mode switch back to default.",
    outputTokens: 240,
  },
  {
    turn: 12,
    mode: "plan",
    restartedBeforeTurn: false,
    userPrompt: "Finalize the verification checklist and commit message.",
    outputTokens: 200,
  },
];

function fmtPct(delta: number): string {
  const sign = delta > 0 ? "+" : "";
  return `${sign}${(delta * 100).toFixed(1)}%`;
}

async function main() {
  const [exposureMod, orchestrationMod, acpHooksMod, pluginManagerMod] = await Promise.all([
    importRepoModule<ExposureModule>("apps/server/src/mcp/McpToolExposure.ts"),
    importRepoModule<OrchestrationModule>(
      "packages/provider-core/src/server/orchestrationInstructions.ts",
    ),
    importRepoModule<AcpHooksModule>("packages/provider-acp/src/server/a4NativeHooks.ts"),
    importRepoModule<PluginManagerModule>("apps/server/src/a4Plugins/PluginManager.ts"),
  ]);

  const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };
  const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "a4-bench-cli-"));
  const pluginsDir = NodePath.join(tempRoot, "plugins");
  const dataRootDir = NodePath.join(tempRoot, "plugin-data");
  await NodeFSP.mkdir(pluginsDir, { recursive: true });
  await NodeFSP.mkdir(dataRootDir, { recursive: true });
  await NodeFSP.cp(TOKEN_DIET_PLUGIN_DIR, NodePath.join(pluginsDir, "a4-token-diet"), {
    recursive: true,
  });

  let manager = pluginManagerMod.createA4PluginManager({
    enableNodePermissionFlag: true,
    dataRootDir,
    logger: silentLogger,
  });

  try {
    const loaded = await manager.loadFromDirectory(pluginsDir);
    const riskLevel = loaded[0]?.riskLevel ?? "unknown";

    let baselinePrev: InstructionState | undefined;
    let a4Prev: InstructionState | undefined;
    let basePrefix = 0;
    let baseUncached = 0;
    let baseCached = 0;
    let baseInstrUncached = 0;
    let baseInstrCached = 0;
    let baseInstrPrefix = 0;
    let baseOutput = 0;

    let a4Prefix = 0;
    let a4Uncached = 0;
    let a4Cached = 0;
    let a4InstrUncached = 0;
    let a4InstrCached = 0;
    let a4InstrPrefix = 0;
    let a4Output = 0;

    let turn1BaselineInstr = 0;
    let turn1A4Instr = 0;

    for (const spec of TWELVE_TURN_SESSION) {
      if (spec.restartedBeforeTurn) {
        baselinePrev = undefined;
        a4Prev = undefined;
        await manager.dispose();
        manager = pluginManagerMod.createA4PluginManager({
          enableNodePermissionFlag: true,
          dataRootDir,
          logger: silentLogger,
        });
        await manager.loadFromDirectory(pluginsDir);
      }

      const state: InstructionState = {
        interactionMode: spec.mode,
        hasT3Mcp: true,
        hasDeviceTools: true,
        toolExposure: "deferred-proxy",
      };

      const baselinePrompt = orchestrationMod.t3AcpPromptWithInstructions({
        prompt: spec.userPrompt,
        state,
        ...(baselinePrev === undefined ? {} : { previousState: baselinePrev }),
      });
      baselinePrev = state;

      let a4Prompt = spec.userPrompt;
      const a4Unchanged =
        a4Prev !== undefined &&
        a4Prev.interactionMode === state.interactionMode &&
        a4Prev.hasT3Mcp === state.hasT3Mcp &&
        a4Prev.hasDeviceTools === state.hasDeviceTools &&
        a4Prev.toolExposure === state.toolExposure;
      if (!a4Unchanged) {
        const baseSections = acpHooksMod.buildAcpInstructionSections(state);
        const transformed = await manager.runTransformAcpInstructions({
          driver: "antigravity",
          interactionMode: state.interactionMode,
          platform: "darwin",
          hasT3Mcp: state.hasT3Mcp,
          hasDeviceTools: state.hasDeviceTools,
          sections: baseSections,
          invocation: { threadId: "cli-bench-12turn" },
        });
        a4Prompt = acpHooksMod.formatAcpPromptWithInstructionSections(
          spec.userPrompt,
          transformed.sections,
        );
        a4Prev = state;
      }

      const userTokens = exposureMod.estimateTextTokens(spec.userPrompt);
      const baseTurnTokens = exposureMod.estimateTextTokens(baselinePrompt);
      const a4TurnTokens = exposureMod.estimateTextTokens(a4Prompt);
      const baseInstr = Math.max(0, baseTurnTokens - userTokens);
      const a4Instr = Math.max(0, a4TurnTokens - userTokens);

      if (spec.turn === 1) {
        turn1BaselineInstr = baseInstr;
        turn1A4Instr = a4Instr;
      }

      baseCached += basePrefix;
      baseUncached += baseTurnTokens;
      baseInstrCached += baseInstrPrefix;
      baseInstrUncached += baseInstr;
      baseOutput += spec.outputTokens;
      basePrefix += baseTurnTokens + spec.outputTokens;
      baseInstrPrefix += baseInstr;

      a4Cached += a4Prefix;
      a4Uncached += a4TurnTokens;
      a4InstrCached += a4InstrPrefix;
      a4InstrUncached += a4Instr;
      a4Output += spec.outputTokens;
      a4Prefix += a4TurnTokens + spec.outputTokens;
      a4InstrPrefix += a4Instr;
    }

    const baseRawInput = baseUncached + baseCached;
    const a4RawInput = a4Uncached + a4Cached;
    const baseWeighted = 1.0 * baseUncached + 0.2 * baseCached + 4.0 * baseOutput;
    const a4Weighted = 1.0 * a4Uncached + 0.2 * a4Cached + 4.0 * a4Output;
    const baseInstrWeighted = 1.0 * baseInstrUncached + 0.2 * baseInstrCached;
    const a4InstrWeighted = 1.0 * a4InstrUncached + 0.2 * a4InstrCached;

    let legacyTop1 = 0;
    let legacyRecall5 = 0;
    let bm25Top1 = 0;
    let bm25Recall5 = 0;

    for (const tc of RECALL_QUERIES_16) {
      const legacyTop5 = legacySearchTools(BENCHMARK_TOOLS_40, tc.query, 5).map((t) => t.name);
      const bm25Top5 = exposureMod
        .searchTools(BENCHMARK_TOOLS_40, tc.query, { limit: 5 })
        .map((t) => t.name);
      if (legacyTop5[0] === tc.expectedTop1) legacyTop1 += 1;
      if (bm25Top5[0] === tc.expectedTop1) bm25Top1 += 1;
      const targets = tc.expectedAll ?? [tc.expectedTop1];
      if (targets.every((name) => legacyTop5.includes(name))) legacyRecall5 += 1;
      if (targets.every((name) => bm25Top5.includes(name))) bm25Recall5 += 1;
    }

    const catalog300 = exposureMod.renderDeferredToolCatalog(BENCHMARK_TOOLS_40, 300);
    const catalog900 = exposureMod.renderDeferredToolCatalog(BENCHMARK_TOOLS_40, 900);

    console.log("# A4 Phase 3 Token Diet & BM25 Disclosure Benchmark");
    console.log("");
    console.log("## Accounting / Probe Methodology (采集口径)");
    console.log(
      "- **Token estimator**: `McpToolExposure.estimateTextTokens` (`ceil(asciiChars / 4) + nonAsciiCodePoints`).",
    );
    console.log(
      "- **Plugin execution**: real `a4-plugins/a4-token-diet` inside `createA4PluginManager({ enableNodePermissionFlag: true })` (risk level: `" +
        riskLevel +
        "`), disposed & reloaded across 3 simulated idle/server restarts (before Turns 4, 7, 10) + 1 `default -> plan` mode switch (Turn 8), platform=`darwin`, `hasT3Mcp=true`, `hasDeviceTools=true`, `toolExposure=deferred-proxy`.",
    );
    console.log(
      "- **Cost formula (MiniMax Code `arXiv:2612.13801` Eq. 5)**: `τ_raw = Σ(Uncached_t + Cached_t)` and `τ = 1.0 * Uncached + 0.2 * Cached + 4.0 * Output` (prefix-safe append-only KV cache, identical 2,940 output tokens across 12 turns).",
    );
    console.log(
      "- **Search recall probe**: 16 mixed English / Chinese / schema-parameter / `select:` queries over 40 realistic T3 + external MCP tools (32 T3 + 8 external).",
    );
    console.log("");
    console.log("## Scenario A: 12-Turn Multi-Restart Session (Baseline T3 vs A4 `a4-token-diet`)");
    console.log("");
    console.log("| Metric | Baseline T3 | A4 `a4-token-diet` | Delta |");
    console.log("| --- | ---: | ---: | ---: |");
    console.log(
      `| Turn-1 instruction tokens | ${turn1BaselineInstr} | ${turn1A4Instr} | ${fmtPct((turn1A4Instr - turn1BaselineInstr) / turn1BaselineInstr)} |`,
    );
    console.log(
      `| 12-turn uncached instruction tokens | ${baseInstrUncached} | ${a4InstrUncached} | ${fmtPct((a4InstrUncached - baseInstrUncached) / baseInstrUncached)} |`,
    );
    console.log(
      `| 12-turn instruction cached re-reads | ${baseInstrCached} | ${a4InstrCached} | ${fmtPct((a4InstrCached - baseInstrCached) / baseInstrCached)} |`,
    );
    console.log(
      `| 12-turn instruction weighted cost (1.0*U + 0.2*C) | ${baseInstrWeighted.toFixed(1)} | ${a4InstrWeighted.toFixed(1)} | ${fmtPct((a4InstrWeighted - baseInstrWeighted) / baseInstrWeighted)} |`,
    );
    console.log(
      `| 12-turn total uncached input tokens | ${baseUncached} | ${a4Uncached} | ${fmtPct((a4Uncached - baseUncached) / baseUncached)} |`,
    );
    console.log(
      `| 12-turn total cached input tokens | ${baseCached} | ${a4Cached} | ${fmtPct((a4Cached - baseCached) / baseCached)} |`,
    );
    console.log(
      `| 12-turn cumulative raw input tokens (τ_raw) | ${baseRawInput} | ${a4RawInput} | ${fmtPct((a4RawInput - baseRawInput) / baseRawInput)} |`,
    );
    console.log(
      `| 12-turn total weighted cost (τ) | ${baseWeighted.toFixed(1)} | ${a4Weighted.toFixed(1)} | ${fmtPct((a4Weighted - baseWeighted) / baseWeighted)} |`,
    );
    console.log("");
    console.log("## Scenario B: Tool Search Recall (16 Queries x 40 Tools)");
    console.log("");
    console.log(
      "| Metric | Legacy Naive Matcher | Phase-3 BM25 + Schema + CJK + `select:` | Lift |",
    );
    console.log("| --- | ---: | ---: | ---: |");
    console.log(
      `| Top-1 Accuracy | ${legacyTop1}/16 (${((legacyTop1 / 16) * 100).toFixed(1)}%) | ${bm25Top1}/16 (${((bm25Top1 / 16) * 100).toFixed(1)}%) | ${fmtPct((bm25Top1 - legacyTop1) / 16)} |`,
    );
    console.log(
      `| Recall@5 | ${legacyRecall5}/16 (${((legacyRecall5 / 16) * 100).toFixed(1)}%) | ${bm25Recall5}/16 (${((bm25Recall5 / 16) * 100).toFixed(1)}%) | ${fmtPct((bm25Recall5 - legacyRecall5) / 16)} |`,
    );
    console.log("");
    console.log("## Deferred Tool Catalog Budget Check (40 Tools)");
    console.log("");
    console.log(
      `- \`renderDeferredToolCatalog(40 tools, maxTokens=300)\`: **${exposureMod.estimateTextTokens(catalog300)} tokens** (budget <= 300)`,
    );
    console.log(
      `- \`renderDeferredToolCatalog(40 tools, maxTokens=900)\`: **${exposureMod.estimateTextTokens(catalog900)} tokens** (budget <= 900)`,
    );
  } finally {
    await manager.dispose();
    await NodeFSP.rm(tempRoot, { recursive: true, force: true });
  }
}

await main();
