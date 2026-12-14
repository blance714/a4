import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderThread,
  ProviderDriverKind,
} from "@t3tools/contracts";
import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3CodeSubagentInstructions,
  type T3AcpInstructionState,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";

export interface AcpInstructionSection {
  readonly id: string;
  readonly content: string;
}

const ACP_DEFAULT_MODE_INSTRUCTIONS = `## T3 Code interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.`;

const ACP_PLAN_MODE_INSTRUCTIONS = `## T3 Code interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until T3 Code supplies a different interaction-mode instruction.`;

const ACP_DEFERRED_PROXY_INSTRUCTIONS =
  "Deferred T3 tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any T3 tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `device_*`, `html_preview`, `html_render`, `t3_thread_*`, `t3_project_*`, `t3_worktree_*`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.";

const ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the T3 tools are absent and \`T3_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" \${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`T3_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`T3_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

export function buildAcpInstructionSections(
  state: T3AcpInstructionState,
): ReadonlyArray<AcpInstructionSection> {
  return [
    {
      id: "interaction_mode",
      content:
        state.interactionMode === "plan"
          ? ACP_PLAN_MODE_INSTRUCTIONS
          : ACP_DEFAULT_MODE_INSTRUCTIONS,
    },
    ...(state.hasT3Mcp
      ? state.subagent === true
        ? [
            {
              id: "subagent",
              content: t3CodeSubagentInstructions({
                hasBrowserTools: state.hasBrowserTools,
                hasDeviceTools: state.hasDeviceTools,
                toolExposure: state.toolExposure,
              }),
            },
          ]
        : [
            ...(state.hasBrowserTools
              ? [{ id: "browser", content: T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim() }]
              : []),
            ...(state.hasDeviceTools
              ? [{ id: "devices", content: T3_CODE_DEVICE_TOOL_INSTRUCTIONS }]
              : []),
            { id: "orchestration", content: T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim() },
            ...(state.toolExposure === "deferred-proxy"
              ? [{ id: "deferred_proxy", content: ACP_DEFERRED_PROXY_INSTRUCTIONS }]
              : []),
            { id: "acp_fallback", content: ACP_MCP_FALLBACK_INSTRUCTIONS },
          ]
      : []),
  ];
}

export function formatAcpPromptWithInstructionSections(
  prompt: string,
  sections: ReadonlyArray<AcpInstructionSection>,
): string {
  const nonEmpty = sections
    .map((section) => section.content.trim())
    .filter((content) => content.length > 0);
  if (nonEmpty.length === 0) {
    return prompt;
  }
  return `<t3_code_instructions>\n${nonEmpty.join("\n\n")}\n</t3_code_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

export type AcpNativeMutationOutcome =
  | { readonly status: "declined" }
  | { readonly status: "failed_before_commit"; readonly reason: string }
  | { readonly status: "committed"; readonly operationId: string }
  | {
      readonly status: "recovery_required";
      readonly operationId: string;
      readonly detail: string;
    };

export type AcpRewindSessionResult = AcpNativeMutationOutcome | { readonly rewound: boolean };

export type AcpForkSessionResult = AcpNativeMutationOutcome | { readonly forked: boolean };

export function normalizeAcpRewindOutcome(
  result: AcpRewindSessionResult,
): AcpNativeMutationOutcome {
  if ("status" in result) {
    return result;
  }
  return result.rewound
    ? { status: "committed", operationId: "legacy-rewind" }
    : { status: "declined" };
}

export function normalizeAcpForkOutcome(result: AcpForkSessionResult): AcpNativeMutationOutcome {
  if ("status" in result) {
    return result;
  }
  return result.forked
    ? { status: "committed", operationId: "legacy-fork" }
    : { status: "declined" };
}

export function turnBelongsToOtherSession(
  turn: ProviderAdapter.ProviderAdapterV2RollbackThreadInput["providerThreadTurns"][number],
  nativeSessionId: string,
): boolean {
  if (turn.nativeThreadRef?.nativeId != null && turn.nativeThreadRef.nativeId !== nativeSessionId) {
    return true;
  }
  const nativeTurnId = turn.nativeTurnRef?.nativeId;
  if (nativeTurnId != null) {
    const marker = nativeTurnId.indexOf(":turn:");
    if (marker > 0 && nativeTurnId.slice(0, marker) !== nativeSessionId) {
      return true;
    }
  }
  return false;
}

export function rollbackBeforeMsForTarget(
  input: ProviderAdapter.ProviderAdapterV2RollbackThreadInput,
  nativeSessionId: string,
): number | undefined {
  if (input.target.type !== "provider_turn") return undefined;
  const targetTurn = input.target.providerTurn;
  if (
    targetTurn.providerThreadId !== input.providerThread.id ||
    turnBelongsToOtherSession(targetTurn, nativeSessionId)
  ) {
    return undefined;
  }
  const rolledBackStarts = input.providerThreadTurns.flatMap((turn) => {
    if (
      turn.providerThreadId !== input.providerThread.id ||
      turn.ordinal <= targetTurn.ordinal ||
      turn.promptDropped === true ||
      turnBelongsToOtherSession(turn, nativeSessionId)
    ) {
      return [];
    }
    return turn.startedAt === null ? [] : [DateTime.toEpochMillis(turn.startedAt)];
  });
  if (rolledBackStarts.length > 0) {
    return Math.min(...rolledBackStarts);
  }
  return targetTurn.completedAt === null
    ? undefined
    : DateTime.toEpochMillis(targetTurn.completedAt) + 1;
}

export function applyAcpNativeFlavorCapabilities(
  base: OrchestrationV2ProviderCapabilities,
  flags: { readonly hasRewind: boolean; readonly hasFork: boolean },
): OrchestrationV2ProviderCapabilities {
  if (!flags.hasFork && !flags.hasRewind) {
    return base;
  }
  return {
    ...base,
    ...(flags.hasFork
      ? {
          threads: {
            ...base.threads,
            canForkThread: true,
          },
        }
      : {}),
    ...(flags.hasRewind
      ? {
          checkpointing: {
            ...base.checkpointing,
            providerCanRollbackConversation: true,
          },
        }
      : {}),
  };
}

export function buildAcpNativeRewoundRollbackResult(input: {
  readonly driver: ProviderDriverKind;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly nativeSessionId: string;
  readonly now: DateTime.Utc;
}) {
  return {
    providerThread: {
      ...input.providerThread,
      nativeThreadRef: {
        driver: input.driver,
        nativeId: input.nativeSessionId,
        strength: "strong" as const,
      },
      nativeConversationHeadRef: null,
      nativeMetadata: {
        ...input.providerThread.nativeMetadata,
        itemIdentityVersion: 2 as const,
      },
      status: "idle" as const,
      updatedAt: input.now,
    },
    messages: [],
    runtimeRequests: [],
  };
}
