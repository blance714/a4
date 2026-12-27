import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { AcpAdapterFlavor } from "@t3tools/provider-acp/server/adapter";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

import { renderDeferredToolCatalog } from "../mcp/McpToolExposure.ts";
import { compileA4HarnessInstructions } from "./McpPluginRuntime.ts";
import type { A4HarnessSection } from "./PluginTypes.ts";
import {
  ensureDefaultA4PluginsLoaded,
  getDefaultA4PluginManager,
  hasProviderForkHandler,
  hasProviderRollbackHandler,
  runProviderFork,
  runProviderForkOutcome,
  runProviderRewindOutcome,
  runProviderRollback,
  type A4PluginRuntime,
} from "./PluginLoader.ts";

export function ensureA4AntigravityRuntimeLoaded(
  pluginRuntime: A4PluginRuntime | undefined,
): Effect.Effect<void> {
  return pluginRuntime === undefined
    ? Effect.promise(() => ensureDefaultA4PluginsLoaded().catch(() => [])).pipe(Effect.asVoid)
    : Effect.void;
}

const A4_ANTIGRAVITY_IDLE_TIMEOUT_MS = 60 * 60_000;

export interface A4AntigravityFlavorHooks extends Pick<
  AcpAdapterFlavor,
  "rewindSession" | "forkSession" | "transformAcpInstructions" | "idleTimeoutMs"
> {
  readonly multiplexSessions?: boolean;
}

const PATCHABLE_HARNESS_SECTIONS: ReadonlySet<string> = new Set<A4HarnessSection>([
  "orchestration",
  "subagent",
  "browser",
  "devices",
  "deferred_proxy",
  "acp_fallback",
]);

function isPatchableHarnessSection(id: string): id is A4HarnessSection {
  return PATCHABLE_HARNESS_SECTIONS.has(id);
}

export function buildA4AntigravityFlavorHooks(input: {
  readonly profileDirectory: string;
  readonly pluginRuntime?: A4PluginRuntime;
}): A4AntigravityFlavorHooks {
  const { profileDirectory, pluginRuntime } = input;
  const manager = pluginRuntime?.manager ?? getDefaultA4PluginManager();
  const hasRollback =
    pluginRuntime !== undefined
      ? pluginRuntime.hasProviderRollbackHandler("antigravity")
      : hasProviderRollbackHandler("antigravity");
  const hasFork =
    pluginRuntime !== undefined
      ? pluginRuntime.hasProviderForkHandler("antigravity")
      : hasProviderForkHandler("antigravity");
  const hasTransformAcpInstructions =
    manager?.hasDriverCapability("harness.acp.instructions") === true;
  const hasInstructionContributions =
    manager !== undefined &&
    manager
      .getPluginContributions()
      .some((entry) => entry.contributions.instructionPatches.length > 0);

  const runRewind = (args: { readonly sessionId: string; readonly beforeMs: number }) => {
    if (pluginRuntime !== undefined) {
      if (pluginRuntime.runProviderRewindOutcome !== undefined) {
        return pluginRuntime.runProviderRewindOutcome({
          driver: "antigravity",
          sessionId: args.sessionId,
          profileDirectory,
          beforeMs: args.beforeMs,
        });
      }
      return pluginRuntime
        .runProviderRollback({
          driver: "antigravity",
          sessionId: args.sessionId,
          profileDirectory,
          beforeMs: args.beforeMs,
        })
        .then((res) =>
          res.handled && res.rewound
            ? ({ status: "committed", operationId: "legacy-rewind" } as const)
            : ({ status: "declined" } as const),
        );
    }
    return runProviderRewindOutcome({
      driver: "antigravity",
      sessionId: args.sessionId,
      profileDirectory,
      beforeMs: args.beforeMs,
    });
  };

  const runFork = (args: {
    readonly sourceSessionId: string;
    readonly targetSessionId: string;
  }) => {
    if (pluginRuntime !== undefined) {
      if (pluginRuntime.runProviderForkOutcome !== undefined) {
        return pluginRuntime.runProviderForkOutcome({
          driver: "antigravity",
          sourceSessionId: args.sourceSessionId,
          targetSessionId: args.targetSessionId,
          profileDirectory,
        });
      }
      return pluginRuntime
        .runProviderFork({
          driver: "antigravity",
          sourceSessionId: args.sourceSessionId,
          targetSessionId: args.targetSessionId,
          profileDirectory,
        })
        .then((res) =>
          res.handled && res.forked
            ? ({ status: "committed", operationId: "legacy-fork" } as const)
            : ({ status: "declined" } as const),
        );
    }
    return runProviderForkOutcome({
      driver: "antigravity",
      sourceSessionId: args.sourceSessionId,
      targetSessionId: args.targetSessionId,
      profileDirectory,
    });
  };

  return {
    idleTimeoutMs: A4_ANTIGRAVITY_IDLE_TIMEOUT_MS,
    multiplexSessions: true,
    ...(hasRollback
      ? {
          rewindSession: ({ sessionId, beforeMs }) =>
            Effect.tryPromise({
              try: () => runRewind({ sessionId, beforeMs }),
              catch: (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: ANTIGRAVITY_DRIVER,
                  detail: "A4 plugin provider.rewind.byTimestamp hook failed.",
                  cause,
                }),
            }),
        }
      : {}),
    ...(hasFork
      ? {
          forkSession: ({ sourceSessionId, targetSessionId }) =>
            Effect.tryPromise({
              try: () => runFork({ sourceSessionId, targetSessionId }),
              catch: (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: ANTIGRAVITY_DRIVER,
                  detail: "A4 plugin provider.fork.head hook failed.",
                  cause,
                }),
            }),
        }
      : {}),
    ...((hasTransformAcpInstructions || hasInstructionContributions) && manager !== undefined
      ? {
          transformAcpInstructions: (args) =>
            Effect.promise(async () => {
              let workingSections = args.sections;
              const discovery =
                args.toolExposure === "deferred-proxy"
                  ? "deferred-proxy"
                  : args.toolExposure === "deferred"
                    ? "deferred"
                    : "full";
              const patchableInput = workingSections.filter(
                (sec): sec is { readonly id: A4HarnessSection; readonly content: string } =>
                  isPatchableHarnessSection(sec.id),
              );
              const compiled = compileA4HarnessInstructions({
                context: {
                  role: args.subagent === true ? "subagent" : "main",
                  driver: "antigravity",
                  discovery,
                  platform: HostProcess.Platform.defaultValue(),
                  hasMcp: args.hasT3Mcp,
                  hasBrowserTools: workingSections.some((sec) => sec.id === "browser"),
                  hasDeviceTools: args.hasDeviceTools,
                },
                baseSections: patchableInput,
                manager,
              });
              if (
                compiled !== undefined &&
                workingSections.some((section) => section.id !== "runtime_info")
              ) {
                const catalogText =
                  discovery === "deferred-proxy" || discovery === "deferred"
                    ? renderDeferredToolCatalog(
                        compiled.catalog.tools
                          .filter(
                            (tool) => tool.visibility !== "hidden" && tool.visibility !== "eager",
                          )
                          .map((tool) => ({
                            name: tool.name,
                            description: tool.description,
                            inputSchema: tool.inputSchema,
                            ...(tool.isEnabled === undefined ? {} : { isEnabled: tool.isEnabled }),
                          })),
                      )
                    : "";
                const rerendered = compiled.catalog.applyInstructionPatches(patchableInput, {
                  ...(catalogText.length > 0 ? { catalog: catalogText } : {}),
                  eagerNames: compiled.catalog.tools
                    .filter((tool) => tool.visibility === "eager")
                    .map((tool) => tool.name)
                    .join(", "),
                });
                const nonPatchablePrefix = workingSections.filter(
                  (sec) => sec.id === "interaction_mode",
                );
                const nonPatchableSuffix = workingSections.filter(
                  (sec) => sec.id !== "interaction_mode" && !isPatchableHarnessSection(sec.id),
                );
                workingSections = [...nonPatchablePrefix, ...rerendered, ...nonPatchableSuffix];
              }
              if (!hasTransformAcpInstructions) {
                return workingSections;
              }
              return await manager
                .runTransformAcpInstructions({
                  driver: "antigravity",
                  interactionMode: args.interactionMode,
                  platform: HostProcess.Platform.defaultValue(),
                  hasT3Mcp: args.hasT3Mcp,
                  hasDeviceTools: args.hasDeviceTools,
                  ...(args.subagent === true ? { subagent: true } : {}),
                  sections: workingSections,
                  ...(args.inheritedFromSessionId === undefined
                    ? {}
                    : { inheritedFromSessionId: args.inheritedFromSessionId }),
                  invocation: {
                    threadId: args.sessionId,
                    ...(args.afterCompaction === true ? { operationId: "compacted" } : {}),
                  },
                })
                .then(
                  (res) => res.sections,
                  () => workingSections,
                );
            }),
        }
      : {}),
  };
}

export { runProviderRollback, runProviderFork };
