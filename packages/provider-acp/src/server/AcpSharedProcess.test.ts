import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Deferred from "effect/Deferred";

import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import { buildAcpWorkspacePoolKey, makeAcpSharedProcessPool } from "./AcpSharedProcess.ts";

const INLINE_MULTI_SESSION_ACP_AGENT = `
const readline = require("node:readline");
let sessionCounter = 0;
let initCalls = 0;
let authCalls = 0;
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    initCalls += 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-shared-acp", version: "1.0.0" },
        authMethods: [{ id: "oauth-personal", name: "OAuth" }],
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
      },
    });
  } else if (msg.method === "authenticate") {
    authCalls += 1;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/new") {
    const sid = "sess-" + (++sessionCounter);
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
  } else if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt[0]?.text ?? "";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: sid + ":" + text + ":init=" + initCalls + ":auth=" + authCalls },
        },
      },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`;

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("AcpSharedProcessPool", (it) => {
  it.effect("multiplexes concurrent AcpSessionRuntime sessions onto one shared child process", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const pool = yield* makeAcpSharedProcessPool();
        const spawn = {
          command: process.execPath,
          args: ["-e", INLINE_MULTI_SESSION_ACP_AGENT],
          shell: false as const,
        };

        const scopeA = yield* Scope.make();
        const scopeB = yield* Scope.make();

        let pidA = 0;
        let pidB = 0;

        const makeSession = (cwd: string, onPid: (pid: number) => void) =>
          AcpSessionRuntime.make({
            spawn,
            cwd,
            authMethodId: "oauth-personal",
            authenticateEagerly: true,
            clientInfo: { name: "t3-code", version: "0.0.0" },
            sharedClient: (leaseOptions) =>
              pool.lease({ spawn }, leaseOptions).pipe(
                Effect.tap((lease) =>
                  Effect.sync(() => {
                    onPid(lease.pid);
                  }),
                ),
              ),
          });

        const runtimeA = yield* makeSession("/tmp/dir-a", (pid) => {
          pidA = pid;
        }).pipe(Effect.provideService(Scope.Scope, scopeA));
        const runtimeB = yield* makeSession("/tmp/dir-b", (pid) => {
          pidB = pid;
        }).pipe(Effect.provideService(Scope.Scope, scopeB));

        const [startedA, startedB] = yield* Effect.all([runtimeA.start(), runtimeB.start()], {
          concurrency: "unbounded",
        });

        assert.isAbove(pidA, 0);
        assert.equal(pidA, pidB);
        assert.notEqual(startedA.sessionId, startedB.sessionId);

        const statsLive = yield* pool.stats;
        assert.isTrue(statsLive.running);
        assert.equal(statsLive.activeLeases, 2);
        assert.equal(statsLive.routedSessions, 2);

        const firstMessage = Effect.fnUntraced(function* (
          runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
        ) {
          const first = yield* Deferred.make<string>();
          yield* runtime.handleSessionUpdate(({ update }) =>
            update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
              ? Deferred.succeed(first, update.content.text).pipe(Effect.asVoid)
              : Effect.void,
          );
          return first;
        });
        const firstA = yield* firstMessage(runtimeA);
        const firstB = yield* firstMessage(runtimeB);

        const [resA, resB] = yield* Effect.all(
          [
            runtimeA.prompt({ prompt: [{ type: "text", text: "ALPHA" }] }),
            runtimeB.prompt({ prompt: [{ type: "text", text: "BETA" }] }),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(resA.stopReason, "end_turn");
        assert.equal(resB.stopReason, "end_turn");

        const [deltaA, deltaB] = yield* Effect.all([
          Deferred.await(firstA),
          Deferred.await(firstB),
        ]);
        assert.equal(deltaA, `${startedA.sessionId}:ALPHA:init=1:auth=1`);
        assert.equal(deltaB, `${startedB.sessionId}:BETA:init=1:auth=1`);

        // Closing one session keeps the shared daemon running for the remaining session
        yield* Scope.close(scopeA, Exit.void);
        const statsAfterOneClose = yield* pool.stats;
        assert.isTrue(statsAfterOneClose.running);
        assert.equal(statsAfterOneClose.activeLeases, 1);

        // Closing the final session cleanly retires the shared daemon
        yield* Scope.close(scopeB, Exit.void);
        const statsAfterAllClosed = yield* pool.stats;
        assert.isFalse(statsAfterAllClosed.running);
        assert.equal(statsAfterAllClosed.activeLeases, 0);
      }),
    ),
  );

  it.effect(
    "isolates daemons by workspace topology poolKey and adopts a prewarmed spare daemon once for scratch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const pool = yield* makeAcpSharedProcessPool({
            idleGraceMs: 30_000,
            maxUnleasedDaemons: 2,
          });
          const spawn = {
            command: process.execPath,
            args: ["-e", INLINE_MULTI_SESSION_ACP_AGENT],
            shell: false as const,
          };

          const keySingle = buildAcpWorkspacePoolKey("/tmp/proj-a");
          const keyMulti = buildAcpWorkspacePoolKey("/tmp/proj-a", [
            "/tmp/docs-2",
            "/tmp/docs-1",
            "/tmp/proj-a",
          ]);
          const keyMultiReordered = buildAcpWorkspacePoolKey("/tmp/proj-a", [
            "/tmp/docs-1",
            "/tmp/docs-2",
          ]);
          assert.notEqual(keySingle, keyMulti);
          assert.equal(keyMulti, keyMultiReordered);

          // Prewarm project A (single root) and one spare daemon for scratch
          const warmedProject = yield* pool.prewarm({ spawn, poolKey: keySingle });
          const warmedProjectDup = yield* pool.prewarm({ spawn, poolKey: keySingle });
          const warmedSpare = yield* pool.prewarm({ spawn, isSpare: true });
          assert.isTrue(warmedProject);
          assert.isFalse(warmedProjectDup);
          assert.isTrue(warmedSpare);
          assert.isTrue(pool.hasWarmDaemon(keySingle));
          assert.isTrue(pool.hasWarmDaemon("__missing__", { includeSpare: true }));

          const scopeProj1 = yield* Scope.make();
          const scopeProj2 = yield* Scope.make();
          const scopeMulti = yield* Scope.make();
          const scopeScratch1 = yield* Scope.make();
          const scopeScratch2 = yield* Scope.make();

          const leaseProj1 = yield* pool
            .lease({ spawn, poolKey: keySingle })
            .pipe(Effect.provideService(Scope.Scope, scopeProj1));
          const leaseProj2 = yield* pool
            .lease({ spawn, poolKey: keySingle })
            .pipe(Effect.provideService(Scope.Scope, scopeProj2));
          assert.equal(leaseProj1.pid, leaseProj2.pid);
          assert.isFalse(leaseProj1.adoptedSpare);

          // Multi-folder topology gets an isolated daemon PID so extraRoots never leak across sessions
          const leaseMulti = yield* pool
            .lease({ spawn, poolKey: keyMulti })
            .pipe(Effect.provideService(Scope.Scope, scopeMulti));
          assert.notEqual(leaseMulti.pid, leaseProj1.pid);

          // First scratch folder adopts the prewarmed spare daemon instantaneously
          const leaseScratch1 = yield* pool
            .lease({
              spawn,
              poolKey: buildAcpWorkspacePoolKey("/tmp/.t3/scratch/s1"),
              allowAdoptSpare: true,
            })
            .pipe(Effect.provideService(Scope.Scope, scopeScratch1));
          assert.isTrue(leaseScratch1.adoptedSpare);
          assert.notEqual(leaseScratch1.pid, leaseProj1.pid);
          assert.notEqual(leaseScratch1.pid, leaseMulti.pid);

          // Second distinct scratch folder does NOT reuse scratch 1's daemon
          const leaseScratch2 = yield* pool
            .lease({
              spawn,
              poolKey: buildAcpWorkspacePoolKey("/tmp/.t3/scratch/s2"),
              allowAdoptSpare: true,
            })
            .pipe(Effect.provideService(Scope.Scope, scopeScratch2));
          assert.isFalse(leaseScratch2.adoptedSpare);
          assert.notEqual(leaseScratch2.pid, leaseScratch1.pid);

          yield* Scope.close(scopeProj1, Exit.void);
          yield* Scope.close(scopeProj2, Exit.void);
          yield* Scope.close(scopeMulti, Exit.void);
          yield* Scope.close(scopeScratch1, Exit.void);
          yield* Scope.close(scopeScratch2, Exit.void);
        }),
      ),
  );
});
