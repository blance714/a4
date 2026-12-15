import type { AgentFeedbackMode } from "@t3tools/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
  t3CodeSubagentInstructions,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { compileA4HarnessInstructions } from "../a4Plugins/McpPluginRuntime.ts";
import type { CompiledInstructionSection } from "../a4Plugins/McpCatalogCompiler.ts";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
  readonly homeWidgets?: boolean;
  readonly subagent?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: T3CodeToolAvailability): string =>
  [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

function chunkForCodexContext(text: string): ReadonlyArray<string> {
  if (Buffer.byteLength(text, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES) {
    return [text];
  }
  const chunks: Array<string> = [];
  let current = "";
  for (const paragraph of text.split("\n\n")) {
    const candidate = current.length === 0 ? paragraph : `${current}\n\n${paragraph}`;
    if (
      current.length > 0 &&
      Buffer.byteLength(candidate, "utf8") > CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES
    ) {
      chunks.push(current);
      current = paragraph;
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  if (availability.subagent === true) {
    const baseSubagent = t3CodeSubagentInstructions({
      hasBrowserTools: availability.browser,
      hasDeviceTools: availability.device,
    });
    const compiled = compileA4HarnessInstructions({
      context: {
        role: "subagent",
        driver: "codex",
        discovery: "full",
        platform: HostProcess.Platform.defaultValue(),
        hasMcp: true,
        hasBrowserTools: availability.browser,
        hasDeviceTools: availability.device,
      },
      baseSections: [{ id: "subagent", content: baseSubagent }],
    });
    const subagentValue =
      compiled?.sections.find((sec) => sec.id === "subagent")?.content ?? baseSubagent;
    return {
      t3_code_subagent: {
        kind: "application",
        value: subagentValue,
      },
      t3_code_runtime: {
        kind: "application",
        value: buildRuntimeInstructions({ harness: "Codex", ...runtime, subagent: true }),
      },
    };
  }
  const baseOrchestrationSections = t3CodeOrchestrationSections(availability.nativeSubagents, {
    themeRouting: true,
    widgetRouting: availability.homeWidgets === true,
  });
  const baseSections: Array<CompiledInstructionSection> = [
    { id: "orchestration", content: baseOrchestrationSections.join("\n\n") },
    ...(availability.browser
      ? [{ id: "browser" as const, content: T3_CODE_BROWSER_TOOL_INSTRUCTIONS }]
      : []),
    ...(availability.device
      ? [{ id: "devices" as const, content: T3_CODE_DEVICE_TOOL_INSTRUCTIONS }]
      : []),
  ];
  const compiled = compileA4HarnessInstructions({
    context: {
      role: "main",
      driver: "codex",
      discovery: "full",
      platform: HostProcess.Platform.defaultValue(),
      hasMcp: true,
      hasBrowserTools: availability.browser,
      hasDeviceTools: availability.device,
    },
    baseSections,
  });
  if (compiled === undefined) {
    const tools = toolInstructions(availability);
    // Split values to fit per-entry caps; number keys because Codex emits them in key order.
    return {
      ...Object.fromEntries(
        baseOrchestrationSections.map((section, index) => [
          `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
          { kind: "application" as const, value: section },
        ]),
      ),
      t3_code_runtime: {
        kind: "application",
        value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
      },
      ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
    };
  }

  const orchText = compiled.sections.find((sec) => sec.id === "orchestration")?.content ?? "";
  const orchChunks = orchText.length > 0 ? chunkForCodexContext(orchText) : [];
  const toolsText = [
    compiled.sections.find((sec) => sec.id === "browser")?.content ?? "",
    compiled.sections.find((sec) => sec.id === "devices")?.content ?? "",
  ]
    .filter(Boolean)
    .join("\n\n");
  return {
    ...Object.fromEntries(
      orchChunks.map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(toolsText ? { t3_code_tools: { kind: "application", value: toolsText } } : {}),
  };
}
