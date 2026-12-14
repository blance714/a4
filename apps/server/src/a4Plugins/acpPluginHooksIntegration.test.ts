// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  CheckpointId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RunAttemptId,
  ThreadId,
} from "@t3tools/contracts";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import { makeTurnInput } from "../orchestration-v2/Adapters/AcpAdapterV2.testkit.ts";
import { makeAntigravityAdapterV2 } from "../orchestration-v2/Adapters/AntigravityAdapterV2.ts";
import { createA4PluginRuntime } from "./PluginLoader.ts";

const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
).pipe(Layer.provideMerge(NodeCrypto.layer));

function makeFakeRuntime(
  initialSessionId: string,
  hooks?: {
    readonly loadSessionCalls?: Array<string>;
    readonly supportsNativeFork?: boolean;
    readonly supportsClose?: boolean;
    readonly closeCalls?: Array<string>;
    readonly forkCalls?: Array<{ readonly sessionId: string; readonly meta: unknown }>;
  },
): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  const initializeResult: EffectAcpSchema.InitializeResponse = {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      ...(hooks?.supportsNativeFork === true || hooks?.supportsClose === true
        ? {
            sessionCapabilities: {
              ...(hooks?.supportsNativeFork === true ? { fork: {} } : {}),
              ...(hooks?.supportsClose === true ? { close: {} } : {}),
            },
          }
        : {}),
    },
  };
  const makeStartResult = (sessionId: string): AcpSessionRuntime.AcpSessionRuntimeStartResult => ({
    sessionId,
    initializeResult,
    sessionSetupResult: { sessionId },
    modelConfigId: undefined,
  });
  const startResult = makeStartResult(initialSessionId);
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
    start: () => Effect.succeed(startResult),
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    getModeState: Effect.undefined,
    getConfigOptions: Effect.succeed([]),
    configOptionChanges: Stream.empty,
    newSession: () =>
      Effect.sync(() => makeStartResult(`${initialSessionId}-new-${++nextNewSessionIndex}`)),
    loadSession: (sessionId) => {
      hooks?.loadSessionCalls?.push(sessionId);
      return Effect.succeed(makeStartResult(sessionId));
    },
    resumeSession: (sessionId) => Effect.succeed(makeStartResult(sessionId)),
    forkSession: (sessionId, _activation, meta) =>
      Effect.sync(() => {
        hooks?.forkCalls?.push({ sessionId, meta });
        return makeStartResult(`${sessionId}-native-fork`);
      }),
    listSessions: () => Effect.succeed({ sessions: [] }),
    closeSession: (sessionId) =>
      Effect.sync(() => {
        hooks?.closeCalls?.push(sessionId ?? initialSessionId);
        return {};
      }),
    deleteSession: () => Effect.succeed({}),
    listProviders: Effect.succeed({ providers: [] }),
    setProvider: () => Effect.succeed({}),
    disableProvider: () => Effect.succeed({}),
    logout: Effect.succeed({}),
    prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
    cancel: Effect.void,
    setMode: () => Effect.succeed({}),
    setSessionModel: () => Effect.succeed({}),
    setConfigOption: () => Effect.succeed({ configOptions: [] }),
    setModel: () => Effect.void,
    request: () => Effect.succeed({}),
    notify: () => Effect.void,
  };
}

describe("ACP & Antigravity A4 plugin hooks", () => {
  it.layer(layerTest)(
    "AcpAdapterV2 uses lazy restart on rewindSession and preserves sessionId on next resume/turn",
    (it) => {
      it.effect(
        "defers runtime spawn until next resumeThread/startTurn on rewound=true, and falls back on rewound=false or thread_start",
        () =>
          Effect.gen(function* () {
            const selfInvocation = yield* resolveSelfInvocation();
            const instanceId = ProviderInstanceId.make("acp-rewind-test");
            const driver = ProviderDriverKind.make("acp-test");
            const runtimeInputs: Array<AcpAdapterV2RuntimeInput> = [];
            const loadSessionCalls: Array<string> = [];
            const rewindCalls: Array<{ readonly sessionId: string; readonly beforeMs: number }> =
              [];
            let nextGeneratedSession = 1;
            let rewindMode: "committed" | "declined" | "recovery_required" = "committed";

            const adapter = yield* makeAcpAdapterV2({
              instanceId,
              selfInvocation,
              flavor: {
                driver,
                capabilities: AcpProviderCapabilitiesV2,
                makeRuntime: (input) =>
                  Effect.sync(() => {
                    runtimeInputs.push(input);
                    const sessionId =
                      input.resumeSessionId ?? `fresh-session-${nextGeneratedSession++}`;
                    return makeFakeRuntime(sessionId, { loadSessionCalls });
                  }),
                rewindSession: (input) =>
                  Effect.sync(() => {
                    rewindCalls.push(input);
                    if (rewindMode === "recovery_required") {
                      return {
                        status: "recovery_required" as const,
                        operationId: "op-rec-1",
                        detail: "interrupted during commit",
                      };
                    }
                    return rewindMode === "committed"
                      ? { status: "committed" as const, operationId: "op-ok-1" }
                      : { status: "declined" as const };
                  }),
              },
            });

            const caps = yield* adapter.getCapabilities();
            assert.isTrue(caps.checkpointing.providerCanRollbackConversation);

            const threadId = ThreadId.make("thread-acp-rewind");
            const modelSelection = { instanceId, model: "default" } as const;
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: process.cwd(),
            });
            const session = yield* adapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make("ps-rewind"),
              modelSelection,
              runtimePolicy,
            });
            assert.isTrue(
              session.providerSession.capabilities.checkpointing.providerCanRollbackConversation,
            );

            const providerThread = yield* session.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy,
            });
            assert.equal(providerThread.nativeThreadRef?.nativeId, "fresh-session-1");
            const spawnsBeforeRollback = runtimeInputs.length;

            const turn1 = {
              id: ProviderTurnId.make("turn-1"),
              providerThreadId: providerThread.id,
              nodeId: NodeId.make("node-1"),
              runAttemptId: RunAttemptId.make("attempt-1"),
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed" as const,
              startedAt: DateTime.makeUnsafe(1_700_000_001_000),
              completedAt: DateTime.makeUnsafe(1_700_000_002_000),
            };
            const turn2 = {
              id: ProviderTurnId.make("turn-2"),
              providerThreadId: providerThread.id,
              nodeId: NodeId.make("node-2"),
              runAttemptId: RunAttemptId.make("attempt-2"),
              nativeTurnRef: null,
              ordinal: 2,
              status: "completed" as const,
              startedAt: DateTime.makeUnsafe(1_700_000_010_000),
              completedAt: DateTime.makeUnsafe(1_700_000_012_000),
            };

            // 1) provider_turn rollback with rewound: true -> lazy restart (does NOT spawn immediately), keeps fresh-session-1.
            const rewound = yield* session.rollbackThread({
              providerThread,
              providerThreadTurns: [turn1, turn2],
              target: {
                type: "provider_turn",
                checkpointId: CheckpointId.make("cp-1"),
                appRunOrdinal: 1,
                providerTurn: turn1,
              },
            });
            assert.deepEqual(rewindCalls, [
              { sessionId: "fresh-session-1", beforeMs: 1_700_000_010_000 },
            ]);
            assert.equal(runtimeInputs.length, spawnsBeforeRollback);
            assert.equal(rewound.providerThread.nativeThreadRef?.nativeId, "fresh-session-1");

            // Next resumeThread triggers lazy runtime restart and loads fresh-session-1!
            const resumed = yield* session.resumeThread({
              providerThread: rewound.providerThread,
              modelSelection,
              runtimePolicy,
            });
            assert.equal(runtimeInputs.length, spawnsBeforeRollback + 1);
            assert.deepEqual(loadSessionCalls, ["fresh-session-1"]);
            assert.equal(resumed.nativeThreadRef?.nativeId, "fresh-session-1");

            // Also verify lazy restart when startTurn is called immediately after rollbackThread.
            const spawnsBeforeTurnRewind = runtimeInputs.length;
            const rewoundForTurn = yield* session.rollbackThread({
              providerThread: resumed,
              providerThreadTurns: [turn1, turn2],
              target: {
                type: "provider_turn",
                checkpointId: CheckpointId.make("cp-1b"),
                appRunOrdinal: 1,
                providerTurn: turn1,
              },
            });
            assert.equal(runtimeInputs.length, spawnsBeforeTurnRewind);
            assert.equal(
              rewoundForTurn.providerThread.nativeThreadRef?.nativeId,
              "fresh-session-1",
            );

            yield* session.startTurn(
              makeTurnInput({
                threadId,
                providerThread: rewoundForTurn.providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 3,
                modelSelection,
                messageText: "hello after rewind",
              }),
            );
            const terminal = yield* session.events.pipe(
              Stream.filter((event) => event.type === "turn.terminal"),
              Stream.runHead,
            );
            assert.isTrue(Option.isSome(terminal));
            assert.equal(runtimeInputs.length, spawnsBeforeTurnRewind + 1);
            assert.deepEqual(loadSessionCalls, ["fresh-session-1", "fresh-session-1"]);

            // 1c) recovery_required outcome MUST NOT fall back to session/new replacement wipe.
            rewindMode = "recovery_required";
            const spawnsBeforeRecoveryFailure = runtimeInputs.length;
            const recoveryExit = yield* Effect.exit(
              session.rollbackThread({
                providerThread: resumed,
                providerThreadTurns: [turn1, turn2],
                target: {
                  type: "provider_turn",
                  checkpointId: CheckpointId.make("cp-rec"),
                  appRunOrdinal: 1,
                  providerTurn: turn1,
                },
              }),
            );
            assert.isTrue(recoveryExit._tag === "Failure");
            assert.equal(runtimeInputs.length, spawnsBeforeRecoveryFailure);

            // 2) provider_turn rollback with declined outcome -> falls back to immediate fresh session.
            rewindMode = "declined";
            const fallback = yield* session.rollbackThread({
              providerThread: resumed,
              providerThreadTurns: [turn1, turn2],
              target: {
                type: "provider_turn",
                checkpointId: CheckpointId.make("cp-1"),
                appRunOrdinal: 1,
                providerTurn: turn1,
              },
            });
            assert.equal(runtimeInputs.at(-1)?.resumeSessionId, undefined);
            assert.notEqual(fallback.providerThread.nativeThreadRef?.nativeId, "fresh-session-1");

            // 3) targetTurn from an earlier native session -> skips rewindSession and creates fresh session.
            rewindMode = "committed";
            const countBeforeCrossSession = rewindCalls.length;
            const crossSessionTurn = {
              ...turn1,
              nativeTurnRef: {
                driver,
                nativeId: "older-session-0:turn:1",
                strength: "weak" as const,
              },
            };
            const crossSession = yield* session.rollbackThread({
              providerThread: fallback.providerThread,
              providerThreadTurns: [crossSessionTurn, turn2],
              target: {
                type: "provider_turn",
                checkpointId: CheckpointId.make("cp-1"),
                appRunOrdinal: 1,
                providerTurn: crossSessionTurn,
              },
            });
            assert.equal(rewindCalls.length, countBeforeCrossSession);
            assert.notEqual(
              crossSession.providerThread.nativeThreadRef?.nativeId,
              fallback.providerThread.nativeThreadRef?.nativeId,
            );

            // 4) thread_start rollback -> skips rewindSession and creates fresh session.
            const countBeforeThreadStart = rewindCalls.length;
            const reset = yield* session.rollbackThread({
              providerThread: crossSession.providerThread,
              providerThreadTurns: [turn1, turn2],
              target: {
                type: "thread_start",
                checkpointId: CheckpointId.make("cp-0"),
                appRunOrdinal: 0,
              },
            });
            assert.equal(rewindCalls.length, countBeforeThreadStart);
            assert.notEqual(
              reset.providerThread.nativeThreadRef?.nativeId,
              crossSession.providerThread.nativeThreadRef?.nativeId,
            );
          }),
      );
    },
  );

  it.layer(layerTest)(
    "AcpAdapterV2 supports flavor.forkSession and preserves canForkThread through negotiatedCapabilities",
    (it) => {
      it.effect("forks via flavor.forkSession + activateSession and errors on forked=false", () =>
        Effect.gen(function* () {
          const selfInvocation = yield* resolveSelfInvocation();
          const instanceId = ProviderInstanceId.make("acp-fork-test");
          const driver = ProviderDriverKind.make("acp-test");
          const loadSessionCalls: Array<string> = [];
          const forkCalls: Array<{
            readonly sourceSessionId: string;
            readonly targetSessionId: string;
          }> = [];
          let shouldFork = true;

          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            selfInvocation,
            flavor: {
              driver,
              capabilities: AcpProviderCapabilitiesV2,
              makeRuntime: () =>
                Effect.succeed(makeFakeRuntime("source-session-1", { loadSessionCalls })),
              forkSession: (input) =>
                Effect.sync(() => {
                  forkCalls.push(input);
                  return { forked: shouldFork };
                }),
            },
          });

          const caps = yield* adapter.getCapabilities();
          assert.isTrue(caps.threads.canForkThread);

          const sourceThreadId = ThreadId.make("thread-acp-fork-source");
          const targetThreadId = ThreadId.make("thread-acp-fork-target");
          const modelSelection = { instanceId, model: "default" } as const;
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          });

          const session = yield* adapter.openSession({
            threadId: sourceThreadId,
            providerSessionId: ProviderSessionId.make("ps-fork"),
            modelSelection,
            runtimePolicy,
          });
          // ACP initialize had no sessionCapabilities.fork, yet canForkThread stayed true!
          assert.isTrue(session.providerSession.capabilities.threads.canForkThread);

          const sourceProviderThread = yield* session.ensureThread({
            threadId: sourceThreadId,
            modelSelection,
            runtimePolicy,
          });
          assert.equal(sourceProviderThread.nativeThreadRef?.nativeId, "source-session-1");

          const forkedThread = yield* session.forkThread({
            sourceProviderThread,
            targetThreadId,
          });
          assert.equal(forkCalls.length, 1);
          assert.equal(forkCalls[0]?.sourceSessionId, "source-session-1");
          const generatedTargetId = forkCalls[0]!.targetSessionId;
          assert.match(generatedTargetId, /^[0-9a-f-]{36}$/);
          assert.deepEqual(loadSessionCalls, [generatedTargetId]);
          assert.equal(forkedThread.nativeThreadRef?.nativeId, generatedTargetId);
          assert.equal(forkedThread.appThreadId, targetThreadId);

          // Head fork when providerTurnId is the latest turn in sourceProviderTurns also uses flavor.forkSession.
          const headTurn1 = {
            id: ProviderTurnId.make("fork-turn-1"),
            providerThreadId: sourceProviderThread.id,
            nodeId: NodeId.make("fork-node-1"),
            runAttemptId: RunAttemptId.make("fork-attempt-1"),
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed" as const,
            startedAt: DateTime.makeUnsafe(1_700_000_001_000),
            completedAt: DateTime.makeUnsafe(1_700_000_002_000),
          };
          const headTurn2 = {
            id: ProviderTurnId.make("fork-turn-2"),
            providerThreadId: sourceProviderThread.id,
            nodeId: NodeId.make("fork-node-2"),
            runAttemptId: RunAttemptId.make("fork-attempt-2"),
            nativeTurnRef: null,
            ordinal: 2,
            status: "completed" as const,
            startedAt: DateTime.makeUnsafe(1_700_000_010_000),
            completedAt: DateTime.makeUnsafe(1_700_000_012_000),
          };
          const headTurnForked = yield* session.forkThread({
            sourceProviderThread,
            sourceProviderTurns: [headTurn1, headTurn2],
            providerTurnId: headTurn2.id,
            targetThreadId: ThreadId.make("thread-acp-fork-head-turn"),
          });
          assert.equal(forkCalls.length, 2);
          assert.equal(headTurnForked.nativeThreadRef?.nativeId, forkCalls[1]!.targetSessionId);

          // Non-head turn fork is rejected when runtime did not negotiate forkFromTurn.
          const nonHeadFailure = yield* Effect.result(
            session.forkThread({
              sourceProviderThread,
              sourceProviderTurns: [headTurn1, headTurn2],
              providerTurnId: headTurn1.id,
              targetThreadId: ThreadId.make("thread-acp-fork-mid-turn"),
            }),
          );
          assert.isTrue(nonHeadFailure._tag === "Failure");
          assert.equal(forkCalls.length, 2);

          // When flavor.forkSession returns forked=false, forkThread fails so caller falls back to handoff.
          shouldFork = false;
          const failedFork = yield* Effect.result(
            session.forkThread({
              sourceProviderThread,
              targetThreadId: ThreadId.make("thread-acp-fork-fail"),
            }),
          );
          assert.isTrue(failedFork._tag === "Failure");
        }),
      );
    },
  );

  it.layer(layerTest)(
    "AntigravityAdapterV2 native session/fork, turn-fork, and fork-based rewind",
    (it) => {
      it.effect(
        "supports protocol-native turn-fork and fork-based rewind via _meta.jetbrains.air.fork (including transcript.jsonl fallback) and degrades cleanly on legacy runtimes",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              const selfInvocation = yield* resolveSelfInvocation();
              const instanceId = ProviderInstanceId.make("ag-plugin-test");
              const emptyRuntime = createA4PluginRuntime();
              const profileDir = yield* Effect.promise(() =>
                NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "a4-ag-native-fork-")),
              );

              try {
                // Seed historical transcript.jsonl for legacy weak-ref turn lookup
                const legacyTranscriptDir = NodePath.join(
                  profileDir,
                  "antigravity-acp",
                  "brain",
                  "ag-native-1",
                  ".system_generated",
                  "logs",
                );
                yield* Effect.promise(() =>
                  NodeFSP.mkdir(legacyTranscriptDir, { recursive: true }),
                );
                yield* Effect.promise(() =>
                  NodeFSP.writeFile(
                    NodePath.join(legacyTranscriptDir, "transcript.jsonl"),
                    [
                      JSON.stringify({
                        step_index: 1,
                        type: "PLANNER_RESPONSE",
                        created_at: "2026-12-13T10:00:05.000Z",
                      }),
                      JSON.stringify({
                        step_index: 4,
                        type: "PLANNER_RESPONSE",
                        created_at: "2026-12-13T10:00:09.000Z",
                      }),
                      JSON.stringify({
                        step_index: 9,
                        type: "PLANNER_RESPONSE",
                        created_at: "2026-12-13T10:01:15.000Z",
                      }),
                    ].join("\n") + "\n",
                  ),
                );

                const forkCalls: Array<{ readonly sessionId: string; readonly meta: unknown }> = [];
                const closeCalls: Array<string> = [];
                const nativeAdapter = yield* makeAntigravityAdapterV2({
                  instanceId,
                  selfInvocation,
                  makeRuntime: () =>
                    Effect.succeed(
                      makeFakeRuntime("ag-native-1", {
                        supportsNativeFork: true,
                        supportsClose: true,
                        forkCalls,
                        closeCalls,
                      }),
                    ),
                  withProcess: (_stop, task) => task,
                  defaultModel: Effect.undefined,
                  profileDirectory: profileDir,
                  pluginRuntime: emptyRuntime,
                });

                const staticCaps = yield* nativeAdapter.getCapabilities();
                assert.isTrue(staticCaps.threads.canForkThread);
                assert.isTrue(staticCaps.threads.canForkFromTurn);
                assert.isTrue(staticCaps.checkpointing.providerCanRollbackConversation);

                const threadId = ThreadId.make("thread-ag-native-fork");
                const modelSelection = { instanceId, model: ANTIGRAVITY_DEFAULT_MODEL } as const;
                const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: process.cwd(),
                });

                const session = yield* nativeAdapter.openSession({
                  threadId,
                  providerSessionId: ProviderSessionId.make("ps-ag-native-fork"),
                  modelSelection,
                  runtimePolicy,
                });
                assert.isTrue(session.providerSession.capabilities.threads.canForkThread);
                assert.isTrue(session.providerSession.capabilities.threads.canForkFromTurn);
                assert.isTrue(
                  session.providerSession.capabilities.checkpointing
                    .providerCanRollbackConversation,
                );

                const providerThread = yield* session.ensureThread({
                  threadId,
                  modelSelection,
                  runtimePolicy,
                });

                const turn1 = {
                  id: ProviderTurnId.make("ag-turn-1"),
                  providerThreadId: providerThread.id,
                  nodeId: NodeId.make("ag-node-1"),
                  runAttemptId: RunAttemptId.make("ag-attempt-1"),
                  nativeTurnRef: {
                    driver: ProviderDriverKind.make("antigravity"),
                    nativeId: "step-4",
                    strength: "strong" as const,
                  },
                  ordinal: 1,
                  status: "completed" as const,
                  startedAt: DateTime.makeUnsafe("2026-12-13T10:00:00.000Z"),
                  completedAt: DateTime.makeUnsafe("2026-12-13T10:00:10.000Z"),
                };
                const turn2 = {
                  id: ProviderTurnId.make("ag-turn-2"),
                  providerThreadId: providerThread.id,
                  nodeId: NodeId.make("ag-node-2"),
                  runAttemptId: RunAttemptId.make("ag-attempt-2"),
                  nativeTurnRef: {
                    driver: ProviderDriverKind.make("antigravity"),
                    nativeId: "step-9",
                    strength: "strong" as const,
                  },
                  ordinal: 2,
                  status: "completed" as const,
                  startedAt: DateTime.makeUnsafe("2026-12-13T10:01:00.000Z"),
                  completedAt: DateTime.makeUnsafe("2026-12-13T10:01:20.000Z"),
                };

                // 1) Mid-turn fork passes `_meta.jetbrains.air.fork = { version: 1, messageId: "step-4" }`
                const forkedMidTurn = yield* session.forkThread({
                  sourceProviderThread: providerThread,
                  sourceProviderTurns: [turn1, turn2],
                  providerTurnId: turn1.id,
                  targetThreadId: ThreadId.make("thread-ag-forked-mid"),
                });
                assert.equal(forkedMidTurn.nativeThreadRef?.nativeId, "ag-native-1-native-fork");
                assert.deepEqual(forkCalls[0], {
                  sessionId: "ag-native-1",
                  meta: {
                    jetbrains: {
                      air: {
                        fork: {
                          version: 1,
                          messageId: "step-4",
                        },
                      },
                    },
                  },
                });

                // 2) Protocol-native rewind of a historical weak-ref turn resolves `step-4` from transcript.jsonl,
                // forks in-process without tearing down the daemon, and closes the superseded session!
                const legacyTurn1 = {
                  ...turn1,
                  nativeTurnRef: {
                    driver: ProviderDriverKind.make("antigravity"),
                    nativeId: "legacy-weak-id",
                    strength: "weak" as const,
                  },
                };
                const rewound = yield* session.rollbackThread({
                  providerThread,
                  providerThreadTurns: [legacyTurn1, turn2],
                  target: {
                    type: "provider_turn",
                    checkpointId: CheckpointId.make("cp-ag-1"),
                    appRunOrdinal: 1,
                    providerTurn: legacyTurn1,
                  },
                });
                assert.equal(
                  rewound.providerThread.nativeThreadRef?.nativeId,
                  "ag-native-1-native-fork",
                );
                assert.deepEqual(forkCalls[1], {
                  sessionId: "ag-native-1",
                  meta: {
                    jetbrains: {
                      air: {
                        fork: {
                          version: 1,
                          messageId: "step-4",
                        },
                      },
                    },
                  },
                });
                assert.deepEqual(closeCalls, ["ag-native-1"]);

                // 3) An older runtime without `sessionCapabilities.fork` and without fallback plugins degrades cleanly
                const legacyAdapter = yield* makeAntigravityAdapterV2({
                  instanceId,
                  selfInvocation,
                  makeRuntime: () => Effect.succeed(makeFakeRuntime("ag-legacy-no-fork")),
                  withProcess: (_stop, task) => task,
                  defaultModel: Effect.undefined,
                  profileDirectory: profileDir,
                  pluginRuntime: emptyRuntime,
                });
                const legacySession = yield* legacyAdapter.openSession({
                  threadId: ThreadId.make("thread-ag-legacy"),
                  providerSessionId: ProviderSessionId.make("ps-ag-legacy"),
                  modelSelection,
                  runtimePolicy,
                });
                assert.isFalse(legacySession.providerSession.capabilities.threads.canForkThread);
                assert.isFalse(legacySession.providerSession.capabilities.threads.canForkFromTurn);
                assert.isFalse(
                  legacySession.providerSession.capabilities.checkpointing
                    .providerCanRollbackConversation,
                );
              } finally {
                yield* Effect.promise(() =>
                  NodeFSP.rm(profileDir, { recursive: true, force: true }),
                );
              }
            }),
          ),
      );

      it.effect(
        "skips cancelling session/close on idle teardown and enables 60m multiplexed sessions when instructions plugin loads",
        () =>
          Effect.gen(function* () {
            const selfInvocation = yield* resolveSelfInvocation();
            const instanceId = ProviderInstanceId.make("ag-idle-mux-test");
            const pluginsDir = yield* Effect.promise(() =>
              NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "a4-ag-mux-")),
            );
            try {
              const pluginDir = NodePath.join(pluginsDir, "mock-token-diet");
              yield* Effect.promise(() => NodeFSP.mkdir(pluginDir, { recursive: true }));
              yield* Effect.promise(() =>
                NodeFSP.writeFile(
                  NodePath.join(pluginDir, "manifest.json"),
                  JSON.stringify({
                    schema: 1,
                    id: "mock-token-diet",
                    name: "Mock Token Diet",
                    version: "0.1.0",
                    entry: "./index.mjs",
                    capabilities: { "harness.acp.instructions": "^1.0" },
                    permissions: { fs: [], network: [], subprocess: [], secrets: [] },
                  }),
                ),
              );
              yield* Effect.promise(() =>
                NodeFSP.writeFile(
                  NodePath.join(pluginDir, "index.mjs"),
                  `import { definePlugin } from "@a4/sdk";
export default definePlugin({
  setup(ctx) {
    ctx.harness.transformAcpInstructions(async (input) => ({ sections: input.sections }));
  },
});`,
                ),
              );

              const loadedRuntime = createA4PluginRuntime();
              yield* Effect.promise(() => loadedRuntime.loadFromDirectory(pluginsDir));

              const closeCalls: Array<string> = [];
              const multiplexFlags: Array<boolean | undefined> = [];
              const adapter = yield* makeAntigravityAdapterV2({
                instanceId,
                selfInvocation,
                makeRuntime: (input) =>
                  Effect.sync(() => {
                    multiplexFlags.push(input.multiplex);
                    return makeFakeRuntime("ag-mux-1", { supportsClose: true, closeCalls });
                  }),
                withProcess: (_stop, task) => task,
                defaultModel: Effect.undefined,
                profileDirectory: "/tmp/ag-profile",
                pluginRuntime: loadedRuntime,
              });

              const threadId = ThreadId.make("thread-ag-mux");
              const modelSelection = { instanceId, model: ANTIGRAVITY_DEFAULT_MODEL } as const;
              const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: process.cwd(),
              });

              yield* Effect.scoped(
                Effect.gen(function* () {
                  const session = yield* adapter.openSession({
                    threadId,
                    providerSessionId: ProviderSessionId.make("ps-ag-mux"),
                    modelSelection,
                    runtimePolicy,
                  });
                  assert.equal(session.idleTimeoutMs, 60 * 60_000);
                  yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
                }),
              );

              assert.deepEqual(multiplexFlags, [true]);
              assert.deepEqual(closeCalls, []);
              yield* Effect.promise(() => loadedRuntime.dispose?.() ?? Promise.resolve());
            } finally {
              yield* Effect.promise(() => NodeFSP.rm(pluginsDir, { recursive: true, force: true }));
            }
          }),
      );
    },
  );
});
