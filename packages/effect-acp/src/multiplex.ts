import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  decodeExtNotificationRegistration,
  decodeExtRequestRegistration,
  isolateNotificationHandler,
} from "./_internal/shared.ts";
import * as AcpClientModule from "./client.ts";
import type * as AcpSchema from "./compat.ts";
import * as AcpError from "./errors.ts";
import type * as AcpProtocol from "./protocol.ts";

export interface AcpMultiplexLeaseOptions {
  readonly logger?: AcpClientModule.AcpClientOptions["logger"];
  readonly onIncomingRequest?: AcpClientModule.AcpClientOptions["onIncomingRequest"];
  readonly onTermination?: (error: AcpError.AcpError) => Effect.Effect<void>;
  readonly onOutgoingResponseFailure?: AcpClientModule.AcpClientOptions["onOutgoingResponseFailure"];
  readonly onOutgoingResponse?: AcpClientModule.AcpClientOptions["onOutgoingResponse"];
  readonly onUndecodableNotification?: AcpClientModule.AcpClientOptions["onUndecodableNotification"];
}

export interface AcpMultiplexStats {
  readonly activeLeases: number;
  readonly routedSessions: number;
  readonly initialized: boolean;
}

export interface AcpClientMultiplexer {
  readonly lease: (
    options?: AcpMultiplexLeaseOptions,
  ) => Effect.Effect<AcpClientModule.AcpClient["Service"], AcpError.AcpError, Scope.Scope>;
  readonly stats: Effect.Effect<AcpMultiplexStats>;
  readonly invalidateAuth: Effect.Effect<void>;
}

type HandshakeState<A> =
  | { readonly _tag: "Idle" }
  | { readonly _tag: "InFlight"; readonly deferred: Deferred.Deferred<A, AcpError.AcpError> }
  | { readonly _tag: "Ready"; readonly value: A };

interface LeaseHandlers {
  requestPermission?: AcpClientModule.AcpRequestHandler<
    AcpSchema.RequestPermissionRequest,
    AcpSchema.RequestPermissionResponse
  >;
  elicitation?: AcpClientModule.AcpRequestHandler<
    AcpSchema.CreateElicitationRequest,
    AcpSchema.CreateElicitationResponse
  >;
  mcpConnect?: AcpClientModule.AcpRequestHandler<
    AcpSchema.ConnectMcpRequest,
    AcpSchema.ConnectMcpResponse
  >;
  mcpMessage?: AcpClientModule.AcpRequestHandler<
    AcpSchema.MessageMcpRequest,
    AcpSchema.MessageMcpResponse
  >;
  mcpDisconnect?: AcpClientModule.AcpRequestHandler<
    AcpSchema.DisconnectMcpRequest,
    AcpSchema.DisconnectMcpResponse
  >;
  mcpNotification?: (
    notification: AcpSchema.MessageMcpNotification,
  ) => Effect.Effect<void, AcpError.AcpError>;
  readTextFile?: AcpClientModule.AcpRequestHandler<
    AcpSchema.ReadTextFileRequest,
    AcpSchema.ReadTextFileResponse
  >;
  writeTextFile?: AcpClientModule.AcpRequestHandler<
    AcpSchema.WriteTextFileRequest,
    AcpSchema.WriteTextFileResponse | void
  >;
  createTerminal?: AcpClientModule.AcpRequestHandler<
    AcpSchema.CreateTerminalRequest,
    AcpSchema.CreateTerminalResponse
  >;
  terminalOutput?: AcpClientModule.AcpRequestHandler<
    AcpSchema.TerminalOutputRequest,
    AcpSchema.TerminalOutputResponse
  >;
  terminalWaitForExit?: AcpClientModule.AcpRequestHandler<
    AcpSchema.WaitForTerminalExitRequest,
    AcpSchema.WaitForTerminalExitResponse
  >;
  terminalKill?: AcpClientModule.AcpRequestHandler<
    AcpSchema.KillTerminalRequest,
    AcpSchema.KillTerminalResponse | void
  >;
  terminalRelease?: AcpClientModule.AcpRequestHandler<
    AcpSchema.ReleaseTerminalRequest,
    AcpSchema.ReleaseTerminalResponse | void
  >;
  readonly sessionUpdates: Array<
    (notification: AcpSchema.SessionNotification) => Effect.Effect<void, AcpError.AcpError>
  >;
  readonly bufferedSessionUpdates: Array<AcpSchema.SessionNotification>;
  readonly elicitationCompletes: Array<
    (
      notification: AcpSchema.CompleteElicitationNotification,
    ) => Effect.Effect<void, AcpError.AcpError>
  >;
  readonly bufferedElicitationCompletes: Array<AcpSchema.CompleteElicitationNotification>;
  unknownExtRequest?: (
    method: string,
    params: unknown,
    context: AcpProtocol.AcpRequestContext,
  ) => Effect.Effect<unknown, AcpError.AcpError>;
  unknownExtNotification?: (
    method: string,
    params: unknown,
  ) => Effect.Effect<void, AcpError.AcpError>;
  readonly extRequests: Map<
    string,
    (
      params: unknown,
      context: AcpProtocol.AcpRequestContext,
    ) => Effect.Effect<unknown, AcpError.AcpError>
  >;
  readonly extNotifications: Map<
    string,
    (params: unknown) => Effect.Effect<void, AcpError.AcpError>
  >;
}

interface InternalLease {
  readonly id: number;
  readonly options: AcpMultiplexLeaseOptions;
  readonly handlers: LeaseHandlers;
  readonly rawNotifications: Queue.Queue<AcpProtocol.AcpIncomingNotification>;
  readonly ownedSessions: Set<string>;
  readonly ownedTerminals: Set<string>;
  readonly ownedMcpServers: Set<string>;
  readonly ownedMcpConnections: Set<string>;
  closed: boolean;
}

const MAX_BUFFERED_LEASE_NOTIFICATIONS = 64;

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readStringField(payload: unknown, key: string): string | undefined {
  if (!isObjectRecord(payload)) return undefined;
  const value = payload[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function extractAcpMcpServerIds(
  servers: ReadonlyArray<AcpSchema.McpServer> | undefined,
): ReadonlyArray<string> {
  if (servers === undefined) return [];
  const ids: Array<string> = [];
  for (const server of servers) {
    if ("type" in server && server.type === "acp" && typeof server.serverId === "string") {
      ids.push(server.serverId);
    }
  }
  return ids;
}

export interface AcpMultiplexTransportCallbacks {
  readonly onIncomingRequest: NonNullable<AcpClientModule.AcpClientOptions["onIncomingRequest"]>;
  readonly onOutgoingResponse: NonNullable<AcpClientModule.AcpClientOptions["onOutgoingResponse"]>;
  readonly onOutgoingResponseFailure: NonNullable<
    AcpClientModule.AcpClientOptions["onOutgoingResponseFailure"]
  >;
  readonly onTermination: NonNullable<AcpClientModule.AcpClientOptions["onTermination"]>;
  readonly onUndecodableNotification: NonNullable<
    AcpClientModule.AcpClientOptions["onUndecodableNotification"]
  >;
  readonly logger: NonNullable<AcpClientModule.AcpClientOptions["logger"]>;
}

export interface AcpMultiplexControllerOptions {
  readonly onLeaseCountChanged?: (activeLeases: number) => Effect.Effect<void>;
}

/**
 * Creates transport-level callback hooks paired with `bindAcpClientMultiplexer`,
 * routing per-request lifecycle signals (`onIncomingRequest`, `onOutgoingResponse`,
 * `onTermination`) strictly to the lease owning that request's session.
 */
export const makeAcpMultiplexController = Effect.fn("AcpMultiplex.makeController")(function* (
  controllerOptions: AcpMultiplexControllerOptions = {},
) {
  let nextLeaseId = 1;
  const activeLeases = new Map<number, InternalLease>();
  const leasesBySessionId = new Map<string, InternalLease>();
  const leasesByTerminalId = new Map<string, InternalLease>();
  const leasesByMcpServerId = new Map<string, InternalLease>();
  const leasesByMcpConnectionId = new Map<string, InternalLease>();
  const leasesByRequestId = new Map<string, InternalLease>();
  let pendingCreationLease: InternalLease | null = null;
  const terminatedErrorRef = yield* Ref.make<Option.Option<AcpError.AcpError>>(Option.none());

  const resolveLeaseForPayload = (payload: unknown): InternalLease | undefined => {
    const sessionId = readStringField(payload, "sessionId");
    if (sessionId !== undefined) {
      const owned = leasesBySessionId.get(sessionId);
      if (owned !== undefined) return owned;
      if (pendingCreationLease !== null && !pendingCreationLease.closed) {
        bindSession(pendingCreationLease, sessionId);
        return pendingCreationLease;
      }
      return undefined;
    }
    const terminalId = readStringField(payload, "terminalId");
    if (terminalId !== undefined) {
      return leasesByTerminalId.get(terminalId);
    }
    const connectionId = readStringField(payload, "connectionId");
    if (connectionId !== undefined) {
      return leasesByMcpConnectionId.get(connectionId);
    }
    const serverId = readStringField(payload, "serverId") ?? readStringField(payload, "acpId");
    if (serverId !== undefined) {
      return leasesByMcpServerId.get(serverId);
    }
    if (activeLeases.size === 1) {
      return activeLeases.values().next().value;
    }
    return undefined;
  };

  const bindSession = (lease: InternalLease, sessionId: string) => {
    const previous = leasesBySessionId.get(sessionId);
    if (previous !== undefined && previous !== lease) {
      previous.ownedSessions.delete(sessionId);
    }
    leasesBySessionId.set(sessionId, lease);
    lease.ownedSessions.add(sessionId);
  };

  const bindMcpServers = (
    lease: InternalLease,
    servers: ReadonlyArray<AcpSchema.McpServer> | undefined,
  ) => {
    for (const serverId of extractAcpMcpServerIds(servers)) {
      const previous = leasesByMcpServerId.get(serverId);
      if (previous !== undefined && previous !== lease) {
        previous.ownedMcpServers.delete(serverId);
      }
      leasesByMcpServerId.set(serverId, lease);
      lease.ownedMcpServers.add(serverId);
    }
  };

  const transportCallbacks: AcpMultiplexTransportCallbacks = {
    onIncomingRequest: (requestId, method, payload) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(payload);
        if (lease === undefined || lease.closed) return Effect.void;
        leasesByRequestId.set(requestId, lease);
        return lease.options.onIncomingRequest?.(requestId, method, payload) ?? Effect.void;
      }),
    onOutgoingResponse: (requestId) =>
      Effect.suspend(() => {
        const lease = leasesByRequestId.get(requestId);
        leasesByRequestId.delete(requestId);
        if (lease === undefined || lease.closed) return Effect.void;
        return lease.options.onOutgoingResponse?.(requestId) ?? Effect.void;
      }),
    onOutgoingResponseFailure: (requestId, error) =>
      Effect.suspend(() => {
        const lease = leasesByRequestId.get(requestId);
        leasesByRequestId.delete(requestId);
        if (lease === undefined || lease.closed) return Effect.void;
        return lease.options.onOutgoingResponseFailure?.(requestId, error) ?? Effect.void;
      }),
    onTermination: (error) =>
      Ref.modify(terminatedErrorRef, (current) =>
        Option.isSome(current)
          ? ([false, current] as const)
          : ([true, Option.some(error)] as const),
      ).pipe(
        Effect.flatMap((isFirst) =>
          isFirst
            ? Effect.forEach(
                Array.from(activeLeases.values()),
                (lease) =>
                  (lease.options.onTermination?.(error) ?? Effect.void).pipe(Effect.ignore),
                { discard: true },
              )
            : Effect.void,
        ),
      ),
    onUndecodableNotification: (method, payload) =>
      Effect.forEach(
        Array.from(activeLeases.values()),
        (lease) =>
          (lease.options.onUndecodableNotification?.(method, payload) ?? Effect.void).pipe(
            Effect.ignore,
          ),
        { discard: true },
      ),
    logger: (event) =>
      Effect.suspend(() => {
        const payload = isObjectRecord(event.payload) ? event.payload.params : undefined;
        const target = payload !== undefined ? resolveLeaseForPayload(payload) : undefined;
        if (target !== undefined) {
          return target.options.logger?.(event) ?? Effect.void;
        }
        return Effect.forEach(
          Array.from(activeLeases.values()),
          (lease) => (lease.options.logger?.(event) ?? Effect.void).pipe(Effect.ignore),
          { discard: true },
        );
      }),
  };

  const bind = Effect.fn("AcpMultiplex.bind")(function* (
    upstream: AcpClientModule.AcpClient["Service"],
  ): Effect.fn.Return<AcpClientMultiplexer, never, Scope.Scope> {
    const initializeStateRef = yield* Ref.make<HandshakeState<AcpSchema.InitializeResponse>>({
      _tag: "Idle",
    });
    const authStatesRef = yield* Ref.make<
      ReadonlyMap<string, HandshakeState<AcpSchema.AuthenticateResponse>>
    >(new Map());
    const creationSemaphore = yield* Semaphore.make(1);

    const invalidateAuth = Ref.set(authStatesRef, new Map());

    yield* upstream.raw.notifications.pipe(
      Stream.runForEach((notification) => {
        const target = resolveLeaseForPayload(notification.params);
        if (target !== undefined && !target.closed) {
          return Queue.offer(target.rawNotifications, notification).pipe(Effect.asVoid);
        }
        return Effect.forEach(
          Array.from(activeLeases.values()),
          (lease) => Queue.offer(lease.rawNotifications, notification),
          { discard: true },
        );
      }),
      Effect.forkScoped,
    );

    yield* upstream.handleSessionUpdate((notification) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(notification);
        if (lease === undefined || lease.closed) return Effect.void;
        if (lease.handlers.sessionUpdates.length === 0) {
          lease.handlers.bufferedSessionUpdates.push(notification);
          if (lease.handlers.bufferedSessionUpdates.length > MAX_BUFFERED_LEASE_NOTIFICATIONS) {
            lease.handlers.bufferedSessionUpdates.shift();
          }
          return Effect.void;
        }
        return Effect.forEach(
          lease.handlers.sessionUpdates,
          (handler) => isolateNotificationHandler(handler(notification)),
          { discard: true },
        );
      }),
    );

    yield* upstream.handleElicitationComplete((notification) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(notification);
        const targets = lease !== undefined ? [lease] : Array.from(activeLeases.values());
        return Effect.forEach(
          targets,
          (target) => {
            if (target.closed) return Effect.void;
            if (target.handlers.elicitationCompletes.length === 0) {
              target.handlers.bufferedElicitationCompletes.push(notification);
              if (
                target.handlers.bufferedElicitationCompletes.length >
                MAX_BUFFERED_LEASE_NOTIFICATIONS
              ) {
                target.handlers.bufferedElicitationCompletes.shift();
              }
              return Effect.void;
            }
            return Effect.forEach(
              target.handlers.elicitationCompletes,
              (handler) => isolateNotificationHandler(handler(notification)),
              { discard: true },
            );
          },
          { discard: true },
        );
      }),
    );

    yield* upstream.handleRequestPermission((request, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(request);
        const handler = lease?.handlers.requestPermission;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.fail(AcpError.AcpRequestError.methodNotFound(context.method));
        }
        return handler(request, context);
      }),
    );

    yield* upstream.handleElicitation((request, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(request);
        const handler = lease?.handlers.elicitation;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.fail(AcpError.AcpRequestError.methodNotFound(context.method));
        }
        return handler(request, context);
      }),
    );

    yield* upstream.handleMcpConnect((request, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(request);
        const handler = lease?.handlers.mcpConnect;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.fail(AcpError.AcpRequestError.methodNotFound(context.method));
        }
        return handler(request, context).pipe(
          Effect.tap((response) =>
            Effect.sync(() => {
              leasesByMcpConnectionId.set(response.connectionId, lease);
              lease.ownedMcpConnections.add(response.connectionId);
            }),
          ),
        );
      }),
    );

    yield* upstream.handleMcpMessage((request, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(request);
        const handler = lease?.handlers.mcpMessage;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.fail(AcpError.AcpRequestError.methodNotFound(context.method));
        }
        return handler(request, context);
      }),
    );

    yield* upstream.handleMcpDisconnect((request, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(request);
        leasesByMcpConnectionId.delete(request.connectionId);
        lease?.ownedMcpConnections.delete(request.connectionId);
        const handler = lease?.handlers.mcpDisconnect;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.fail(AcpError.AcpRequestError.methodNotFound(context.method));
        }
        return handler(request, context);
      }),
    );

    yield* upstream.handleMcpNotification((notification) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(notification);
        const handler = lease?.handlers.mcpNotification;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.void;
        }
        return isolateNotificationHandler(handler(notification));
      }),
    );

    yield* upstream.handleReadTextFile((request, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(request);
        const handler = lease?.handlers.readTextFile;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.fail(AcpError.AcpRequestError.methodNotFound(context.method));
        }
        return handler(request, context);
      }),
    );

    yield* upstream.handleWriteTextFile((request, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(request);
        const handler = lease?.handlers.writeTextFile;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.fail(AcpError.AcpRequestError.methodNotFound(context.method));
        }
        return handler(request, context);
      }),
    );

    yield* upstream.handleCreateTerminal((request, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(request);
        const handler = lease?.handlers.createTerminal;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.fail(AcpError.AcpRequestError.methodNotFound(context.method));
        }
        return handler(request, context).pipe(
          Effect.tap((response) =>
            Effect.sync(() => {
              leasesByTerminalId.set(response.terminalId, lease);
              lease.ownedTerminals.add(response.terminalId);
            }),
          ),
        );
      }),
    );

    yield* upstream.handleTerminalOutput((request, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(request);
        const handler = lease?.handlers.terminalOutput;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.fail(AcpError.AcpRequestError.methodNotFound(context.method));
        }
        return handler(request, context);
      }),
    );

    yield* upstream.handleTerminalWaitForExit((request, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(request);
        const handler = lease?.handlers.terminalWaitForExit;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.fail(AcpError.AcpRequestError.methodNotFound(context.method));
        }
        return handler(request, context);
      }),
    );

    yield* upstream.handleTerminalKill((request, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(request);
        const handler = lease?.handlers.terminalKill;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.fail(AcpError.AcpRequestError.methodNotFound(context.method));
        }
        return handler(request, context);
      }),
    );

    yield* upstream.handleTerminalRelease((request, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(request);
        leasesByTerminalId.delete(request.terminalId);
        lease?.ownedTerminals.delete(request.terminalId);
        const handler = lease?.handlers.terminalRelease;
        if (lease === undefined || lease.closed || handler === undefined) {
          return Effect.fail(AcpError.AcpRequestError.methodNotFound(context.method));
        }
        return handler(request, context);
      }),
    );

    yield* upstream.handleUnknownExtRequest((method, params, context) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(params);
        if (lease !== undefined && !lease.closed) {
          const typed = lease.handlers.extRequests.get(method);
          if (typed !== undefined) return typed(params, context);
          if (lease.handlers.unknownExtRequest !== undefined) {
            return lease.handlers.unknownExtRequest(method, params, context);
          }
        }
        return Effect.fail(AcpError.AcpRequestError.methodNotFound(method));
      }),
    );

    yield* upstream.handleUnknownExtNotification((method, params) =>
      Effect.suspend(() => {
        const lease = resolveLeaseForPayload(params);
        const targets = lease !== undefined ? [lease] : Array.from(activeLeases.values());
        return Effect.forEach(
          targets,
          (target) => {
            if (target.closed) return Effect.void;
            const typed = target.handlers.extNotifications.get(method);
            if (typed !== undefined) return isolateNotificationHandler(typed(params));
            if (target.handlers.unknownExtNotification !== undefined) {
              return isolateNotificationHandler(
                target.handlers.unknownExtNotification(method, params),
              );
            }
            return Effect.void;
          },
          { discard: true },
        );
      }),
    );

    const sharedInitialize = Effect.fn("AcpMultiplex.sharedInitialize")(function* (
      payload: AcpSchema.InitializeRequest,
    ): Effect.fn.Return<AcpSchema.InitializeResponse, AcpError.AcpError> {
      const deferred = yield* Deferred.make<AcpSchema.InitializeResponse, AcpError.AcpError>();
      const action = yield* Ref.modify(initializeStateRef, (state) => {
        switch (state._tag) {
          case "Ready":
            return [Effect.succeed(state.value), state] as const;
          case "InFlight":
            return [Deferred.await(state.deferred), state] as const;
          case "Idle":
            return [
              upstream.agent.initialize(payload).pipe(
                Effect.tap((value) =>
                  Ref.set(initializeStateRef, { _tag: "Ready", value }).pipe(
                    Effect.andThen(Deferred.succeed(deferred, value)),
                  ),
                ),
                Effect.onError((cause) =>
                  Ref.set(initializeStateRef, { _tag: "Idle" }).pipe(
                    Effect.andThen(Deferred.failCause(deferred, cause)),
                  ),
                ),
              ),
              {
                _tag: "InFlight",
                deferred,
              } satisfies HandshakeState<AcpSchema.InitializeResponse>,
            ] as const;
        }
      });
      return yield* action;
    });

    const sharedAuthenticate = Effect.fn("AcpMultiplex.sharedAuthenticate")(function* (
      payload: AcpSchema.AuthenticateRequest,
    ): Effect.fn.Return<AcpSchema.AuthenticateResponse, AcpError.AcpError> {
      const key = payload.methodId;
      const deferred = yield* Deferred.make<AcpSchema.AuthenticateResponse, AcpError.AcpError>();
      const action = yield* Ref.modify(authStatesRef, (current) => {
        const existing = current.get(key) ?? { _tag: "Idle" as const };
        switch (existing._tag) {
          case "Ready":
            return [Effect.succeed(existing.value), current] as const;
          case "InFlight":
            return [Deferred.await(existing.deferred), current] as const;
          case "Idle": {
            const next = new Map(current);
            next.set(key, { _tag: "InFlight", deferred });
            return [
              upstream.agent.authenticate(payload).pipe(
                Effect.tap((value) =>
                  Ref.update(authStatesRef, (map) => {
                    const updated = new Map(map);
                    updated.set(key, { _tag: "Ready", value });
                    return updated;
                  }).pipe(Effect.andThen(Deferred.succeed(deferred, value))),
                ),
                Effect.onError((cause) =>
                  Ref.update(authStatesRef, (map) => {
                    const updated = new Map(map);
                    updated.delete(key);
                    return updated;
                  }).pipe(Effect.andThen(Deferred.failCause(deferred, cause))),
                ),
              ),
              next,
            ] as const;
          }
        }
      });
      return yield* action;
    });

    const lease = Effect.fn("AcpMultiplex.lease")(function* (
      leaseOptions: AcpMultiplexLeaseOptions = {},
    ): Effect.fn.Return<AcpClientModule.AcpClient["Service"], AcpError.AcpError, Scope.Scope> {
      const terminated = yield* Ref.get(terminatedErrorRef);
      if (Option.isSome(terminated)) {
        return yield* terminated.value;
      }

      const rawNotifications = yield* Queue.sliding<AcpProtocol.AcpIncomingNotification>(64);
      const internal: InternalLease = {
        id: nextLeaseId++,
        options: leaseOptions,
        handlers: {
          sessionUpdates: [],
          bufferedSessionUpdates: [],
          elicitationCompletes: [],
          bufferedElicitationCompletes: [],
          extRequests: new Map(),
          extNotifications: new Map(),
        },
        rawNotifications,
        ownedSessions: new Set(),
        ownedTerminals: new Set(),
        ownedMcpServers: new Set(),
        ownedMcpConnections: new Set(),
        closed: false,
      };

      activeLeases.set(internal.id, internal);
      if (controllerOptions.onLeaseCountChanged !== undefined) {
        yield* controllerOptions.onLeaseCountChanged(activeLeases.size);
      }

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          internal.closed = true;
          activeLeases.delete(internal.id);
          if (pendingCreationLease === internal) {
            pendingCreationLease = null;
          }
          for (const sessionId of internal.ownedSessions) {
            if (leasesBySessionId.get(sessionId) === internal) {
              leasesBySessionId.delete(sessionId);
            }
          }
          internal.ownedSessions.clear();
          for (const terminalId of internal.ownedTerminals) {
            if (leasesByTerminalId.get(terminalId) === internal) {
              leasesByTerminalId.delete(terminalId);
            }
          }
          internal.ownedTerminals.clear();
          for (const serverId of internal.ownedMcpServers) {
            if (leasesByMcpServerId.get(serverId) === internal) {
              leasesByMcpServerId.delete(serverId);
            }
          }
          internal.ownedMcpServers.clear();
          for (const connectionId of internal.ownedMcpConnections) {
            if (leasesByMcpConnectionId.get(connectionId) === internal) {
              leasesByMcpConnectionId.delete(connectionId);
            }
          }
          internal.ownedMcpConnections.clear();
          for (const [requestId, owner] of leasesByRequestId) {
            if (owner === internal) {
              leasesByRequestId.delete(requestId);
            }
          }
          yield* Queue.shutdown(rawNotifications);
          if (controllerOptions.onLeaseCountChanged !== undefined) {
            yield* controllerOptions.onLeaseCountChanged(activeLeases.size);
          }
        }),
      );

      const withSessionSetupAuthReset = <A>(
        effect: Effect.Effect<A, AcpError.AcpError>,
      ): Effect.Effect<A, AcpError.AcpError> => effect.pipe(Effect.tapError(() => invalidateAuth));

      return AcpClientModule.AcpClient.of({
        raw: {
          notifications: Stream.fromQueue(rawNotifications),
          request: upstream.raw.request,
          notify: upstream.raw.notify,
        },
        agent: {
          initialize: sharedInitialize,
          authenticate: sharedAuthenticate,
          logout: (payload) => invalidateAuth.pipe(Effect.andThen(upstream.agent.logout(payload))),
          createSession: (payload) =>
            withSessionSetupAuthReset(
              creationSemaphore.withPermit(
                Effect.gen(function* () {
                  bindMcpServers(internal, payload.mcpServers);
                  pendingCreationLease = internal;
                  return yield* upstream.agent.createSession(payload).pipe(
                    Effect.tap((response) =>
                      Effect.sync(() => {
                        bindSession(internal, response.sessionId);
                      }),
                    ),
                    Effect.ensuring(
                      Effect.sync(() => {
                        if (pendingCreationLease === internal) {
                          pendingCreationLease = null;
                        }
                      }),
                    ),
                  );
                }),
              ),
            ),
          loadSession: (payload) =>
            withSessionSetupAuthReset(
              Effect.sync(() => {
                bindMcpServers(internal, payload.mcpServers);
                bindSession(internal, payload.sessionId);
              }).pipe(Effect.andThen(upstream.agent.loadSession(payload))),
            ),
          listSessions: upstream.agent.listSessions,
          forkSession: (payload) =>
            withSessionSetupAuthReset(
              creationSemaphore.withPermit(
                Effect.gen(function* () {
                  bindMcpServers(internal, payload.mcpServers);
                  pendingCreationLease = internal;
                  return yield* upstream.agent.forkSession(payload).pipe(
                    Effect.tap((response) =>
                      Effect.sync(() => {
                        bindSession(internal, response.sessionId);
                      }),
                    ),
                    Effect.ensuring(
                      Effect.sync(() => {
                        if (pendingCreationLease === internal) {
                          pendingCreationLease = null;
                        }
                      }),
                    ),
                  );
                }),
              ),
            ),
          resumeSession: (payload) =>
            withSessionSetupAuthReset(
              Effect.sync(() => {
                bindMcpServers(internal, payload.mcpServers);
                bindSession(internal, payload.sessionId);
              }).pipe(Effect.andThen(upstream.agent.resumeSession(payload))),
            ),
          closeSession: (payload) =>
            upstream.agent.closeSession(payload).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (leasesBySessionId.get(payload.sessionId) === internal) {
                    leasesBySessionId.delete(payload.sessionId);
                  }
                  internal.ownedSessions.delete(payload.sessionId);
                }),
              ),
            ),
          deleteSession: (payload) =>
            upstream.agent.deleteSession(payload).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (leasesBySessionId.get(payload.sessionId) === internal) {
                    leasesBySessionId.delete(payload.sessionId);
                  }
                  internal.ownedSessions.delete(payload.sessionId);
                }),
              ),
            ),
          listProviders: upstream.agent.listProviders,
          setProvider: upstream.agent.setProvider,
          disableProvider: upstream.agent.disableProvider,
          setSessionModel: upstream.agent.setSessionModel,
          setSessionMode: upstream.agent.setSessionMode,
          setSessionConfigOption: upstream.agent.setSessionConfigOption,
          prompt: upstream.agent.prompt,
          cancel: upstream.agent.cancel,
        },
        handleRequestPermission: Effect.fn("AcpMultiplex.handleRequestPermission")(
          function (handler) {
            return Effect.sync(() => {
              internal.handlers.requestPermission = handler;
            });
          },
        ),
        handleElicitation: Effect.fn("AcpMultiplex.handleElicitation")(function (handler) {
          return Effect.sync(() => {
            internal.handlers.elicitation = handler;
          });
        }),
        handleMcpConnect: Effect.fn("AcpMultiplex.handleMcpConnect")(function (handler) {
          return Effect.sync(() => {
            internal.handlers.mcpConnect = handler;
          });
        }),
        handleMcpMessage: Effect.fn("AcpMultiplex.handleMcpMessage")(function (handler) {
          return Effect.sync(() => {
            internal.handlers.mcpMessage = handler;
          });
        }),
        handleMcpDisconnect: Effect.fn("AcpMultiplex.handleMcpDisconnect")(function (handler) {
          return Effect.sync(() => {
            internal.handlers.mcpDisconnect = handler;
          });
        }),
        handleMcpNotification: Effect.fn("AcpMultiplex.handleMcpNotification")(function (handler) {
          return Effect.sync(() => {
            internal.handlers.mcpNotification = handler;
          });
        }),
        handleReadTextFile: Effect.fn("AcpMultiplex.handleReadTextFile")(function (handler) {
          return Effect.sync(() => {
            internal.handlers.readTextFile = handler;
          });
        }),
        handleWriteTextFile: Effect.fn("AcpMultiplex.handleWriteTextFile")(function (handler) {
          return Effect.sync(() => {
            internal.handlers.writeTextFile = handler;
          });
        }),
        handleCreateTerminal: Effect.fn("AcpMultiplex.handleCreateTerminal")(function (handler) {
          return Effect.sync(() => {
            internal.handlers.createTerminal = handler;
          });
        }),
        handleTerminalOutput: Effect.fn("AcpMultiplex.handleTerminalOutput")(function (handler) {
          return Effect.sync(() => {
            internal.handlers.terminalOutput = handler;
          });
        }),
        handleTerminalWaitForExit: Effect.fn("AcpMultiplex.handleTerminalWaitForExit")(
          function (handler) {
            return Effect.sync(() => {
              internal.handlers.terminalWaitForExit = handler;
            });
          },
        ),
        handleTerminalKill: Effect.fn("AcpMultiplex.handleTerminalKill")(function (handler) {
          return Effect.sync(() => {
            internal.handlers.terminalKill = handler;
          });
        }),
        handleTerminalRelease: Effect.fn("AcpMultiplex.handleTerminalRelease")(function (handler) {
          return Effect.sync(() => {
            internal.handlers.terminalRelease = handler;
          });
        }),
        handleSessionUpdate: Effect.fn("AcpMultiplex.handleSessionUpdate")(function (handler) {
          return Effect.suspend(() => {
            internal.handlers.sessionUpdates.push(handler);
            const buffered = internal.handlers.bufferedSessionUpdates.splice(0);
            if (buffered.length === 0) return Effect.void;
            return Effect.forEach(
              buffered,
              (notification) => isolateNotificationHandler(handler(notification)),
              { discard: true },
            );
          });
        }),
        handleElicitationComplete: Effect.fn("AcpMultiplex.handleElicitationComplete")(
          function (handler) {
            return Effect.suspend(() => {
              internal.handlers.elicitationCompletes.push(handler);
              const buffered = internal.handlers.bufferedElicitationCompletes.splice(0);
              if (buffered.length === 0) return Effect.void;
              return Effect.forEach(
                buffered,
                (notification) => isolateNotificationHandler(handler(notification)),
                { discard: true },
              );
            });
          },
        ),
        handleUnknownExtRequest: Effect.fn("AcpMultiplex.handleUnknownExtRequest")(
          function (handler) {
            return Effect.sync(() => {
              internal.handlers.unknownExtRequest = handler;
            });
          },
        ),
        handleUnknownExtNotification: Effect.fn("AcpMultiplex.handleUnknownExtNotification")(
          function (handler) {
            return Effect.sync(() => {
              internal.handlers.unknownExtNotification = handler;
            });
          },
        ),
        handleExtRequest: Effect.fn("AcpMultiplex.handleExtRequest")(
          function (method, payloadCodec, handler) {
            return Effect.sync(() => {
              internal.handlers.extRequests.set(
                method,
                decodeExtRequestRegistration(method, payloadCodec, handler),
              );
            });
          },
        ),
        handleExtNotification: Effect.fn("AcpMultiplex.handleExtNotification")(
          function (method, payloadCodec, handler) {
            return Effect.sync(() => {
              internal.handlers.extNotifications.set(
                method,
                decodeExtNotificationRegistration(method, payloadCodec, handler),
              );
            });
          },
        ),
      });
    });

    const stats: Effect.Effect<AcpMultiplexStats> = Ref.get(initializeStateRef).pipe(
      Effect.map((initState) => ({
        activeLeases: activeLeases.size,
        routedSessions: leasesBySessionId.size,
        initialized: initState._tag === "Ready",
      })),
    );

    return {
      lease,
      stats,
      invalidateAuth,
    } satisfies AcpClientMultiplexer;
  });

  return {
    transportCallbacks,
    bind,
  };
});
