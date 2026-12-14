import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpClient from "effect-acp/client";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import {
  makeAcpMultiplexController,
  type AcpClientMultiplexer,
  type AcpMultiplexLeaseOptions,
} from "effect-acp/multiplex";

import type { AcpSpawnInput } from "./AcpSessionRuntime.ts";
import { appendAcpStderrTail, sanitizeAcpStderrExcerpt } from "./stderr.ts";

const maxStderrChunkLength = 32_768;
const SPARE_POOL_KEY = "\0__spare__";
const DEFAULT_POOL_KEY = "__default__";

export function buildAcpWorkspacePoolKey(cwd: string, extraRoots?: ReadonlyArray<string>): string {
  const uniqueExtras = [
    ...new Set((extraRoots ?? []).filter((root) => root.length > 0 && root !== cwd)),
  ].sort();
  return [cwd, ...uniqueExtras].join("\0");
}

export interface AcpSharedProcessPoolOptions {
  /** Milliseconds an unleased daemon stays warm before closing (default `0`). */
  readonly idleGraceMs?: number;
  /** Maximum unleased warm daemons kept across buckets when `idleGraceMs > 0` (default `2`). */
  readonly maxUnleasedDaemons?: number;
}

export interface AcpSharedProcessAcquireOptions {
  readonly spawn: AcpSpawnInput;
  /** Workspace topology bucket key; defaults to `spawn.cwd`. */
  readonly poolKey?: string;
  /** Warm this daemon in the single-use spare slot for brand-new scratch folders. */
  readonly isSpare?: boolean;
  /** Adopt an unleased spare daemon when `poolKey` has no live daemon yet. */
  readonly allowAdoptSpare?: boolean;
  readonly transformStdout?: EffectAcpClient.AcpClientOptions["transformStdout"];
  readonly transformSessionUpdate?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => EffectAcpSchema.SessionNotification;
}

export interface AcpSharedClientLeaseRequest extends AcpMultiplexLeaseOptions {
  readonly onStderr?: (text: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
}

export interface AcpSharedClientLease {
  readonly client: EffectAcpClient.AcpClient["Service"];
  readonly spawnedAt: number;
  readonly pid: number;
  readonly adoptedSpare: boolean;
  readonly readStderrExcerpt: Effect.Effect<string>;
}

export interface AcpSharedProcessStats {
  readonly running: boolean;
  readonly pid: number | null;
  readonly spawnedAt: number | null;
  readonly activeLeases: number;
  readonly routedSessions: number;
  readonly initialized: boolean;
  readonly daemonCount: number;
}

interface ActiveSharedDaemon {
  readonly id: number;
  poolKey: string;
  readonly pid: number;
  readonly spawnedAt: number;
  readonly scope: Scope.Closeable;
  readonly mux: AcpClientMultiplexer;
  readonly stderrTailRef: Ref.Ref<string>;
  readonly stderrDrained: Deferred.Deferred<void>;
  readonly stderrListeners: Map<
    number,
    (text: string) => Effect.Effect<void, EffectAcpErrors.AcpError>
  >;
  activeLeases: number;
  idleSince: number;
  idleCloseFiber: Fiber.Fiber<void> | null;
  dead: boolean;
}

const spawnExtendsEnv = (spawn: AcpSpawnInput): boolean =>
  spawn.extendEnv ?? spawn.env === undefined;

const resolvePoolKey = (options: AcpSharedProcessAcquireOptions): string =>
  options.isSpare === true
    ? SPARE_POOL_KEY
    : (options.poolKey ?? options.spawn.cwd ?? DEFAULT_POOL_KEY);

export interface AcpSharedProcessPool {
  readonly lease: (
    daemonOptions: AcpSharedProcessAcquireOptions,
    leaseOptions?: AcpSharedClientLeaseRequest,
  ) => Effect.Effect<AcpSharedClientLease, EffectAcpErrors.AcpError, Scope.Scope>;
  readonly prewarm: (
    daemonOptions: AcpSharedProcessAcquireOptions,
    handshake?: (lease: AcpSharedClientLease) => Effect.Effect<void, EffectAcpErrors.AcpError>,
  ) => Effect.Effect<boolean, EffectAcpErrors.AcpError>;
  readonly hasWarmDaemon: (
    poolKey: string,
    options?: { readonly includeSpare?: boolean },
  ) => boolean;
  readonly stats: Effect.Effect<AcpSharedProcessStats>;
}

export const makeAcpSharedProcessPool = Effect.fn("AcpSharedProcess.makePool")(function* (
  poolOptions: AcpSharedProcessPoolOptions = {},
): Effect.fn.Return<
  AcpSharedProcessPool,
  never,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const idleGraceMs = Math.max(0, poolOptions.idleGraceMs ?? 0);
  const maxUnleasedDaemons = Math.max(1, poolOptions.maxUnleasedDaemons ?? 2);
  const poolScope = yield* Effect.scope;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* Effect.serviceOption(AgentScope);
  const homeDirectory = yield* Effect.serviceOption(HostProcess.HomeDirectory);
  const mutex = yield* Semaphore.make(1);
  const daemonsByKey = new Map<string, ActiveSharedDaemon>();
  let nextDaemonId = 1;
  let nextStderrListenerId = 1;

  const cancelIdleCloseFiber = (daemon: ActiveSharedDaemon): Effect.Effect<void> => {
    const fiber = daemon.idleCloseFiber;
    if (fiber === null) return Effect.void;
    daemon.idleCloseFiber = null;
    return Fiber.interrupt(fiber).pipe(Effect.asVoid);
  };

  const closeDaemon = Effect.fn("AcpSharedProcess.closeDaemon")(function* (
    daemon: ActiveSharedDaemon,
  ) {
    if (daemon.dead) return;
    daemon.dead = true;
    if (daemonsByKey.get(daemon.poolKey)?.id === daemon.id) {
      daemonsByKey.delete(daemon.poolKey);
    }
    daemon.idleCloseFiber = null;
    yield* Scope.close(daemon.scope, Exit.void).pipe(Effect.ignore);
  });

  const evictExcessUnleasedDaemons = Effect.fn("AcpSharedProcess.evictExcessUnleased")(
    function* () {
      const unleased = [...daemonsByKey.values()]
        .filter((daemon) => !daemon.dead && daemon.activeLeases === 0)
        .sort((a, b) => a.idleSince - b.idleSince);
      const excessCount = unleased.length - maxUnleasedDaemons;
      if (excessCount <= 0) return;
      for (const victim of unleased.slice(0, excessCount)) {
        yield* closeDaemon(victim);
      }
    },
  );

  const scheduleOrCloseIdleDaemon = Effect.fn("AcpSharedProcess.scheduleOrCloseIdle")(function* (
    daemon: ActiveSharedDaemon,
  ) {
    if (daemon.dead || daemon.activeLeases > 0) return;
    daemon.idleSince = yield* Clock.currentTimeMillis;
    if (idleGraceMs <= 0) {
      yield* closeDaemon(daemon);
      return;
    }
    yield* cancelIdleCloseFiber(daemon);
    yield* evictExcessUnleasedDaemons();
    if (daemon.dead) return;
    daemon.idleCloseFiber = yield* Effect.sleep(Duration.millis(idleGraceMs)).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          !daemon.dead && daemon.activeLeases === 0 ? closeDaemon(daemon) : Effect.void,
        ),
      ),
      Effect.forkIn(daemon.scope),
    );
  });

  const spawnSharedDaemon = Effect.fn("AcpSharedProcess.spawnDaemon")(function* (
    poolKey: string,
    options: AcpSharedProcessAcquireOptions,
  ): Effect.fn.Return<ActiveSharedDaemon, EffectAcpErrors.AcpError> {
    const daemonScope = yield* Scope.fork(poolScope);
    return yield* Effect.gen(function* () {
      const daemonId = nextDaemonId++;
      const spawnedAt = yield* Clock.currentTimeMillis;
      const stderrTailRef = yield* Ref.make("");
      const stderrDrained = yield* Deferred.make<void>();
      const stderrListeners = new Map<
        number,
        (text: string) => Effect.Effect<void, EffectAcpErrors.AcpError>
      >();

      const spawnCommand =
        options.spawn.shell === false
          ? { command: options.spawn.command, args: options.spawn.args, shell: false }
          : yield* resolveSpawnCommand(options.spawn.command, options.spawn.args, {
              ...(options.spawn.env ? { env: options.spawn.env } : {}),
              extendEnv: spawnExtendsEnv(options.spawn),
            });
      const commandLookupEnv = spawnExtendsEnv(options.spawn)
        ? { ...process.env, ...options.spawn.env }
        : (options.spawn.env ?? {});

      const scopedLaunch =
        agentScope._tag === "None" || spawnCommand.shell
          ? undefined
          : yield* agentScope.value.wrap({
              command: spawnCommand.command,
              args: spawnCommand.args,
              name: "acp-shared",
              env: commandLookupEnv,
              shared: true,
            });
      const effectiveCommand =
        scopedLaunch === undefined ? spawnCommand : { ...scopedLaunch, shell: false };
      if (scopedLaunch?.unit !== undefined && agentScope._tag === "Some") {
        const stopScope = yield* Effect.cached(agentScope.value.stop(scopedLaunch.unit));
        yield* Scope.addFinalizer(daemonScope, stopScope);
      }

      const child = yield* spawner
        .spawn(
          ChildProcess.make(effectiveCommand.command, effectiveCommand.args, {
            ...(options.spawn.cwd ? { cwd: options.spawn.cwd } : {}),
            ...(options.spawn.env ? { env: options.spawn.env } : {}),
            extendEnv: spawnExtendsEnv(options.spawn),
            shell: effectiveCommand.shell,
            forceKillAfter: "5 seconds",
          }),
        )
        .pipe(
          Effect.provideService(Scope.Scope, daemonScope),
          Effect.mapError(
            (cause) =>
              new EffectAcpErrors.AcpSpawnError({
                command: options.spawn.command,
                cause,
              }),
          ),
        );

      let daemonRef: ActiveSharedDaemon | null = null;

      const controller = yield* makeAcpMultiplexController({
        onLeaseCountChanged: Effect.fn("AcpSharedProcess.onLeaseCountChanged")(
          function* (activeLeases) {
            if (daemonRef === null) return;
            daemonRef.activeLeases = activeLeases;
            if (activeLeases > 0) {
              yield* cancelIdleCloseFiber(daemonRef);
            } else if (!daemonRef.dead) {
              yield* scheduleOrCloseIdleDaemon(daemonRef);
            }
          },
        ),
      });

      yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.runForEach((chunk) =>
          Ref.update(stderrTailRef, (cur) => appendAcpStderrTail(cur, chunk)).pipe(
            Effect.andThen(
              Effect.forEach(
                Array.from(stderrListeners.values()),
                (listener) => listener(chunk.slice(-maxStderrChunkLength)).pipe(Effect.ignore),
                { discard: true },
              ),
            ),
          ),
        ),
        Effect.ensuring(Deferred.succeed(stderrDrained, undefined)),
        Effect.ignore,
        Effect.forkIn(daemonScope),
      );

      const acpContext = yield* Layer.build(
        EffectAcpClient.layerChildProcess(child, {
          ...(options.transformStdout ? { transformStdout: options.transformStdout } : {}),
          ...(options.transformSessionUpdate
            ? { transformSessionUpdate: options.transformSessionUpdate }
            : {}),
          onIncomingRequest: controller.transportCallbacks.onIncomingRequest,
          onOutgoingResponse: controller.transportCallbacks.onOutgoingResponse,
          onOutgoingResponseFailure: controller.transportCallbacks.onOutgoingResponseFailure,
          onUndecodableNotification: controller.transportCallbacks.onUndecodableNotification,
          logger: controller.transportCallbacks.logger,
          onTermination: Effect.fn("AcpSharedProcess.onTermination")(function* (error) {
            if (daemonRef !== null) {
              daemonRef.dead = true;
              if (daemonsByKey.get(daemonRef.poolKey)?.id === daemonRef.id) {
                daemonsByKey.delete(daemonRef.poolKey);
              }
            }
            yield* controller.transportCallbacks.onTermination(error);
            yield* Scope.close(daemonScope, Exit.fail(error)).pipe(
              Effect.forkDetach,
              Effect.asVoid,
            );
          }),
        }),
      ).pipe(Effect.provideService(Scope.Scope, daemonScope));

      const upstream = yield* Effect.service(EffectAcpClient.AcpClient).pipe(
        Effect.provide(acpContext),
      );
      const mux = yield* controller
        .bind(upstream)
        .pipe(Effect.provideService(Scope.Scope, daemonScope));

      const daemon: ActiveSharedDaemon = {
        id: daemonId,
        poolKey,
        pid: Number(child.pid),
        spawnedAt,
        scope: daemonScope,
        mux,
        stderrTailRef,
        stderrDrained,
        stderrListeners,
        activeLeases: 0,
        idleSince: spawnedAt,
        idleCloseFiber: null,
        dead: false,
      };
      daemonRef = daemon;
      return daemon;
    }).pipe(
      Effect.onError((cause) =>
        Scope.close(daemonScope, Exit.failCause(cause)).pipe(Effect.ignore),
      ),
    );
  });

  const lease = Effect.fn("AcpSharedProcess.lease")(function* (
    daemonOptions: AcpSharedProcessAcquireOptions,
    leaseOptions: AcpSharedClientLeaseRequest = {},
  ): Effect.fn.Return<AcpSharedClientLease, EffectAcpErrors.AcpError, Scope.Scope> {
    const callerScope = yield* Effect.scope;
    const poolKey = resolvePoolKey(daemonOptions);
    return yield* mutex.withPermit(
      Effect.gen(function* () {
        let adoptedSpare = false;
        let daemon = daemonsByKey.get(poolKey);
        if (
          (daemon === undefined || daemon.dead) &&
          daemonOptions.allowAdoptSpare === true &&
          poolKey !== SPARE_POOL_KEY
        ) {
          const spare = daemonsByKey.get(SPARE_POOL_KEY);
          if (spare !== undefined && !spare.dead && spare.activeLeases === 0) {
            daemonsByKey.delete(SPARE_POOL_KEY);
            spare.poolKey = poolKey;
            daemonsByKey.set(poolKey, spare);
            daemon = spare;
            adoptedSpare = true;
          }
        }
        if (daemon === undefined || daemon.dead) {
          daemon = yield* spawnSharedDaemon(poolKey, daemonOptions);
          daemonsByKey.set(poolKey, daemon);
        }

        yield* cancelIdleCloseFiber(daemon);

        const listenerId = nextStderrListenerId++;
        if (leaseOptions.onStderr !== undefined) {
          daemon.stderrListeners.set(listenerId, leaseOptions.onStderr);
          const targetDaemon = daemon;
          yield* Scope.addFinalizer(
            callerScope,
            Effect.sync(() => {
              targetDaemon.stderrListeners.delete(listenerId);
            }),
          );
        }

        const client = yield* daemon.mux
          .lease(leaseOptions)
          .pipe(Effect.provideService(Scope.Scope, callerScope));

        const targetDaemon = daemon;
        const readStderrExcerpt = Deferred.await(targetDaemon.stderrDrained).pipe(
          Effect.timeout("100 millis"),
          Effect.ignore,
          Effect.andThen(Ref.get(targetDaemon.stderrTailRef)),
          Effect.map((tail) =>
            sanitizeAcpStderrExcerpt(
              tail,
              homeDirectory._tag === "Some" ? homeDirectory.value : "",
            ),
          ),
        );

        return {
          client,
          spawnedAt: targetDaemon.spawnedAt,
          pid: targetDaemon.pid,
          adoptedSpare,
          readStderrExcerpt,
        } satisfies AcpSharedClientLease;
      }),
    );
  });

  const hasWarmDaemon = (
    poolKey: string,
    options?: { readonly includeSpare?: boolean },
  ): boolean => {
    const existing = daemonsByKey.get(poolKey);
    if (existing !== undefined && !existing.dead) return true;
    if (options?.includeSpare === true) {
      const spare = daemonsByKey.get(SPARE_POOL_KEY);
      if (spare !== undefined && !spare.dead && spare.activeLeases === 0) return true;
    }
    return false;
  };

  const prewarm = Effect.fn("AcpSharedProcess.prewarm")(function* (
    daemonOptions: AcpSharedProcessAcquireOptions,
    handshake?: (lease: AcpSharedClientLease) => Effect.Effect<void, EffectAcpErrors.AcpError>,
  ): Effect.fn.Return<boolean, EffectAcpErrors.AcpError> {
    const poolKey = resolvePoolKey(daemonOptions);
    const existing = daemonsByKey.get(poolKey);
    if (existing !== undefined && !existing.dead) {
      return false;
    }
    yield* Effect.scoped(
      Effect.gen(function* () {
        const acquired = yield* lease({ ...daemonOptions, allowAdoptSpare: false });
        if (handshake !== undefined) {
          yield* handshake(acquired);
        }
      }),
    );
    return true;
  });

  const stats: Effect.Effect<AcpSharedProcessStats> = Effect.gen(function* () {
    const alive = [...daemonsByKey.values()].filter((daemon) => !daemon.dead);
    if (alive.length === 0) {
      return {
        running: false,
        pid: null,
        spawnedAt: null,
        activeLeases: 0,
        routedSessions: 0,
        initialized: false,
        daemonCount: 0,
      };
    }
    const muxStatsList = yield* Effect.forEach(alive, (daemon) => daemon.mux.stats);
    const first = alive[0]!;
    return {
      running: true,
      pid: first.pid,
      spawnedAt: first.spawnedAt,
      activeLeases: muxStatsList.reduce((sum, item) => sum + item.activeLeases, 0),
      routedSessions: muxStatsList.reduce((sum, item) => sum + item.routedSessions, 0),
      initialized: muxStatsList.some((item) => item.initialized),
      daemonCount: alive.length,
    };
  });

  return {
    lease,
    prewarm,
    hasWarmDaemon,
    stats,
  };
});
