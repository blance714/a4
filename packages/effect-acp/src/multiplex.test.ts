import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Exit from "effect/Exit";

import * as AcpClient from "./client.ts";
import type * as AcpSchema from "./compat.ts";
import * as AcpError from "./errors.ts";
import { makeAcpMultiplexController } from "./multiplex.ts";
import { makeInMemoryStdio } from "./_internal/stdio.ts";
import antigravityInitialize from "../test/fixtures/antigravity-initialize.json" with { type: "json" };

const encoder = new TextEncoder();

const pushFrame = <E>(input: Queue.Queue<Uint8Array, E>, frame: unknown) =>
  Queue.offer(input, encoder.encode(`${JSON.stringify(frame)}\n`)).pipe(Effect.asVoid);

const takeJsonFrame = (output: Queue.Queue<string>) =>
  Queue.take(output).pipe(Effect.map((line) => JSON.parse(line.trim()) as Record<string, unknown>));

it.effect(
  "deduplicates initialize/authenticate, isolates concurrent sessions, and cleans up lease routes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const leaseCounts: Array<number> = [];
        const controller = yield* makeAcpMultiplexController({
          onLeaseCountChanged: (count) =>
            Effect.sync(() => {
              leaseCounts.push(count);
            }),
        });
        const upstream = yield* AcpClient.make(stdio, controller.transportCallbacks);
        const mux = yield* controller.bind(upstream);

        const scopeA = yield* Scope.make();
        const scopeB = yield* Scope.make();

        const incomingA: Array<string> = [];
        const outgoingA: Array<string> = [];
        const incomingB: Array<string> = [];
        const outgoingB: Array<string> = [];
        const terminatedB = yield* Deferred.make<AcpError.AcpError>();

        const clientA = yield* mux
          .lease({
            onIncomingRequest: (id) =>
              Effect.sync(() => {
                incomingA.push(id);
              }),
            onOutgoingResponse: (id) =>
              Effect.sync(() => {
                outgoingA.push(id);
              }),
          })
          .pipe(Effect.provideService(Scope.Scope, scopeA));

        const clientB = yield* mux
          .lease({
            onIncomingRequest: (id) =>
              Effect.sync(() => {
                incomingB.push(id);
              }),
            onOutgoingResponse: (id) =>
              Effect.sync(() => {
                outgoingB.push(id);
              }),
            onTermination: (err) => Deferred.succeed(terminatedB, err).pipe(Effect.asVoid),
          })
          .pipe(Effect.provideService(Scope.Scope, scopeB));

        // 1. Concurrent initialize across both leases -> single wire initialize request
        const initFiberA = yield* Effect.forkScoped(
          clientA.agent.initialize({ protocolVersion: 1 }),
        );
        const initFiberB = yield* Effect.forkScoped(
          clientB.agent.initialize({ protocolVersion: 1 }),
        );

        const initReq = yield* takeJsonFrame(output);
        assert.equal(initReq.method, "initialize");
        yield* pushFrame(input, {
          jsonrpc: "2.0",
          id: initReq.id,
          result: antigravityInitialize,
        });

        const [initResA, initResB] = yield* Effect.all([
          Fiber.join(initFiberA),
          Fiber.join(initFiberB),
        ]);
        assert.equal(initResA.agentInfo?.name, "antigravity-acp");
        assert.equal(initResB.agentInfo?.name, "antigravity-acp");

        // 2. Concurrent authenticate across both leases -> single wire authenticate request
        const authFiberA = yield* Effect.forkScoped(
          clientA.agent.authenticate({ methodId: "oauth-personal" }),
        );
        const authFiberB = yield* Effect.forkScoped(
          clientB.agent.authenticate({ methodId: "oauth-personal" }),
        );
        const authReq = yield* takeJsonFrame(output);
        assert.equal(authReq.method, "authenticate");
        yield* pushFrame(input, { jsonrpc: "2.0", id: authReq.id, result: {} });
        yield* Effect.all([Fiber.join(authFiberA), Fiber.join(authFiberB)]);

        // 3. Register isolated handlers on clientA and clientB
        const updatesA: Array<string> = [];
        const updatesB: Array<string> = [];
        const gotUpdateA = yield* Deferred.make<void>();
        const gotUpdateB = yield* Deferred.make<void>();

        yield* clientA.handleSessionUpdate((n) =>
          Effect.sync(() => {
            if (
              n.update.sessionUpdate === "agent_message_chunk" &&
              n.update.content.type === "text"
            ) {
              updatesA.push(n.update.content.text);
            }
          }).pipe(Effect.andThen(Deferred.succeed(gotUpdateA, undefined)), Effect.asVoid),
        );
        yield* clientB.handleSessionUpdate((n) =>
          Effect.sync(() => {
            if (
              n.update.sessionUpdate === "agent_message_chunk" &&
              n.update.content.type === "text"
            ) {
              updatesB.push(n.update.content.text);
            }
          }).pipe(Effect.andThen(Deferred.succeed(gotUpdateB, undefined)), Effect.asVoid),
        );

        yield* clientA.handleReadTextFile((req) =>
          Effect.succeed({ content: `FROM_A:${req.path}` }),
        );
        yield* clientB.handleReadTextFile((req) =>
          Effect.succeed({ content: `FROM_B:${req.path}` }),
        );

        // 4. Create Session A (emitting a pre-response session/update to verify pendingCreationLease capture!)
        const createFiberA = yield* Effect.forkScoped(
          clientA.agent.createSession({ cwd: "/dir-a", mcpServers: [] }),
        );
        const createReqA = yield* takeJsonFrame(output);
        assert.equal(createReqA.method, "session/new");
        yield* pushFrame(input, {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sid-alpha",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "early-alpha" },
            },
          },
        });
        yield* pushFrame(input, {
          jsonrpc: "2.0",
          id: createReqA.id,
          result: { sessionId: "sid-alpha" },
        });
        const createdA = yield* Fiber.join(createFiberA);
        assert.equal(createdA.sessionId, "sid-alpha");
        yield* Deferred.await(gotUpdateA);
        assert.deepEqual(updatesA, ["early-alpha"]);
        assert.deepEqual(updatesB, []);

        // 5. Create Session B
        const createFiberB = yield* Effect.forkScoped(
          clientB.agent.createSession({ cwd: "/dir-b", mcpServers: [] }),
        );
        const createReqB = yield* takeJsonFrame(output);
        assert.equal(createReqB.method, "session/new");
        yield* pushFrame(input, {
          jsonrpc: "2.0",
          id: createReqB.id,
          result: { sessionId: "sid-beta" },
        });
        const createdB = yield* Fiber.join(createFiberB);
        assert.equal(createdB.sessionId, "sid-beta");

        // 6. Send session/update for sid-beta and fs/read_text_file for both sessions
        yield* pushFrame(input, {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sid-beta",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "hello-beta" },
            },
          },
        });
        yield* Deferred.await(gotUpdateB);
        assert.deepEqual(updatesA, ["early-alpha"]);
        assert.deepEqual(updatesB, ["hello-beta"]);

        yield* pushFrame(input, {
          jsonrpc: "2.0",
          id: "read-1",
          method: "fs/read_text_file",
          params: {
            sessionId: "sid-alpha",
            path: "/dir-a/file.txt",
          } satisfies AcpSchema.ReadTextFileRequest,
        });
        const readResA = yield* takeJsonFrame(output);
        assert.equal(readResA.id, "read-1");
        assert.deepEqual(readResA.result, { content: "FROM_A:/dir-a/file.txt" });

        yield* pushFrame(input, {
          jsonrpc: "2.0",
          id: "read-2",
          method: "fs/read_text_file",
          params: {
            sessionId: "sid-beta",
            path: "/dir-b/file.txt",
          } satisfies AcpSchema.ReadTextFileRequest,
        });
        const readResB = yield* takeJsonFrame(output);
        assert.equal(readResB.id, "read-2");
        assert.deepEqual(readResB.result, { content: "FROM_B:/dir-b/file.txt" });

        // Incoming/outgoing request lifecycle callbacks stayed strictly isolated per lease
        assert.equal(incomingA.length, 1);
        assert.equal(outgoingA.length, 1);
        assert.equal(incomingB.length, 1);
        assert.equal(outgoingB.length, 1);

        const statsBeforeClose = yield* mux.stats;
        assert.deepEqual(statsBeforeClose, {
          activeLeases: 2,
          routedSessions: 2,
          initialized: true,
        });

        // 7. Closing scopeA releases sid-alpha route without disturbing sid-beta
        yield* Scope.close(scopeA, Exit.void);
        const statsAfterCloseA = yield* mux.stats;
        assert.deepEqual(statsAfterCloseA, {
          activeLeases: 1,
          routedSessions: 1,
          initialized: true,
        });

        // Termination broadcasts to remaining active lease B
        const expectedErr = new AcpError.AcpTransportError({
          detail: "daemon exited",
          cause: "eof",
        });
        yield* controller.transportCallbacks.onTermination(expectedErr);
        assert.strictEqual(yield* Deferred.await(terminatedB), expectedErr);

        yield* Scope.close(scopeB, Exit.void);
        assert.deepEqual(leaseCounts, [1, 2, 1, 0]);
      }),
    ),
);
