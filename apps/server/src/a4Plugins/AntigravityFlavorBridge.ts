import { ProviderDriverKind } from "@t3tools/contracts";
import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");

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
  AcpAdapterV2Flavor,
  "rewindSession" | "forkSession" | "transformAcpInstructions" | "idleTimeoutMs"
> {
  readonly multiplexSessions?: boolean;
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
    ...(hasTransformAcpInstructions && manager !== undefined
      ? {
          idleTimeoutMs: A4_ANTIGRAVITY_IDLE_TIMEOUT_MS,
          multiplexSessions: true,
          transformAcpInstructions: (args) =>
            Effect.promise(() =>
              manager
                .runTransformAcpInstructions({
                  driver: "antigravity",
                  interactionMode: args.interactionMode,
                  platform: HostProcess.Platform.defaultValue(),
                  hasT3Mcp: args.hasT3Mcp,
                  hasDeviceTools: args.hasDeviceTools,
                  ...(args.subagent === true ? { subagent: true } : {}),
                  sections: args.sections,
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
                  () => args.sections,
                ),
            ),
        }
      : {}),
  };
}

export { runProviderRollback, runProviderFork };
