// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AuthOrchestrationReadScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import { afterEach, describe, expect, vi } from "vite-plus/test";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as A4PluginsHttp from "./A4PluginsHttp.ts";
import { createA4PluginManager } from "./PluginManager.ts";
import { createA4StoreInstaller } from "./StoreInstaller.ts";

const tempDirs: Array<string> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  }
});

async function writeSamplePlugin(dir: string, manifest: Record<string, unknown>): Promise<void> {
  await NodeFSP.mkdir(dir, { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(dir, "manifest.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  await NodeFSP.writeFile(
    NodePath.join(dir, "index.mjs"),
    `export default {
  setup(ctx) {
    ctx.harness.transformAcpInstructions(async (input) => input);
  }
};
`,
    "utf8",
  );
}

describe("A4PluginsHttp", () => {
  it.live("enforces authentication and scopes, and serves the full plugin lifecycle", () =>
    Effect.gen(function* () {
      const a4RootDir = yield* Effect.promise(() => makeTempDir("a4-http-root-"));
      const homeDir = yield* Effect.promise(() => makeTempDir("a4-http-home-"));
      const v1Dir = yield* Effect.promise(() => makeTempDir("a4-http-plugin-v1-"));
      const v2Dir = yield* Effect.promise(() => makeTempDir("a4-http-plugin-v2-"));
      const inspectableDir = NodePath.join(homeDir, "inspect-me");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(inspectableDir, "sub"), { recursive: true });
        await NodeFSP.writeFile(NodePath.join(inspectableDir, "hello.txt"), "hi", "utf8");
        await writeSamplePlugin(v1Dir, {
          schema: 1,
          id: "http-demo",
          name: "HTTP Demo Plugin",
          version: "1.0.0",
          description: "Plugin used in HTTP lifecycle tests",
          entry: "./index.mjs",
          capabilities: { "harness.acp.instructions": "^1.0" },
          permissions: { fs: [], network: [], subprocess: [], secrets: [] },
          configSchema: {
            type: "object",
            properties: {
              enabled: { type: "boolean", default: true },
              mode: { type: "string", enum: ["fast", "deep"], default: "fast" },
              limit: { type: "number", minimum: 1, maximum: 100 },
            },
          },
        });
        await writeSamplePlugin(v2Dir, {
          schema: 1,
          id: "http-demo",
          name: "HTTP Demo Plugin",
          version: "2.0.0",
          description: "Escalated permissions v2",
          entry: "./index.mjs",
          capabilities: { "harness.acp.instructions": "^1.0" },
          permissions: {
            fs: [],
            network: ["api.example.com"],
            subprocess: [],
            secrets: [],
          },
        });
      });

      const openSpy = vi.fn(async (_path: string) => {});
      const installer = createA4StoreInstaller({
        a4RootDir,
        homeDir,
        openOsFolderImpl: openSpy,
      });
      const manager = createA4PluginManager({
        homeDir,
        enableNodePermissionFlag: false,
      });
      yield* Effect.addFinalizer(() => Effect.promise(() => manager.dispose()));

      const authService = yield* EnvironmentAuth.EnvironmentAuth;

      const adminSession = yield* authService.issueSession({
        scopes: [AuthOrchestrationReadScope, AuthSettingsWriteScope],
        subject: "test-admin",
      });
      const readOnlySession = yield* authService.issueSession({
        scopes: [AuthOrchestrationReadScope],
        subject: "test-readonly",
      });

      const webHandler = HttpRouter.toWebHandler(
        A4PluginsHttp.makeLayer({ installer, manager }).pipe(
          Layer.provideMerge(Layer.succeed(EnvironmentAuth.EnvironmentAuth, authService)),
          Layer.provideMerge(
            HttpPlatform.layer.pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              Layer.provideMerge(Etag.layerWeak),
            ),
          ),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => webHandler.dispose()));

      const call = (
        method: "GET" | "POST",
        path: string,
        token?: string,
        body?: unknown,
      ): Promise<Response> =>
        webHandler.handler(
          new Request(`http://127.0.0.1${path}`, {
            method,
            headers: {
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
          Context.empty(),
        );

      // 1. Unauthenticated requests rejected with 401.
      const unauthOverview = yield* Effect.promise(() => call("GET", "/api/a4/plugins/overview"));
      expect(unauthOverview.status).toBe(401);

      const unauthInstall = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/install", undefined, { localPath: v1Dir }),
      );
      expect(unauthInstall.status).toBe(401);

      // 2. Read-only token can read overview (200) but cannot mutate (403).
      const roOverview = yield* Effect.promise(() =>
        call("GET", "/api/a4/plugins/overview", readOnlySession.token),
      );
      expect(roOverview.status).toBe(200);
      const roBody = (yield* Effect.promise(() => roOverview.json())) as {
        installed: Array<unknown>;
        marketplace: Array<{ id: string }>;
      };
      expect(roBody.installed).toEqual([]);
      expect(roBody.marketplace.some((m) => m.id === "antigravity-native-rewind")).toBe(true);

      const roToggle = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/toggle", readOnlySession.token, {
          pluginId: "http-demo",
          enabled: false,
        }),
      );
      expect(roToggle.status).toBe(403);

      const roOpenFinder = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/inspect-folder", readOnlySession.token, {
          path: inspectableDir,
          openInFinder: true,
        }),
      );
      expect(roOpenFinder.status).toBe(403);

      // 3. Admin installs local plugin.
      const installRes = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/install", adminSession.token, {
          localPath: v1Dir,
          mode: "managed",
          approvedPermissions: true,
        }),
      );
      expect(installRes.status).toBe(200);
      const installJson = (yield* Effect.promise(() => installRes.json())) as {
        result: { status: string; pluginId: string };
        overview: {
          installed: Array<{ id: string; enabled: boolean; loaded: boolean }>;
          health: { loadedCount: number };
        };
      };
      expect(installJson.result.status).toBe("installed");
      expect(installJson.overview.health.loadedCount).toBe(1);
      expect(installJson.overview.installed[0]).toMatchObject({
        id: "http-demo",
        enabled: true,
        loaded: true,
      });

      // 4. Config validation rejects invalid types and persists valid config.
      const badConfigRes = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/config", adminSession.token, {
          pluginId: "http-demo",
          config: { mode: "invalid-enum" },
        }),
      );
      expect(badConfigRes.status).toBe(400);

      const goodConfigRes = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/config", adminSession.token, {
          pluginId: "http-demo",
          config: { enabled: false, mode: "deep", limit: 42 },
        }),
      );
      expect(goodConfigRes.status).toBe(200);
      const goodConfigJson = (yield* Effect.promise(() => goodConfigRes.json())) as {
        config: Record<string, unknown>;
      };
      expect(goodConfigJson.config).toEqual({ enabled: false, mode: "deep", limit: 42 });

      // 5. Toggle disables then re-enables.
      const disableRes = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/toggle", adminSession.token, {
          pluginId: "http-demo",
          enabled: false,
        }),
      );
      expect(disableRes.status).toBe(200);
      const disableJson = (yield* Effect.promise(() => disableRes.json())) as {
        overview: {
          installed: Array<{ id: string; enabled: boolean; loaded: boolean }>;
          health: { loadedCount: number };
        };
      };
      expect(disableJson.overview.health.loadedCount).toBe(0);
      expect(disableJson.overview.installed[0]).toMatchObject({
        id: "http-demo",
        enabled: false,
        loaded: false,
      });

      const enableRes = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/toggle", adminSession.token, {
          pluginId: "http-demo",
          enabled: true,
        }),
      );
      expect(enableRes.status).toBe(200);

      // 6. Escalated update suspends until approved.
      const updateRes = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/update", adminSession.token, {
          pluginId: "http-demo",
          localPath: v2Dir,
        }),
      );
      expect(updateRes.status).toBe(200);
      const updateJson = (yield* Effect.promise(() => updateRes.json())) as {
        result: { status: string };
        overview: { installed: Array<{ version: string; pendingUpdate?: { version: string } }> };
      };
      expect(updateJson.result.status).toBe("pending_escalation");
      expect(updateJson.overview.installed[0]?.version).toBe("1.0.0");
      expect(updateJson.overview.installed[0]?.pendingUpdate?.version).toBe("2.0.0");

      const approveRes = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/update", adminSession.token, {
          pluginId: "http-demo",
          approveEscalation: true,
        }),
      );
      expect(approveRes.status).toBe(200);
      const approveJson = (yield* Effect.promise(() => approveRes.json())) as {
        result: { status: string; version: string };
        overview: { installed: Array<{ version: string; pendingUpdate?: unknown }> };
      };
      expect(approveJson.result.status).toBe("installed");
      expect(approveJson.overview.installed[0]?.version).toBe("2.0.0");
      expect(approveJson.overview.installed[0]?.pendingUpdate).toBeUndefined();

      // 7. Folder inspection + OS open + forbidden path rejection.
      const forbiddenRes = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/inspect-folder", adminSession.token, {
          path: "~/.ssh",
        }),
      );
      expect(forbiddenRes.status).toBe(403);

      const inspectRes = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/inspect-folder", adminSession.token, {
          path: inspectableDir,
          openInFinder: true,
        }),
      );
      expect(inspectRes.status).toBe(200);
      const inspectJson = (yield* Effect.promise(() => inspectRes.json())) as {
        inspection: { exists: boolean; entries: Array<{ name: string; kind: string }> };
        openedInOs: boolean;
      };
      expect(inspectJson.inspection.exists).toBe(true);
      expect(inspectJson.inspection.entries).toEqual([
        { name: "sub", kind: "dir" },
        { name: "hello.txt", kind: "file" },
      ]);
      expect(inspectJson.openedInOs).toBe(true);
      expect(openSpy).toHaveBeenCalledTimes(1);

      // 8. Reload & Uninstall.
      const reloadRes = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/reload", adminSession.token),
      );
      expect(reloadRes.status).toBe(200);

      const uninstallRes = yield* Effect.promise(() =>
        call("POST", "/api/a4/plugins/uninstall", adminSession.token, {
          pluginId: "http-demo",
          deleteData: true,
        }),
      );
      expect(uninstallRes.status).toBe(200);
      const uninstallJson = (yield* Effect.promise(() => uninstallRes.json())) as {
        overview: { installed: Array<unknown>; health: { loadedCount: number } };
      };
      expect(uninstallJson.overview.installed).toEqual([]);
      expect(uninstallJson.overview.health.loadedCount).toBe(0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(SqlitePersistence.layerMemory),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerEnvironment.layerIdentity),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-a4-http-test-" })),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.live(
    "captures ProjectionStoreV2 and ServerConfig provided via Layer.provide for POST /api/a4/plugins/rpc",
    () =>
      Effect.gen(function* () {
        const a4RootDir = yield* Effect.promise(() => makeTempDir("a4-rpc-root-"));
        const homeDir = yield* Effect.promise(() => makeTempDir("a4-rpc-home-"));
        const pluginDir = yield* Effect.promise(() => makeTempDir("a4-rpc-plugin-"));

        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(
            NodePath.join(pluginDir, "manifest.json"),
            JSON.stringify(
              {
                schema: 1,
                id: "rpc-projection-probe",
                name: "RPC Projection Probe",
                version: "1.0.0",
                description: "Verifies threadSnapshot injection over HTTP RPC",
                entry: "./index.mjs",
                capabilities: { "orchestration.thread.read": "^1.0" },
                permissions: { fs: [], network: [], subprocess: [], secrets: [] },
              },
              null,
              2,
            ),
            "utf8",
          );
          await NodeFSP.writeFile(
            NodePath.join(pluginDir, "index.mjs"),
            `export default {
  setup(ctx) {
    ctx.rpc.handle("echoThread", async (_params, rpcCtx) => {
      if (!rpcCtx.threadSnapshot) {
        throw new Error("Thread projection snapshot is unavailable for this request.");
      }
      return {
        threadId: rpcCtx.threadSnapshot.threadId,
        messageCount: rpcCtx.threadSnapshot.messages.length,
      };
    });
  }
};
`,
            "utf8",
          );
        });

        const installer = createA4StoreInstaller({ a4RootDir, homeDir });
        const manager = createA4PluginManager({
          homeDir,
          enableNodePermissionFlag: false,
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => manager.dispose()));

        yield* Effect.promise(async () => {
          await installer.installFromLocalCopy(pluginDir, {
            approvePermissions: true,
          });
          await manager.loadFromDirectory(installer.pluginsDir);
        });

        const authService = yield* EnvironmentAuth.EnvironmentAuth;
        const session = yield* authService.issueSession({
          scopes: [AuthOrchestrationReadScope],
          subject: "test-rpc-reader",
        });

        const now = DateTime.makeUnsafe("2026-12-13T08:00:00.000Z");
        const fakeProjectionStore = {
          getThreadProjection: (threadId: string) =>
            Effect.succeed({
              thread: {
                id: threadId,
                activeProviderThreadId: "pt-1",
              },
              providerThreads: [
                {
                  id: "pt-1",
                  appThreadId: threadId,
                  ownerNodeId: null,
                  driver: "antigravity",
                  nativeThreadRef: { nativeId: "native-1" },
                  lastRunOrdinal: 1,
                  updatedAt: now,
                },
              ],
              messages: [{ id: "m-1", role: "user", text: "Hello RPC!" }],
              providerTurns: [],
            } as unknown as OrchestrationV2ThreadProjection),
        } as unknown as ProjectionStoreV2.ProjectionStoreV2Shape;

        // Wire ProjectionStoreV2 strictly via Layer.provide (matching apps/server/src/server.ts)
        const webHandler = HttpRouter.toWebHandler(
          A4PluginsHttp.makeLayer({ installer, manager, homeDir }).pipe(
            Layer.provide(Layer.succeed(ProjectionStoreV2.ProjectionStoreV2, fakeProjectionStore)),
            Layer.provideMerge(Layer.succeed(EnvironmentAuth.EnvironmentAuth, authService)),
            Layer.provideMerge(
              HttpPlatform.layer.pipe(
                Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                Layer.provideMerge(Etag.layerWeak),
              ),
            ),
          ),
          { disableLogger: true },
        );
        yield* Effect.addFinalizer(() => Effect.promise(() => webHandler.dispose()));

        const response = yield* Effect.promise(() =>
          webHandler.handler(
            new Request("http://localhost/api/a4/plugins/rpc", {
              method: "POST",
              headers: {
                authorization: `Bearer ${session.token}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                pluginId: "rpc-projection-probe",
                method: "echoThread",
                threadId: "thread-live-1",
                params: {},
              }),
            }),
          ),
        );

        expect(response.status).toBe(200);
        const body = (yield* Effect.promise(() => response.json())) as {
          ok: boolean;
          result: { threadId: string; messageCount: number };
        };
        expect(body).toEqual({
          ok: true,
          result: { threadId: "thread-live-1", messageCount: 1 },
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          EnvironmentAuth.layer.pipe(
            Layer.provide(ManagedPolicy.layerTest()),
            Layer.provide(SqlitePersistence.layerMemory),
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ServerEnvironment.layerIdentity),
            Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-a4-rpc-test-" })),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      ),
  );
});
