import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  classifyDeferredToolFamily,
  estimateTextTokens,
  flattenInputSchema,
  make,
  renderDeferredToolCatalog,
  searchTools,
  TOOL_CALL,
  TOOL_SEARCH,
  type SearchableTool,
} from "./McpToolExposure.ts";

const SAMPLE_TOOLS: ReadonlyArray<SearchableTool> = [
  {
    name: "t3_thread_launch",
    description: "Launch a new top-level thread in a project.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Target project identifier." },
        workspaceStrategy: {
          type: "string",
          enum: ["root", "worktree"],
          description: "Whether to bind a git worktree checkout.",
        },
        prompt: { type: "string" },
      },
    },
  },
  {
    name: "t3_thread_read",
    description: "Read transcript messages and metadata for an existing thread.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string", description: "Identifier of the thread to read." },
      },
    },
  },
  {
    name: "t3_worktree_status",
    description: "Inspect dirty files and branch state in a worktree.",
    inputSchema: {
      type: "object",
      properties: {
        worktreePath: { type: "string" },
      },
    },
  },
  {
    name: "t3_project_list",
    description: "List configured projects in the environment.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "pull_request_review",
    description: "Submit a code review on an open pull request.",
    inputSchema: {
      type: "object",
      properties: {
        pullRequestNumber: { type: "number" },
        event: {
          type: "string",
          enum: ["APPROVE", "REQUEST_CHANGES", "COMMENT"],
          description: "Review verdict action.",
        },
        threadId: { type: "string", description: "Optional thread context." },
      },
    },
  },
  {
    name: "pull_request_merge",
    description: "Merge a pull request using the selected strategy.",
    inputSchema: {
      type: "object",
      properties: {
        mergeMethod: { type: "string", enum: ["merge", "squash", "rebase"] },
      },
    },
  },
  {
    name: "ci_logs",
    description: "Fetch failing CI job logs for a pull request.",
    inputSchema: {
      type: "object",
      properties: {
        checkRunId: { type: "string" },
      },
    },
  },
  {
    name: "link_issue",
    description: "Link an issue tracker ticket to the current thread.",
    inputSchema: { type: "object", properties: { issueUrl: { type: "string" } } },
  },
  {
    name: "preview_status",
    description: "Check whether the shared preview browser has an active tab.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "preview_open",
    description: "Open a URL in the shared preview browser.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string", description: "HTTP or localhost target URL." } },
    },
  },
  {
    name: "device_open",
    description: "Bind an iOS Simulator or Android Emulator in the Device panel.",
    inputSchema: {
      type: "object",
      properties: {
        hostId: { type: "string" },
        deviceId: { type: "string" },
      },
    },
  },
  {
    name: "html_render",
    description: "Render an interactive HTML chart inline in chat.",
    inputSchema: { type: "object", properties: { htmlPath: { type: "string" } } },
  },
  {
    name: "schedule_task",
    description: "Schedule a one-shot or recurring cron automation prompt.",
    inputSchema: {
      type: "object",
      properties: {
        cronExpression: { type: "string", description: "Standard 5-field cron schedule." },
        prompt: { type: "string" },
      },
    },
  },
  {
    name: "request_secret",
    description: "Ask the user for a secret credential or sudo password.",
    inputSchema: {
      type: "object",
      properties: {
        delivery: {
          type: "string",
          enum: ["env", "file"],
          description: "Delivery mechanism for the secret value.",
        },
      },
    },
  },
  {
    name: "lark_im_send_message",
    description: "发送飞书即时通讯消息到指定群聊或用户。",
    inputSchema: {
      type: "object",
      properties: {
        receiveId: { type: "string", description: "飞书群聊或用户标识" },
        msgType: { type: "string", enum: ["text", "interactive", "post"] },
      },
    },
  },
  {
    name: "disabled_internal_tool",
    description: "Should never appear in search or catalog.",
    inputSchema: { type: "object", properties: {} },
    isEnabled: () => false,
  },
];

describe("McpToolExposure", () => {
  it("estimates ASCII, CJK, and emoji tokens accurately without 4x Chinese underestimation", () => {
    assert.equal(estimateTextTokens(""), 0);
    assert.equal(estimateTextTokens("abcd"), 1);
    assert.equal(estimateTextTokens("abcde"), 2);
    assert.equal(estimateTextTokens("你好世界"), 4);
    assert.equal(estimateTextTokens("定时提醒 schedule"), 4 + Math.ceil(9 / 4));
    assert.equal(estimateTextTokens("🚀🎉"), 2);
  });

  it("supports select:tool_a,tool_b exact batch selection in requested order while skipping disabled/meta tools", () => {
    const tools: ReadonlyArray<SearchableTool> = [
      ...SAMPLE_TOOLS,
      { name: TOOL_SEARCH, description: "meta search", inputSchema: {} },
      { name: TOOL_CALL, description: "meta call", inputSchema: {} },
    ];
    const results = searchTools(
      tools,
      "select: preview_open, schedule_task, disabled_internal_tool, tool_call, preview_open, missing_tool, device_open",
    );
    assert.deepEqual(
      results.map((t) => t.name),
      ["preview_open", "schedule_task", "device_open"],
    );
  });

  it("scores with BM25 across flattened inputSchema parameters, descriptions, enum literals, and CJK queries", () => {
    const byParam = searchTools(SAMPLE_TOOLS, "workspaceStrategy");
    assert.equal(byParam[0]?.name, "t3_thread_launch");

    const byEnum = searchTools(SAMPLE_TOOLS, "REQUEST_CHANGES");
    assert.equal(byEnum[0]?.name, "pull_request_review");

    const byNestedDesc = searchTools(SAMPLE_TOOLS, "cronExpression 5-field");
    assert.equal(byNestedDesc[0]?.name, "schedule_task");

    const byMixedChinese = searchTools(SAMPLE_TOOLS, "定时提醒 schedule");
    assert.equal(byMixedChinese[0]?.name, "schedule_task");

    const byPureChinese = searchTools(SAMPLE_TOOLS, "发送飞书群聊消息");
    assert.equal(byPureChinese[0]?.name, "lark_im_send_message");

    const byPrReviewMixed = searchTools(SAMPLE_TOOLS, "PR 审查 threadId");
    assert.include(
      byPrReviewMixed.slice(0, 3).map((t) => t.name),
      "pull_request_review",
    );
    assert.include(
      byPrReviewMixed.slice(0, 3).map((t) => t.name),
      "t3_thread_read",
    );

    const byRemindSynonym = searchTools(SAMPLE_TOOLS, "remind me next Tuesday");
    assert.equal(byRemindSynonym[0]?.name, "schedule_task");
  });

  it("handles circular or deeply nested schemas safely in flattenInputSchema", () => {
    const cyclic: Record<string, unknown> = {
      type: "object",
      description: "Cyclic root",
      properties: {
        mode: { type: "string", enum: ["fast", "safe"] },
      },
    };
    (cyclic.properties as Record<string, unknown>).self = cyclic;
    const flattened = flattenInputSchema(cyclic);
    assert.include(flattened, "Cyclic root");
    assert.include(flattened, "mode");
    assert.include(flattened, "fast");
    assert.include(flattened, "safe");
  });

  it("renders a deterministic prefix-frozen catalog obeying the All-or-Count Group Invariant", () => {
    assert.equal(classifyDeferredToolFamily("t3_thread_read"), "thread");
    assert.equal(classifyDeferredToolFamily("create_threads"), "thread");
    assert.equal(classifyDeferredToolFamily("t3_worktree_status"), "worktree");
    assert.equal(classifyDeferredToolFamily("t3_project_list"), "project");
    assert.equal(classifyDeferredToolFamily("ci_logs"), "pull_requests");
    assert.equal(classifyDeferredToolFamily("link_issue"), "issues");
    assert.equal(classifyDeferredToolFamily("preview_open"), "preview");
    assert.equal(classifyDeferredToolFamily("device_open"), "device");
    assert.equal(classifyDeferredToolFamily("html_render"), "visuals");
    assert.equal(classifyDeferredToolFamily("schedule_task"), "automation");
    assert.equal(classifyDeferredToolFamily("request_secret"), "auth_env");
    assert.equal(classifyDeferredToolFamily("lark_im_send_message"), "other");

    const reversed = SAMPLE_TOOLS.toReversed();
    const catalogA = renderDeferredToolCatalog(SAMPLE_TOOLS, 900);
    const catalogB = renderDeferredToolCatalog(reversed, 900);
    assert.equal(catalogA, catalogB);
    assert.isTrue(catalogA.startsWith("<t3_deferred_tool_catalog>\n"));
    assert.isTrue(catalogA.endsWith("\n</t3_deferred_tool_catalog>"));
    assert.notInclude(catalogA, "disabled_internal_tool");

    // Build a large synthetic catalog with 14 preview tools + other groups and verify tight-budget All-or-Count.
    const bigTools: Array<SearchableTool> = [
      ...SAMPLE_TOOLS,
      ...Array.from({ length: 12 }, (_, idx) => ({
        name: `preview_extra_action_${String(idx).padStart(2, "0")}`,
        description: `Preview browser action ${idx}.`,
        inputSchema: { type: "object" },
      })),
    ];
    const tightCatalog = renderDeferredToolCatalog(bigTools, 180);
    assert.isAtMost(estimateTextTokens(tightCatalog), 180);

    const lines = tightCatalog
      .split("\n")
      .slice(1, -1)
      .filter((line) => line.length > 0);

    const previewLine = lines.find((line) => line.startsWith("preview"));
    assert.isDefined(previewLine);
    // Preview has 14 tools total; under tight budget it must show the count header, NEVER a truncated subset!
    assert.equal(previewLine, 'preview: 14 tools - tool_search("preview")');
    for (const line of lines) {
      const fullMatch = /^([a-z_]+) \((\d+)\): (.+)$/.exec(line);
      if (fullMatch !== null) {
        const expectedCount = Number(fullMatch[2]);
        const listedNames = fullMatch[3]!.split(", ");
        assert.equal(listedNames.length, expectedCount);
      } else {
        assert.match(line, /^[a-z_]+: \d+ tools? - tool_search\("[a-z_]+"\)$/);
      }
    }
  });

  it.effect(
    "preserves deferred and deferred-proxy Effect service behavior for select: and BM25",
    () =>
      Effect.gen(function* () {
        let listChangedCount = 0;
        const exposure = make(
          () => SAMPLE_TOOLS,
          () =>
            Effect.sync(() => {
              listChangedCount += 1;
            }),
        );

        const { tools: proxySelected } = yield* exposure.search(
          "sess-1",
          "select:device_open,html_render",
          {
            mode: "deferred-proxy",
          },
        );
        assert.deepEqual(
          proxySelected.map((t) => t.name),
          ["device_open", "html_render"],
        );
        assert.isDefined(proxySelected[0]?.inputSchema);
        assert.equal(listChangedCount, 0);

        const { tools: deferredSelected } = yield* exposure.search(
          "sess-2",
          "select:preview_open",
          {
            mode: "deferred",
          },
        );
        assert.deepEqual(deferredSelected, [
          { name: "preview_open", description: "Open a URL in the shared preview browser." },
        ]);
        assert.equal(listChangedCount, 1);
        assert.isTrue(exposure.isListed("sess-2", "preview_open", "deferred"));

        // Without plugin catalog patches, takeGuidance returns undefined (vanilla neutrality).
        assert.isUndefined(exposure.takeGuidance("sess-1", proxySelected));

        const { tools: visualsByFamily } = yield* exposure.search("sess-family", "visuals", {
          mode: "deferred-proxy",
        });
        assert.include(
          visualsByFamily.map((t) => t.name),
          "html_render",
        );
        const { tools: authByFamily } = yield* exposure.search("sess-family", "auth_env", {
          mode: "deferred-proxy",
        });
        assert.include(
          authByFamily.map((t) => t.name),
          "request_secret",
        );

        // Vanilla default direct tools when no plugin catalog overrides visibility.
        assert.isTrue(exposure.isListed("sess-top", "delegate_task", "deferred-proxy"));
        assert.isTrue(exposure.isListed("sess-top", "orchestrator_capabilities", "deferred-proxy"));
        assert.isTrue(exposure.isListed("sess-top", "task_status", "deferred-proxy"));
        assert.isTrue(exposure.isListed("sess-top", TOOL_SEARCH, "deferred-proxy"));
        assert.isTrue(exposure.isListed("sess-top", TOOL_CALL, "deferred-proxy"));
        assert.isFalse(exposure.isListed("sess-top", "preview_open", "deferred-proxy"));
      }),
  );
});
