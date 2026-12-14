// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  analyzeAntigravityTranscriptJsonl,
  analyzeClaudeSessionJsonl,
  analyzeCodexSessionJsonl,
  selectOwnProviderThreads,
} from "../../../../a4-plugins/a4-context-inspector/src/analyzer.ts";
import {
  computeCallBarSegments,
  computeInlineDiffLines,
  computeOverviewRulerMarks,
  deriveNumberedSpineEntries,
  extractHoverPreviewSnippet,
  filterNumberedSpineEntries,
  filterSpineItemsForTier,
  findNearestRulerMarkIndex,
  formatCompactTokens,
  formatDirectionalBlockTokens,
  isModelOutputCategory,
} from "../../../../a4-plugins/a4-context-inspector/src/logic.ts";
import type { A4ContextInspectionReport } from "../../../../a4-plugins/a4-context-inspector/src/types.ts";
import { createA4PluginManager } from "./PluginManager.ts";
import type { A4ThreadReadSnapshot } from "./PluginTypes.ts";

describe("a4-context-inspector external plugin", () => {
  it("loads inside the Node --permission Worker sandbox, exposes its Right Panel descriptor, serves ui.mjs, and inspects transcripts via RPC", async () => {
    const tmpRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "a4-ctx-plugin-"));
    try {
      const pluginsDir = NodePath.join(tmpRoot, ".a4", "plugins");
      const slotDir = NodePath.join(pluginsDir, "a4-context-inspector");
      await NodeFSP.mkdir(slotDir, { recursive: true });

      const repoPluginDir = NodePath.resolve(
        import.meta.dirname,
        "../../../../a4-plugins/a4-context-inspector",
      );
      await NodeFSP.writeFile(
        NodePath.join(slotDir, "active.json"),
        JSON.stringify({ version: "0.2.0", mode: "link", linkPath: repoPluginDir }, null, 2),
        "utf8",
      );

      // Prepare an isolated fake stateDir with an Antigravity session transcript
      const stateDir = NodePath.join(tmpRoot, "userdata");
      const nativeSessionId = "1c0d10e5-a7bb-4b72-a137-d833e46e3aee";
      const brainDir = NodePath.join(
        stateDir,
        "providers",
        "antigravity",
        "profile-1",
        "antigravity-acp",
        "brain",
      );
      const logsDir = NodePath.join(brainDir, nativeSessionId, ".system_generated", "logs");
      await NodeFSP.mkdir(logsDir, { recursive: true });
      const canonicalBrainDir = await NodeFSP.realpath(brainDir);
      await NodeFSP.writeFile(
        NodePath.join(logsDir, "transcript_full.jsonl"),
        [
          JSON.stringify({
            step_index: 0,
            type: "USER_INPUT",
            created_at: "2026-12-13T07:00:00Z",
            content:
              "<runtime_info>In case you're asked: you are running in T3 Code through the Antigravity harness, as gemini-4-carbon.</runtime_info>\nHello sandboxed inspector!",
          }),
          JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            created_at: "2026-12-13T07:00:02Z",
            model: "gemini-4-carbon",
            input_tokens: 14_200,
            cache_read_tokens: 0,
            output_tokens: 95,
            thinking: "Verifying Worker RPC isolation.",
            content: "Running inside isolated Worker!",
          }),
        ].join("\n"),
        "utf8",
      );

      const manager = createA4PluginManager({ homeDir: tmpRoot });
      try {
        await manager.loadFromDirectory(pluginsDir);

        const panels = manager.listActivePanels();
        expect(panels).toHaveLength(1);
        expect(panels[0]?.pluginId).toBe("a4-context-inspector");
        expect(panels[0]?.panelId).toBe("context");
        expect(panels[0]?.title).toBe("Context");

        const bundle = await manager.readPanelBundle("a4-context-inspector", "context");
        expect(bundle.code).toContain("@a4/ui");

        const threadSnapshot: A4ThreadReadSnapshot = {
          threadId: "thread-sandbox-1",
          activeProviderThreadId: "pt-root-1",
          providerThreads: [
            {
              id: "pt-root-1",
              appThreadId: "thread-sandbox-1",
              ownerNodeId: null,
              driver: "antigravity",
              nativeSessionId,
              model: "gemini-4-carbon",
              lastRunOrdinal: 1,
              updatedAtEpochMs: 1_797_140_000_000,
            },
          ],
          messages: [],
          providerTurns: [],
        };

        const rpcOutput = (await manager.invokePluginRpc({
          pluginId: "a4-context-inspector",
          method: "inspectThread",
          params: { threadId: "thread-sandbox-1" },
          stateDir,
          rpcContext: {
            threadId: "thread-sandbox-1",
            threadSnapshot,
            sessionDirs: {
              antigravityBrainDirs: [canonicalBrainDir],
              claudeProjectsDir: null,
              codexSessionsDir: null,
            },
          },
        })) as { readonly report: A4ContextInspectionReport };

        expect(rpcOutput.report.summary.sourceTier).toBe("antigravity-transcript-jsonl");
        expect(rpcOutput.report.summary.totalCalls).toBe(1);
        expect(rpcOutput.report.summary.totalPromptTokens).toBe(14_200);
        expect(rpcOutput.report.summary.totalOutputTokens).toBe(95);
      } finally {
        await manager.dispose();
      }
    } finally {
      await NodeFSP.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("analyzes Antigravity, Claude, and Codex JSONLs, tool exposures, and root thread isolation", () => {
    const agyReport = analyzeAntigravityTranscriptJsonl({
      threadId: "thread-tools-1",
      nativeSessionId: "sess-tools-1",
      sourceFileName: "transcript_full.jsonl",
      jsonlContent: [
        JSON.stringify({
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-13T04:00:00Z",
          content:
            "[Message] timestamp=2026-12-13T04:00:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-13T04:00:02Z",
          model: "gemini-4-carbon",
          input_tokens: 10_000,
          cache_read_tokens: 0,
          output_tokens: 120,
          tool_calls: [
            {
              name: "read_file",
              args: {
                Path: "/Users/test/.t3/mcp/t3-code/delegate_task.json",
                StartLine: 1,
                EndLine: 50,
              },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-13T04:05:00Z",
          content:
            "[Message] timestamp=2026-12-13T04:05:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.",
        }),
        JSON.stringify({
          step_index: 3,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-13T04:05:02Z",
          model: "gemini-4-carbon",
          input_tokens: 500,
          cache_read_tokens: 10_000,
          output_tokens: 180,
          tool_calls: [
            {
              name: "call_mcp_tool",
              args: {
                ServerName: "t3-code",
                ToolName: "delegate_task",
                Arguments: { description: "Run worktree build" },
              },
            },
          ],
        }),
      ].join("\n"),
    });

    expect(agyReport.summary.duplicateInjectionCount).toBe(1);
    const toolBlocks = agyReport.items.filter(
      (item): item is Extract<typeof item, { kind: "block" }> =>
        item.kind === "block" && item.category === "tool_call",
    );
    expect(toolBlocks[0]?.title).toBe("read_file");
    expect(toolBlocks[0]?.subtitle).toBe("delegate_task.json:1-50");
    expect(toolBlocks[1]?.toolCalls?.[0]?.exposureLabel).toContain("schema file read");

    const claudeReport = analyzeClaudeSessionJsonl({
      threadId: "thread-claude-1",
      nativeSessionId: "sess-claude-1",
      sourceFileName: "sess-claude-1.jsonl",
      jsonlContent: [
        JSON.stringify({
          type: "api-request-shape",
          shapeHash: "v1",
          shape: {
            system: [{ type: "text", text: "You are Claude." }],
            tools: [{ name: "Read", input_schema: { type: "object" } }],
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Ok" }],
            usage: {
              input_tokens: 500,
              cache_creation_input_tokens: 18_000,
              cache_read_input_tokens: 0,
              output_tokens: 50,
            },
          },
        }),
        JSON.stringify({
          type: "api-request-shape",
          shapeHash: "v2",
          shape: {
            system: [{ type: "text", text: "You are Claude." }],
            tools: [
              { name: "InjectedEarly", input_schema: { type: "object" } },
              { name: "Read", input_schema: { type: "object" } },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Done" }],
            usage: {
              input_tokens: 800,
              cache_creation_input_tokens: 16_000,
              cache_read_input_tokens: 2_500,
              output_tokens: 60,
            },
          },
        }),
      ].join("\n"),
    });
    expect(claudeReport.summary.prefixMutationCount).toBe(1);
    expect(claudeReport.summary.totalLostReuseTokens).toBe(16_000);

    const codexReport = analyzeCodexSessionJsonl({
      threadId: "thread-codex-1",
      nativeSessionId: "sess-codex-1",
      sourceFileName: "rollout.jsonl",
      jsonlContent: [
        JSON.stringify({
          type: "token_usage_record",
          timestamp: "2026-12-12T12:00:03Z",
          payload: {
            usage: {
              input_tokens: 28_750,
              cached_input_tokens: 14_976,
              cache_write_input_tokens: 0,
              output_tokens: 270,
              reasoning_output_tokens: 120,
              total_tokens: 29_020,
            },
          },
        }),
      ].join("\n"),
    });
    expect(codexReport.summary.totalPromptTokens).toBe(28_750);
    expect(codexReport.summary.totalUncachedNewTokens).toBe(28_750 - 14_976);

    const selected = selectOwnProviderThreads({
      threadId: "root-thread-1",
      activeProviderThreadId: "pt-root-1",
      providerThreads: [
        {
          id: "pt-root-1",
          appThreadId: "root-thread-1",
          ownerNodeId: null,
          driver: "antigravity",
          nativeSessionId: "s1",
          model: "gemini-4-carbon",
          lastRunOrdinal: 38,
          updatedAtEpochMs: 100,
        },
        {
          id: "pt-child-1",
          appThreadId: "child-thread-1",
          ownerNodeId: null,
          driver: "antigravity",
          nativeSessionId: "s2",
          model: "gemini-4-neon",
          lastRunOrdinal: 1,
          updatedAtEpochMs: 200,
        },
      ],
    });
    expect(selected.map((pt) => pt.id)).toEqual(["pt-root-1"]);

    // Verify plugin UI logic helpers & canonical Spine line number preservation
    expect(filterSpineItemsForTier(claudeReport.items, "calls")).toHaveLength(2);
    const allNumbered = deriveNumberedSpineEntries(claudeReport.items);
    const spineBlocks = allNumbered.filter((e) => e.kind === "block");
    expect(spineBlocks.length).toBeGreaterThan(1);
    const lastBlock = spineBlocks.at(-1)!;
    const searched = filterNumberedSpineEntries(allNumbered, "spine", `#${lastBlock.lineNumber}`);
    expect(searched).toHaveLength(1);
    expect(searched[0]?.kind === "block" && searched[0].lineNumber).toBe(lastBlock.lineNumber);
    expect(isModelOutputCategory("tool_call")).toBe(true);
    expect(isModelOutputCategory("tool_result")).toBe(false);
    expect(formatDirectionalBlockTokens(108, "estimated", "injected")).toBe("+108");
    expect(formatDirectionalBlockTokens(89, "estimated", "assistant")).toBe("\u219289");
    expect(extractHoverPreviewSnippet("a\nb\nc", 2)).toBe("a\nb\n...");
    const marks = computeOverviewRulerMarks(claudeReport.items, 1.0);
    expect(marks.length).toBeGreaterThan(0);
    expect(findNearestRulerMarkIndex(marks, marks[0]!.topPercent)).toBe(0);
    const callItem = claudeReport.items.find((i) => i.kind === "call");
    if (callItem && callItem.kind === "call") {
      const segs = computeCallBarSegments(callItem);
      expect(Math.round(segs.cachedPercent + segs.newInputPercent + segs.outputPercent)).toBe(100);
    }
    expect(formatCompactTokens(24_600)).toBe("24.6k");
    expect(computeInlineDiffLines("a\nold", "a\nnew").some((l) => l.kind === "added")).toBe(true);
  });
});
