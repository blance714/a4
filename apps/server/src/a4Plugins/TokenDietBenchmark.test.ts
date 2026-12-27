// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilities,
  buildAcpInstructionSections,
  formatAcpPromptWithInstructionSections,
  makeAcpAdapter,
} from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  t3AcpPromptWithInstructions,
  type T3AcpInstructionState,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  estimateTextTokens,
  renderDeferredToolCatalog,
  searchTools,
  type SearchableTool,
} from "../mcp/McpToolExposure.ts";
import { makeTurnInput } from "../orchestration-v2/Adapters/AcpAdapter.testkit.ts";
import { buildA4AntigravityFlavorHooks } from "./AntigravityFlavorBridge.ts";
import { createA4PluginRuntime } from "./PluginLoader.ts";
import { createA4PluginManager } from "./PluginManager.ts";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../../..",
);
const TOKEN_DIET_PLUGIN_DIR = NodePath.join(REPO_ROOT, "a4-plugins", "a4-token-diet");

const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
).pipe(Layer.provideMerge(NodeCrypto.layer));

const SILENT_LOGGER = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

/** Legacy pre-Phase-3 naive word matcher (name + description only, no schema/CJK/select:). */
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

/** 40 realistic T3 + external MCP tools for Recall@5 and catalog benchmarks. */
const BENCHMARK_TOOLS_40: ReadonlyArray<SearchableTool> = [
  // Thread (6)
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
  // Worktree (3)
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
  // Project (3)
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
  // Pull Requests & CI (6)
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
  // Issues (2)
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
  // Preview (4)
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
  // Device (4)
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
  // Visuals (2)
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
  // Automation (2)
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
  // External MCP Tools (8, including Chinese descriptions)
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

interface RecallQueryCase {
  readonly query: string;
  readonly expectedTop1: string;
  readonly expectedAll?: ReadonlyArray<string>;
}

const RECALL_QUERIES_16: ReadonlyArray<RecallQueryCase> = [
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

interface SessionTurnSpec {
  readonly turn: number;
  readonly mode: "default" | "plan";
  readonly restartedBeforeTurn: boolean;
  readonly userPrompt: string;
  readonly outputTokens: number;
}

const TWELVE_TURN_SESSION: ReadonlyArray<SessionTurnSpec> = [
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

/** MiniMax Code (arXiv:2612.13801) Eq. 5 weighted token cost: 1.0*Uncached + 0.2*Cached + 4.0*Output. */
function computeWeightedCost(uncached: number, cached: number, output: number): number {
  return 1.0 * uncached + 0.2 * cached + 4.0 * output;
}

async function stageTokenDietPluginSlot(): Promise<{
  readonly pluginsDir: string;
  readonly dataRootDir: string;
  readonly cleanup: () => Promise<void>;
}> {
  const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "a4-token-diet-bench-"));
  const pluginsDir = NodePath.join(tempRoot, "plugins");
  const dataRootDir = NodePath.join(tempRoot, "plugin-data");
  await NodeFSP.mkdir(pluginsDir, { recursive: true });
  await NodeFSP.mkdir(dataRootDir, { recursive: true });
  await NodeFSP.cp(TOKEN_DIET_PLUGIN_DIR, NodePath.join(pluginsDir, "a4-token-diet"), {
    recursive: true,
  });
  return {
    pluginsDir,
    dataRootDir,
    cleanup: () => NodeFSP.rm(tempRoot, { recursive: true, force: true }),
  };
}

function makePromptCapturingRuntime(
  sessionId: string,
  capturedPrompts: Array<string>,
): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  const initializeResult: EffectAcpSchema.InitializeResponse = {
    protocolVersion: 1,
    agentCapabilities: { loadSession: true },
  };
  const makeStartResult = (id: string): AcpSessionRuntime.AcpSessionRuntimeStartResult => ({
    sessionId: id,
    initializeResult,
    sessionSetupResult: { sessionId: id },
    modelConfigId: undefined,
  });
  let nextNewSessionIndex = 0;
  return {
    handleRequestPermission: () => Effect.void,
    handleElicitation: () => Effect.void,
    handleMcpConnect: () => Effect.void,
    handleMcpMessage: () => Effect.void,
    handleMcpDisconnect: () => Effect.void,
    handleMcpNotification: () => Effect.void,
    handleReadTextFile: () => Effect.void,
    handleWriteTextFile: () => Effect.void,
    handleCreateTerminal: () => Effect.void,
    handleTerminalOutput: () => Effect.void,
    handleTerminalWaitForExit: () => Effect.void,
    handleTerminalKill: () => Effect.void,
    handleTerminalRelease: () => Effect.void,
    handleSessionUpdate: () => Effect.void,
    handleElicitationComplete: () => Effect.void,
    handleUnknownExtRequest: () => Effect.void,
    handleUnknownExtNotification: () => Effect.void,
    handleExtRequest: () => Effect.void,
    handleExtNotification: () => Effect.void,
    initialize: () => Effect.succeed(initializeResult),
    start: () => Effect.succeed(makeStartResult(sessionId)),
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    getModeState: Effect.undefined,
    getConfigOptions: Effect.succeed([]),
    configOptionChanges: Stream.empty,
    newSession: () =>
      Effect.sync(() => makeStartResult(`${sessionId}-new-${++nextNewSessionIndex}`)),
    loadSession: (id) => Effect.succeed(makeStartResult(id)),
    resumeSession: (id) => Effect.succeed(makeStartResult(id)),
    forkSession: (id) => Effect.succeed(makeStartResult(`${id}-fork`)),
    listSessions: () => Effect.succeed({ sessions: [] }),
    closeSession: () => Effect.succeed({}),
    deleteSession: () => Effect.succeed({}),
    listProviders: Effect.succeed({ providers: [] }),
    setProvider: () => Effect.succeed({}),
    disableProvider: () => Effect.succeed({}),
    logout: Effect.succeed({}),
    prompt: (request) =>
      Effect.sync(() => {
        const joined = request.prompt
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n");
        capturedPrompts.push(joined);
        return { stopReason: "end_turn" as const };
      }),
    cancel: Effect.void,
    setMode: () => Effect.succeed({}),
    setSessionModel: () => Effect.succeed({}),
    setConfigOption: () => Effect.succeed({ configOptions: [] }),
    setModel: () => Effect.void,
    request: () => Effect.succeed({}),
    notify: () => Effect.void,
  };
}

describe("A4 Phase 3 Token Diet & BM25 Disclosure Benchmarks", () => {
  it("Scenario A: dramatically reduces 12-turn uncached & weighted tokens across 3 restarts while preserving Plan mode switches", async () => {
    const defaultState: T3AcpInstructionState = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasBrowserTools: true,
      hasDeviceTools: true,
      toolExposure: "deferred-proxy",
    };
    // Verify section helper matches upstream t3AcpPromptWithInstructions byte-for-byte.
    assert.equal(
      formatAcpPromptWithInstructionSections("ping", buildAcpInstructionSections(defaultState)),
      t3AcpPromptWithInstructions({ prompt: "ping", state: defaultState }),
    );

    const staged = await stageTokenDietPluginSlot();
    let manager = createA4PluginManager({
      enableNodePermissionFlag: true,
      dataRootDir: staged.dataRootDir,
      logger: SILENT_LOGGER,
    });
    try {
      const loaded = await manager.loadFromDirectory(staged.pluginsDir);
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0]?.manifest.id, "a4-token-diet");
      assert.equal(loaded[0]?.riskLevel, "L1");

      const sessionId = "bench-12turn-session";
      let baselinePrev: T3AcpInstructionState | undefined;
      let a4Prev: T3AcpInstructionState | undefined;

      let baselinePrefix = 0;
      let baselineUncached = 0;
      let baselineCached = 0;
      let baselineInstrTokens = 0;
      let baselineOutput = 0;

      let a4Prefix = 0;
      let a4Uncached = 0;
      let a4Cached = 0;
      let a4InstrTokens = 0;
      let a4Output = 0;

      let planTurnDeliveredPrompt = "";

      for (const spec of TWELVE_TURN_SESSION) {
        if (spec.restartedBeforeTurn) {
          baselinePrev = undefined;
          a4Prev = undefined;
          // Recreate PluginManager to simulate full process restart with persisted storage.json.
          await manager.dispose();
          manager = createA4PluginManager({
            enableNodePermissionFlag: true,
            dataRootDir: staged.dataRootDir,
            logger: SILENT_LOGGER,
          });
          await manager.loadFromDirectory(staged.pluginsDir);
        }

        const state: T3AcpInstructionState = {
          interactionMode: spec.mode,
          hasT3Mcp: true,
          hasBrowserTools: true,
          hasDeviceTools: true,
          toolExposure: "deferred-proxy",
        };

        const baselinePrompt = t3AcpPromptWithInstructions({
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
          const baseSections = buildAcpInstructionSections(state);
          const transformed = await manager.runTransformAcpInstructions({
            driver: "antigravity",
            interactionMode: state.interactionMode,
            platform: "darwin",
            hasT3Mcp: state.hasT3Mcp,
            hasDeviceTools: state.hasDeviceTools,
            sections: baseSections,
            invocation: { threadId: sessionId },
          });
          a4Prompt = formatAcpPromptWithInstructionSections(spec.userPrompt, transformed.sections);
          a4Prev = state;
        }

        if (spec.turn === 8) {
          planTurnDeliveredPrompt = a4Prompt;
        }

        const userTokens = estimateTextTokens(spec.userPrompt);
        const baseTurnTokens = estimateTextTokens(baselinePrompt);
        const a4TurnTokens = estimateTextTokens(a4Prompt);

        baselineCached += baselinePrefix;
        baselineUncached += baseTurnTokens;
        baselineInstrTokens += Math.max(0, baseTurnTokens - userTokens);
        baselineOutput += spec.outputTokens;
        baselinePrefix += baseTurnTokens + spec.outputTokens;

        a4Cached += a4Prefix;
        a4Uncached += a4TurnTokens;
        a4InstrTokens += Math.max(0, a4TurnTokens - userTokens);
        a4Output += spec.outputTokens;
        a4Prefix += a4TurnTokens + spec.outputTokens;
      }

      // Plan mode switch on Turn 8 must still deliver Plan mode instructions 100% intact.
      assert.include(planTurnDeliveredPrompt, "## T3 Code interaction mode: Plan");
      assert.include(planTurnDeliveredPrompt, "Investigate with read-only actions");

      const baselineRawInput = baselineUncached + baselineCached;
      const a4RawInput = a4Uncached + a4Cached;
      const baselineWeighted = computeWeightedCost(
        baselineUncached,
        baselineCached,
        baselineOutput,
      );
      const a4Weighted = computeWeightedCost(a4Uncached, a4Cached, a4Output);

      const instrReduction = 1 - a4InstrTokens / baselineInstrTokens;
      const rawReduction = 1 - a4RawInput / baselineRawInput;

      assert.isAbove(instrReduction, 0.75);
      assert.isAbove(rawReduction, 0.35);
      assert.isBelow(a4Weighted, baselineWeighted);
    } finally {
      await manager.dispose();
      await staged.cleanup();
    }
  });

  it("Scenario B: BM25 + Schema-Flattened + CJK + select: lifts Recall@5 and Top-1 across 16 queries over 40 tools", () => {
    assert.equal(BENCHMARK_TOOLS_40.length, 40);
    assert.equal(RECALL_QUERIES_16.length, 16);

    let legacyTop1Hits = 0;
    let legacyRecall5Hits = 0;
    let bm25Top1Hits = 0;
    let bm25Recall5Hits = 0;

    for (const tc of RECALL_QUERIES_16) {
      const legacyTop5 = legacySearchTools(BENCHMARK_TOOLS_40, tc.query, 5).map((t) => t.name);
      const bm25Top5 = searchTools(BENCHMARK_TOOLS_40, tc.query, { limit: 5 }).map((t) => t.name);

      if (legacyTop5[0] === tc.expectedTop1) legacyTop1Hits += 1;
      if (bm25Top1Hits >= 0 && bm25Top5[0] === tc.expectedTop1) bm25Top1Hits += 1;

      const targets = tc.expectedAll ?? [tc.expectedTop1];
      if (targets.every((name) => legacyTop5.includes(name))) legacyRecall5Hits += 1;
      if (targets.every((name) => bm25Top5.includes(name))) bm25Recall5Hits += 1;
    }

    const legacyTop1 = legacyTop1Hits / RECALL_QUERIES_16.length;
    const legacyRecall5 = legacyRecall5Hits / RECALL_QUERIES_16.length;
    const bm25Top1 = bm25Top1Hits / RECALL_QUERIES_16.length;
    const bm25Recall5 = bm25Recall5Hits / RECALL_QUERIES_16.length;

    assert.isAbove(bm25Recall5, legacyRecall5 + 0.5);
    assert.isAbove(bm25Top1, legacyTop1 + 0.5);
    assert.equal(bm25Recall5, 1.0);
    assert.isAtLeast(bm25Top1, 0.9375);

    const catalog = renderDeferredToolCatalog(BENCHMARK_TOOLS_40, 300);
    assert.isAtMost(estimateTextTokens(catalog), 300);
    assert.include(catalog, "<t3_deferred_tool_catalog>");
  });

  it.layer(layerTest)(
    "Scenario C: sandboxed L0 a4-token-diet works end-to-end through AntigravityFlavorBridge -> AcpAdapterV2",
    (it) => {
      it.effect(
        "compacts turn 1, deduplicates across restart, and delivers Plan mode switch cleanly",
        () =>
          Effect.gen(function* () {
            const selfInvocation = yield* resolveSelfInvocation();
            const staged = yield* Effect.promise(() => stageTokenDietPluginSlot());
            let runtime = createA4PluginRuntime({ logger: SILENT_LOGGER });
            try {
              const loaded = yield* Effect.promise(() =>
                runtime.loadFromDirectory(staged.pluginsDir),
              );
              assert.equal(loaded.length, 1);
              assert.equal(loaded[0]?.manifest.id, "a4-token-diet");
              assert.isTrue(
                runtime.manager?.hasDriverCapability("harness.acp.instructions") === true,
              );

              const capturedPrompts: Array<string> = [];
              const instanceId = ProviderInstanceId.make("ag-token-diet-e2e");
              const driver = ProviderDriverKind.make("antigravity");
              const threadId = ThreadId.make("thread-token-diet-e2e");
              const modelSelection = { instanceId, model: "default" } as const;
              const defaultPolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: process.cwd(),
              });

              const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
              yield* mcpSessions.set({
                environmentId: EnvironmentId.make("env-token-diet-e2e"),
                threadId,
                providerSessionId: "ps-token-diet",
                providerInstanceId: instanceId,
                endpoint: "http://127.0.0.1:0/mcp",
                authorizationHeader: "Bearer test-token",
                browserToolsAvailable: true,
                capabilities: new Set(["orchestration", "device", "preview"]),
              });

              const openAndRunTurn = (
                activeRuntime: ReturnType<typeof createA4PluginRuntime>,
                ordinal: number,
                policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
                messageText: string,
                existingThread?: OrchestrationV2ProviderThread,
                turnModelSelection: {
                  readonly instanceId: ProviderInstanceId;
                  readonly model: string;
                } = modelSelection,
              ) =>
                Effect.gen(function* () {
                  const flavorHooks = buildA4AntigravityFlavorHooks({
                    profileDirectory: "/tmp/ag-profile",
                    pluginRuntime: activeRuntime,
                  });
                  assert.isDefined(flavorHooks.transformAcpInstructions);
                  assert.equal(flavorHooks.idleTimeoutMs, 60 * 60_000);
                  assert.equal(flavorHooks.multiplexSessions, true);

                  const { multiplexSessions: _multiplex, ...acpFlavorHooks } = flavorHooks;
                  const adapter = yield* makeAcpAdapter({
                    instanceId,
                    selfInvocation,
                    flavor: {
                      driver,
                      capabilities: AcpProviderCapabilities,
                      deferMcpTools: "proxy",
                      makeRuntime: () =>
                        Effect.succeed(
                          makePromptCapturingRuntime("ag-session-e2e-1", capturedPrompts),
                        ),
                      ...acpFlavorHooks,
                    },
                  });

                  const session = yield* adapter.openSession({
                    threadId,
                    providerSessionId: ProviderSessionId.make("ps-token-diet"),
                    modelSelection: turnModelSelection,
                    runtimePolicy: policy,
                  });
                  const providerThread =
                    existingThread === undefined
                      ? yield* session.ensureThread({
                          threadId,
                          modelSelection: turnModelSelection,
                          runtimePolicy: policy,
                        })
                      : yield* session.resumeThread({
                          providerThread: existingThread,
                          modelSelection: turnModelSelection,
                          runtimePolicy: policy,
                        });

                  yield* session.startTurn(
                    makeTurnInput({
                      threadId,
                      providerThread,
                      instanceId,
                      runtimePolicy: policy,
                      now: yield* DateTime.now,
                      ordinal,
                      modelSelection: turnModelSelection,
                      messageText,
                    }),
                  );
                  let persistedThread = providerThread;
                  const terminal = yield* session.events.pipe(
                    Stream.tap((event) =>
                      Effect.sync(() => {
                        if (event.type === "provider_thread.updated")
                          persistedThread = event.providerThread;
                      }),
                    ),
                    Stream.filter((event) => event.type === "turn.terminal"),
                    Stream.runHead,
                  );
                  assert.isTrue(Option.isSome(terminal));
                  return persistedThread;
                });

              // Turn 1: fresh session -> compacted instructions + frozen catalog injected.
              const thread1 = yield* openAndRunTurn(
                runtime,
                1,
                defaultPolicy,
                "Hello turn 1",
                undefined,
              );
              const prompt1 = capturedPrompts[0] ?? "";
              assert.include(prompt1, "<t3_code_instructions>");
              assert.include(prompt1, "<t3_deferred_tool_catalog>");
              assert.include(prompt1, "<runtime_info>");
              assert.include(prompt1, "<user_request>\nHello turn 1\n</user_request>");
              if (HostProcess.Platform.defaultValue() !== "win32") {
                assert.notInclude(prompt1, "T3_ACP_MCP_CALL");
              }

              // Simulate full server restart: dispose runtime & create fresh runtime + adapter.
              yield* Effect.promise(() => runtime.dispose?.() ?? Promise.resolve());
              runtime = createA4PluginRuntime({ logger: SILENT_LOGGER });
              yield* Effect.promise(() => runtime.loadFromDirectory(staged.pluginsDir));

              // Turn 2 after restart in same default mode & model -> 0 duplicate instructions AND 0 duplicate <runtime_info>!
              const thread2 = yield* openAndRunTurn(
                runtime,
                2,
                defaultPolicy,
                "Hello turn 2 after restart",
                thread1,
              );
              const prompt2 = capturedPrompts[1] ?? "";
              assert.notInclude(prompt2, "<t3_code_instructions>");
              assert.notInclude(prompt2, "<runtime_info>");
              assert.include(prompt2, "Hello turn 2 after restart");

              // Turn 3 switches to plan mode -> Plan instructions delivered cleanly, <runtime_info> still deduplicated!
              const planPolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                runtimeMode: "full-access",
                interactionMode: "plan",
                cwd: process.cwd(),
              });
              const thread3 = yield* openAndRunTurn(
                runtime,
                3,
                planPolicy,
                "Plan the next refactor",
                thread2,
              );
              const prompt3 = capturedPrompts[2] ?? "";
              assert.include(prompt3, "<t3_code_instructions>");
              assert.include(prompt3, "## T3 Code interaction mode: Plan");
              assert.notInclude(prompt3, "<runtime_info>");
              assert.include(prompt3, "<user_request>\nPlan the next refactor\n</user_request>");

              // Turn 4 switches model -> updated <runtime_info> delivered once while instructions stay deduplicated!
              const thread4 = yield* openAndRunTurn(
                runtime,
                4,
                planPolicy,
                "Now execute with neon",
                thread3,
                {
                  instanceId,
                  model: "gemini-4-neon",
                },
              );
              const prompt4 = capturedPrompts[3] ?? "";
              assert.notInclude(prompt4, "<t3_code_instructions>");
              assert.include(prompt4, "<runtime_info>");
              assert.include(prompt4, "gemini-4-neon");

              // Inherited forked/rewound session ID -> inherits delivered signatures from source session!
              const sourceNativeId = thread4.nativeThreadRef?.nativeId ?? "";
              const inheritedSections = yield* Effect.promise(() =>
                runtime.manager!.runTransformAcpInstructions({
                  driver: "antigravity",
                  interactionMode: "plan",
                  platform: HostProcess.Platform.defaultValue(),
                  hasT3Mcp: true,
                  hasDeviceTools: true,
                  inheritedFromSessionId: sourceNativeId,
                  invocation: { threadId: `${sourceNativeId}-rewound` },
                  sections: buildAcpInstructionSections({
                    interactionMode: "plan",
                    hasT3Mcp: true,
                    hasBrowserTools: true,
                    hasDeviceTools: true,
                    toolExposure: "deferred-proxy",
                  }),
                }),
              );
              assert.deepEqual(inheritedSections.sections, []);

              const subagentState: T3AcpInstructionState = {
                interactionMode: "default",
                hasT3Mcp: true,
                hasBrowserTools: true,
                hasDeviceTools: true,
                toolExposure: "deferred-proxy",
                subagent: true,
              };
              assert.equal(
                formatAcpPromptWithInstructionSections(
                  "ping",
                  buildAcpInstructionSections(subagentState),
                ),
                t3AcpPromptWithInstructions({ prompt: "ping", state: subagentState }),
              );
              const subagentTransformed = yield* Effect.promise(() =>
                runtime.manager!.runTransformAcpInstructions({
                  driver: "antigravity",
                  interactionMode: "default",
                  platform: HostProcess.Platform.defaultValue(),
                  hasT3Mcp: true,
                  hasDeviceTools: true,
                  subagent: true,
                  invocation: { threadId: "subagent-diet-session" },
                  sections: buildAcpInstructionSections(subagentState),
                }),
              );
              const subagentPrompt = formatAcpPromptWithInstructionSections(
                "Read lines 1-60",
                subagentTransformed.sections,
              );
              assert.include(subagentPrompt, "## T3 Code subagent");
              assert.notInclude(subagentPrompt, "<t3_deferred_tool_catalog>");
              assert.notInclude(subagentPrompt, "## T3 Code orchestration");
            } finally {
              yield* Effect.promise(() => runtime.dispose?.() ?? Promise.resolve());
              yield* Effect.promise(() => staged.cleanup());
            }
          }),
      );
    },
  );
});
