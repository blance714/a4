// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import { prewarmAntigravityInstanceWorkspace } from "../provider/Drivers/AntigravityDriver.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { canonicalizeTargetPathSync } from "./PermissionGuard.ts";
import { getDefaultA4PluginManager } from "./PluginLoader.ts";
import { createA4PluginManager, type A4PluginManager } from "./PluginManager.ts";
import type {
  A4PluginPermissionsV2,
  A4RpcSessionDirs,
  A4ThreadReadSnapshot,
} from "./PluginTypes.ts";
import { createA4StoreInstaller, type A4StoreInstaller } from "./StoreInstaller.ts";

const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

export interface A4PluginsHttpOptions {
  readonly installer?: A4StoreInstaller;
  readonly manager?: A4PluginManager;
  readonly homeDir?: string;
}

function serializeThreadProjectionSnapshot(
  projection: OrchestrationV2ThreadProjection,
): A4ThreadReadSnapshot {
  return {
    threadId: projection.thread.id,
    activeProviderThreadId: projection.thread.activeProviderThreadId ?? null,
    providerThreads: projection.providerThreads.map((pt) => ({
      id: pt.id,
      appThreadId: pt.appThreadId ?? "",
      ownerNodeId: pt.ownerNodeId ?? null,
      driver: String(pt.driver),
      nativeSessionId: pt.nativeThreadRef?.nativeId ?? null,
      model: null,
      lastRunOrdinal: pt.lastRunOrdinal ?? null,
      updatedAtEpochMs: DateTime.toEpochMillis(pt.updatedAt),
    })),
    messages: projection.messages.map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
    })),
    providerTurns: projection.providerTurns.map((turn) => {
      const usage = turn.turnTokenUsage ?? turn.tokenUsage;
      return {
        id: turn.id,
        providerThreadId: turn.providerThreadId,
        ...(turn.model === undefined ? {} : { model: turn.model }),
        inputTokens:
          usage && "inputTokens" in usage && typeof usage.inputTokens === "number"
            ? usage.inputTokens
            : 0,
        cachedInputTokens:
          usage && "cachedInputTokens" in usage && typeof usage.cachedInputTokens === "number"
            ? usage.cachedInputTokens
            : 0,
        outputTokens:
          usage && "outputTokens" in usage && typeof usage.outputTokens === "number"
            ? usage.outputTokens
            : 0,
      };
    }),
  };
}

function resolveGrantedSessionDirs(
  permissions: A4PluginPermissionsV2,
  stateDir: string | undefined,
  homeDir: string,
): A4RpcSessionDirs {
  const grants = permissions.fs ?? [];
  const hasSessionGrant = (driver: string) =>
    grants.some(
      (g) => g.scope === `providerSessions:${driver}` || g.scope === "providerSessions:*",
    );

  const antigravityBrainDirs: string[] = [];
  if (hasSessionGrant("antigravity") && stateDir && stateDir.trim().length > 0) {
    const agyRoot = NodePath.join(stateDir.trim(), "providers", "antigravity");
    try {
      for (const entry of NodeFS.readdirSync(agyRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const brainDir = NodePath.join(agyRoot, entry.name, "antigravity-acp", "brain");
        if (NodeFS.existsSync(brainDir)) {
          antigravityBrainDirs.push(canonicalizeTargetPathSync(brainDir));
        }
      }
    } catch {
      // Directory may not exist yet.
    }
  }

  const claudeDirCandidate = NodePath.join(homeDir, ".claude", "projects");
  const claudeProjectsDir =
    hasSessionGrant("claude") && NodeFS.existsSync(claudeDirCandidate)
      ? canonicalizeTargetPathSync(claudeDirCandidate)
      : null;

  const codexDirCandidate = NodePath.join(homeDir, ".codex", "sessions");
  const codexSessionsDir =
    hasSessionGrant("codex") && NodeFS.existsSync(codexDirCandidate)
      ? canonicalizeTargetPathSync(codexDirCandidate)
      : null;

  return {
    antigravityBrainDirs,
    claudeProjectsDir,
    codexSessionsDir,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>) {
  return HttpServerResponse.jsonUnsafe(body, {
    status,
    headers: extraHeaders ? { ...NO_STORE_HEADERS, ...extraHeaders } : NO_STORE_HEADERS,
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const authenticateRequest = Effect.fn("a4Plugins.authenticateRequest")(function* (
  requiredScope: AuthEnvironmentScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
  const usesDpop = /^DPoP /i.test(request.headers.authorization ?? "");
  const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
    Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
      Effect.fail(
        jsonResponse(
          {
            error: "unauthorized",
            reason: EnvironmentAuth.serverAuthCredentialReason(error),
          },
          401,
          usesDpop ? { "www-authenticate": "DPoP" } : undefined,
        ),
      ),
    ),
    Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, () =>
      Effect.fail(jsonResponse({ error: "internal_error" }, 500)),
    ),
  );

  if (!session.scopes.includes(requiredScope)) {
    return yield* Effect.fail(jsonResponse({ error: "insufficient_scope", requiredScope }, 403));
  }

  return session;
});

const readJsonRecordBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const raw = yield* request.json.pipe(
    Effect.mapError(() =>
      jsonResponse({ error: "invalid_request", message: "Request body must be valid JSON" }, 400),
    ),
  );
  if (!isPlainRecord(raw)) {
    return yield* Effect.fail(
      jsonResponse(
        { error: "invalid_request", message: "Request body must be a JSON object" },
        400,
      ),
    );
  }
  return raw;
});

async function buildOverviewPayload(
  installer: A4StoreInstaller,
  manager: A4PluginManager,
  platform: NodeJS.Platform,
  options?: { readonly registryUrl?: string; readonly forceRefresh?: boolean },
) {
  const [installedSlots, catalog] = await Promise.all([
    installer.listInstalledSlots(),
    installer.getMarketplaceCatalog(options),
  ]);
  const snapshots = manager.getPluginSnapshots();
  const snapshotById = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot] as const));
  const installedById = new Map(installedSlots.map((slot) => [slot.id, slot] as const));

  const installed = installedSlots.map((slot) => {
    const runtime = snapshotById.get(slot.id);
    return {
      ...slot,
      loaded: runtime !== undefined,
      workerStatus:
        runtime?.workerStatus ?? (slot.enabled ? ("stopped" as const) : ("disabled" as const)),
      hooks: runtime?.hooks ?? [],
    };
  });

  const marketplace = catalog.map((entry) => {
    const existing = installedById.get(entry.id);
    return {
      ...entry,
      installed: existing !== undefined,
      ...(existing === undefined ? {} : { installedVersion: existing.version }),
      updateAvailable: existing !== undefined && existing.version !== entry.version,
      installable: entry.localSourcePath !== undefined || entry.downloadUrl !== undefined,
    };
  });

  return {
    a4RootDir: installer.a4RootDir,
    canOpenInOs: platform === "darwin" || platform === "linux" || platform === "win32",
    installed,
    marketplace,
    activePanels: manager.listActivePanels(),
    health: {
      loadedCount: snapshots.length,
      enabledCount: installedSlots.filter((slot) => slot.enabled).length,
      totalInstalled: installedSlots.length,
      degradedCount: snapshots.filter((snapshot) => snapshot.workerStatus === "degraded").length,
      plugins: snapshots,
    },
  };
}

function runActionEffect<A>(fn: () => Promise<A>) {
  return Effect.tryPromise({
    try: fn,
    catch: (error) => {
      const message = errorMessage(error);
      const status = /forbidden/i.test(message) ? 403 : 400;
      return jsonResponse({ error: "a4_plugin_error", message }, status);
    },
  });
}

export function makeLayer(options?: A4PluginsHttpOptions) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const layerConfigOpt = yield* Effect.serviceOption(ServerConfig);
      const layerProjectionStoreOpt = yield* Effect.serviceOption(
        ProjectionStoreV2.ProjectionStoreV2,
      );
      const layerProjectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
      const layerWorkspaceFoldersOpt = yield* Effect.serviceOption(
        WorkspaceFolders.WorkspaceFolders,
      );

      let fallbackInstaller: A4StoreInstaller | undefined;
      let fallbackManager: A4PluginManager | undefined;

      const getServices = () => {
        const installer = options?.installer ?? (fallbackInstaller ??= createA4StoreInstaller());
        const manager =
          options?.manager ??
          getDefaultA4PluginManager() ??
          (fallbackManager ??= createA4PluginManager());
        return { installer, manager };
      };

      const overviewRoute = HttpRouter.add(
        "GET",
        "/api/a4/plugins/overview",
        Effect.gen(function* () {
          yield* authenticateRequest(AuthOrchestrationReadScope);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
          const registryUrl = params.get("registryUrl") ?? undefined;
          const forceRefresh = params.get("refresh") === "1";
          const platform = yield* HostProcess.Platform;
          const { installer, manager } = getServices();
          const payload = yield* runActionEffect(() =>
            buildOverviewPayload(installer, manager, platform, {
              ...(registryUrl === undefined ? {} : { registryUrl }),
              forceRefresh,
            }),
          );
          return jsonResponse(payload);
        }).pipe(Effect.catch((response) => Effect.succeed(response))),
      );

      const installRoute = HttpRouter.add(
        "POST",
        "/api/a4/plugins/install",
        Effect.gen(function* () {
          yield* authenticateRequest(AuthSettingsWriteScope);
          const body = yield* readJsonRecordBody;
          if (body.approvedPermissions === false) {
            return jsonResponse(
              {
                error: "approval_required",
                message: "Permission approval is required to install.",
              },
              400,
            );
          }

          const catalogId = typeof body.catalogId === "string" ? body.catalogId.trim() : "";
          const localPath = typeof body.localPath === "string" ? body.localPath.trim() : "";
          const downloadUrl = typeof body.downloadUrl === "string" ? body.downloadUrl.trim() : "";
          const sha256 = typeof body.sha256 === "string" ? body.sha256.trim() : undefined;
          const registryUrl =
            typeof body.registryUrl === "string" ? body.registryUrl.trim() : undefined;
          const mode = body.mode === "link" ? "link" : "managed";
          const approvePermissions = true;

          if (!catalogId && !localPath && !downloadUrl) {
            return jsonResponse(
              {
                error: "invalid_request",
                message: "Provide catalogId, localPath, or downloadUrl.",
              },
              400,
            );
          }

          const platform = yield* HostProcess.Platform;
          const { installer, manager } = getServices();
          const data = yield* runActionEffect(async () => {
            const result = localPath
              ? mode === "link"
                ? await installer.linkLocalPlugin(localPath, { approvePermissions })
                : await installer.installFromLocalCopy(localPath, { approvePermissions })
              : downloadUrl
                ? await installer.installFromArchiveUrl(downloadUrl, {
                    ...(sha256 ? { expectedSha256: sha256 } : {}),
                    approvePermissions,
                  })
                : await installer.installFromCatalog(catalogId, {
                    ...(registryUrl ? { registryUrl } : {}),
                    approvePermissions,
                  });
            await manager.loadFromDirectory(installer.pluginsDir);
            const overview = await buildOverviewPayload(installer, manager, platform);
            return { result, overview };
          });
          return jsonResponse(data);
        }).pipe(Effect.catch((response) => Effect.succeed(response))),
      );

      const toggleRoute = HttpRouter.add(
        "POST",
        "/api/a4/plugins/toggle",
        Effect.gen(function* () {
          yield* authenticateRequest(AuthSettingsWriteScope);
          const body = yield* readJsonRecordBody;
          const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
          const enabled = typeof body.enabled === "boolean" ? body.enabled : undefined;
          if (!pluginId || enabled === undefined) {
            return jsonResponse(
              {
                error: "invalid_request",
                message: "pluginId (string) and enabled (boolean) required",
              },
              400,
            );
          }

          const platform = yield* HostProcess.Platform;
          const { installer, manager } = getServices();
          const data = yield* runActionEffect(async () => {
            await manager.loadFromDirectory(installer.pluginsDir);
            await manager.setPluginEnabled(pluginId, enabled);
            const overview = await buildOverviewPayload(installer, manager, platform);
            return { ok: true, overview };
          });
          return jsonResponse(data);
        }).pipe(Effect.catch((response) => Effect.succeed(response))),
      );

      const configRoute = HttpRouter.add(
        "POST",
        "/api/a4/plugins/config",
        Effect.gen(function* () {
          yield* authenticateRequest(AuthSettingsWriteScope);
          const body = yield* readJsonRecordBody;
          const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
          if (!pluginId || !isPlainRecord(body.config)) {
            return jsonResponse(
              {
                error: "invalid_request",
                message: "pluginId (string) and config (object) required",
              },
              400,
            );
          }
          const nextConfig = body.config;

          const platform = yield* HostProcess.Platform;
          const { installer, manager } = getServices();
          const data = yield* runActionEffect(async () => {
            const savedConfig = await manager.updatePluginConfig(pluginId, nextConfig);
            const overview = await buildOverviewPayload(installer, manager, platform);
            return { ok: true, config: savedConfig, overview };
          });
          return jsonResponse(data);
        }).pipe(Effect.catch((response) => Effect.succeed(response))),
      );

      const updateRoute = HttpRouter.add(
        "POST",
        "/api/a4/plugins/update",
        Effect.gen(function* () {
          yield* authenticateRequest(AuthSettingsWriteScope);
          const body = yield* readJsonRecordBody;
          const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
          if (!pluginId) {
            return jsonResponse({ error: "invalid_request", message: "pluginId is required" }, 400);
          }
          const approveEscalation = body.approveEscalation === true;
          const dismissPending = body.dismissPending === true;
          const localPath = typeof body.localPath === "string" ? body.localPath.trim() : undefined;
          const downloadUrl =
            typeof body.downloadUrl === "string" ? body.downloadUrl.trim() : undefined;
          const sha256 = typeof body.sha256 === "string" ? body.sha256.trim() : undefined;
          const registryUrl =
            typeof body.registryUrl === "string" ? body.registryUrl.trim() : undefined;

          const platform = yield* HostProcess.Platform;
          const { installer, manager } = getServices();
          const data = yield* runActionEffect(async () => {
            if (dismissPending) {
              const dismissed = await installer.dismissPendingUpdate(pluginId);
              const overview = await buildOverviewPayload(installer, manager, platform);
              return { dismissed, overview };
            }
            const result = await installer.updatePlugin(pluginId, {
              approveEscalation,
              ...(localPath ? { sourceDir: localPath } : {}),
              ...(downloadUrl ? { downloadUrl } : {}),
              ...(sha256 ? { expectedSha256: sha256 } : {}),
              ...(registryUrl ? { registryUrl } : {}),
            });
            await manager.loadFromDirectory(installer.pluginsDir);
            const overview = await buildOverviewPayload(installer, manager, platform);
            return { result, overview };
          });
          return jsonResponse(data);
        }).pipe(Effect.catch((response) => Effect.succeed(response))),
      );

      const uninstallRoute = HttpRouter.add(
        "POST",
        "/api/a4/plugins/uninstall",
        Effect.gen(function* () {
          yield* authenticateRequest(AuthSettingsWriteScope);
          const body = yield* readJsonRecordBody;
          const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
          if (!pluginId) {
            return jsonResponse({ error: "invalid_request", message: "pluginId is required" }, 400);
          }
          const deleteData = body.deleteData === true;

          const platform = yield* HostProcess.Platform;
          const { installer, manager } = getServices();
          const data = yield* runActionEffect(async () => {
            await installer.uninstallPlugin(pluginId, { deleteData });
            await manager.loadFromDirectory(installer.pluginsDir);
            const overview = await buildOverviewPayload(installer, manager, platform);
            return { ok: true, overview };
          });
          return jsonResponse(data);
        }).pipe(Effect.catch((response) => Effect.succeed(response))),
      );

      const inspectFolderRoute = HttpRouter.add(
        "POST",
        "/api/a4/plugins/inspect-folder",
        Effect.gen(function* () {
          const session = yield* authenticateRequest(AuthOrchestrationReadScope);
          const body = yield* readJsonRecordBody;
          const openInFinder = body.openInFinder === true;
          if (openInFinder && !session.scopes.includes(AuthSettingsWriteScope)) {
            return jsonResponse(
              { error: "insufficient_scope", requiredScope: AuthSettingsWriteScope },
              403,
            );
          }
          const targetPath = typeof body.path === "string" ? body.path.trim() : "";
          if (!targetPath) {
            return jsonResponse({ error: "invalid_request", message: "path is required" }, 400);
          }

          const { installer } = getServices();
          const data = yield* runActionEffect(async () => {
            const inspection = await installer.inspectScopedFolder(targetPath);
            let openedInOs = false;
            if (openInFinder && inspection.exists) {
              await installer.openFolderInOs(inspection.resolvedPath);
              openedInOs = true;
            }
            return { inspection, openedInOs };
          });
          return jsonResponse(data);
        }).pipe(Effect.catch((response) => Effect.succeed(response))),
      );

      const reloadRoute = HttpRouter.add(
        "POST",
        "/api/a4/plugins/reload",
        Effect.gen(function* () {
          yield* authenticateRequest(AuthSettingsWriteScope);
          const platform = yield* HostProcess.Platform;
          const { installer, manager } = getServices();
          const data = yield* runActionEffect(async () => {
            await manager.loadFromDirectory(installer.pluginsDir);
            const overview = await buildOverviewPayload(installer, manager, platform);
            return { ok: true, overview };
          });
          return jsonResponse(data);
        }).pipe(Effect.catch((response) => Effect.succeed(response))),
      );

      const panelsRoute = HttpRouter.add(
        "GET",
        "/api/a4/plugins/panels",
        Effect.gen(function* () {
          yield* authenticateRequest(AuthOrchestrationReadScope);
          const { manager } = getServices();
          return jsonResponse({ panels: manager.listActivePanels() });
        }).pipe(Effect.catch((response) => Effect.succeed(response))),
      );

      const panelBundleRoute = HttpRouter.add(
        "GET",
        "/api/a4/plugins/panel-bundle",
        Effect.gen(function* () {
          yield* authenticateRequest(AuthOrchestrationReadScope);
          const request = yield* HttpServerRequest.HttpServerRequest;
          const params = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
          const pluginId = params.get("pluginId")?.trim() ?? "";
          const panelId = params.get("panelId")?.trim() ?? "";
          if (!pluginId || !panelId) {
            return jsonResponse(
              {
                error: "invalid_request",
                message: "pluginId and panelId query parameters required",
              },
              400,
            );
          }
          const { manager } = getServices();
          const bundle = yield* runActionEffect(() => manager.readPanelBundle(pluginId, panelId));
          return jsonResponse(bundle);
        }).pipe(Effect.catch((response) => Effect.succeed(response))),
      );

      const pluginRpcRoute = HttpRouter.add(
        "POST",
        "/api/a4/plugins/rpc",
        Effect.gen(function* () {
          yield* authenticateRequest(AuthOrchestrationReadScope);
          const body = yield* readJsonRecordBody;
          const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
          const method = typeof body.method === "string" ? body.method.trim() : "";
          const params = isPlainRecord(body.params) ? body.params : {};
          const threadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
          if (!pluginId || !method) {
            return jsonResponse(
              { error: "invalid_request", message: "pluginId and method are required" },
              400,
            );
          }

          const reqConfigOpt = yield* Effect.serviceOption(ServerConfig);
          const reqProjectionStoreOpt = yield* Effect.serviceOption(
            ProjectionStoreV2.ProjectionStoreV2,
          );
          const configOpt = Option.orElse(layerConfigOpt, () => reqConfigOpt);
          const projectionStoreOpt = Option.orElse(
            layerProjectionStoreOpt,
            () => reqProjectionStoreOpt,
          );
          const stateDir = Option.isSome(configOpt) ? configOpt.value.stateDir : undefined;
          const homeDir = options?.homeDir ?? NodeOS.homedir();

          const { manager } = getServices();
          const loadedPlugin = manager.getLoadedPlugins().find((p) => p.manifest.id === pluginId);
          if (!loadedPlugin) {
            return jsonResponse(
              { error: "not_loaded", message: `Plugin "${pluginId}" is not loaded or enabled.` },
              404,
            );
          }

          let threadSnapshot: A4ThreadReadSnapshot | undefined;
          if (
            threadId.length > 0 &&
            loadedPlugin.manifest.capabilities["orchestration.thread.read"] !== undefined &&
            Option.isSome(projectionStoreOpt)
          ) {
            const projection = yield* projectionStoreOpt.value
              .getThreadProjection(ThreadId.make(threadId))
              .pipe(
                Effect.mapError((err) =>
                  err._tag === "ProjectionStoreThreadNotFoundError"
                    ? jsonResponse({ error: "not_found", message: "Thread not found" }, 404)
                    : jsonResponse({ error: "read_error", message: err.message }, 500),
                ),
              );
            threadSnapshot = serializeThreadProjectionSnapshot(projection);
          }

          const sessionDirs = resolveGrantedSessionDirs(
            loadedPlugin.manifest.permissions,
            stateDir,
            homeDir,
          );

          const result = yield* runActionEffect(() =>
            manager.invokePluginRpc({
              pluginId,
              method,
              params,
              ...(stateDir === undefined ? {} : { stateDir }),
              rpcContext: {
                ...(threadId.length > 0 ? { threadId } : {}),
                ...(threadSnapshot === undefined ? {} : { threadSnapshot }),
                sessionDirs,
              },
            }),
          );

          return jsonResponse({ ok: true, result });
        }).pipe(Effect.catch((response) => Effect.succeed(response))),
      );

      const acpPrewarmRoute = HttpRouter.add(
        "POST",
        "/api/a4/acp/prewarm",
        Effect.gen(function* () {
          yield* authenticateRequest(AuthOrchestrationOperateScope);
          const body = yield* readJsonRecordBody;
          const instanceId =
            typeof body.instanceId === "string" && body.instanceId.trim().length > 0
              ? body.instanceId.trim()
              : undefined;
          const threadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
          const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
          const scratch = body.scratch === true;

          if (scratch) {
            return jsonResponse({ ok: true, scheduled: false });
          }

          const reqConfigOpt = yield* Effect.serviceOption(ServerConfig);
          const configOpt = Option.orElse(layerConfigOpt, () => reqConfigOpt);

          const reqProjectionStoreOpt = yield* Effect.serviceOption(
            ProjectionStoreV2.ProjectionStoreV2,
          );
          const reqProjectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
          const reqWorkspaceFoldersOpt = yield* Effect.serviceOption(
            WorkspaceFolders.WorkspaceFolders,
          );
          const projectionStoreOpt = Option.orElse(
            layerProjectionStoreOpt,
            () => reqProjectionStoreOpt,
          );
          const projectStoreOpt = Option.orElse(layerProjectStoreOpt, () => reqProjectStoreOpt);
          const workspaceFoldersOpt = Option.orElse(
            layerWorkspaceFoldersOpt,
            () => reqWorkspaceFoldersOpt,
          );

          let resolvedProjectId: ProjectId | undefined =
            projectId.length > 0 ? ProjectId.make(projectId) : undefined;
          let resolvedWorktreePath: string | null = null;

          if (threadId.length > 0 && Option.isSome(projectionStoreOpt)) {
            const projectionOpt = yield* projectionStoreOpt.value
              .getThreadProjection(ThreadId.make(threadId))
              .pipe(Effect.option);
            if (Option.isSome(projectionOpt)) {
              resolvedProjectId = projectionOpt.value.thread.projectId;
              resolvedWorktreePath = projectionOpt.value.thread.worktreePath;
            }
          }

          if (resolvedProjectId === undefined || Option.isNone(projectStoreOpt)) {
            return jsonResponse({ ok: true, scheduled: false });
          }

          const projectOpt = yield* projectStoreOpt.value
            .get(resolvedProjectId)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isNone(projectOpt) || projectOpt.value.deletedAt !== null) {
            return jsonResponse({ ok: true, scheduled: false });
          }

          if (
            resolvedWorktreePath === null &&
            Option.isSome(configOpt) &&
            canonicalizeTargetPathSync(projectOpt.value.workspaceRoot) ===
              canonicalizeTargetPathSync(NodePath.resolve(configOpt.value.baseDir, "scratch"))
          ) {
            return jsonResponse({ ok: true, scheduled: false });
          }

          const cwd = resolvedWorktreePath ?? projectOpt.value.workspaceRoot;
          const workspace = Option.isSome(workspaceFoldersOpt)
            ? yield* workspaceFoldersOpt.value
                .forThread({
                  projectId: resolvedProjectId,
                  worktreePath: resolvedWorktreePath,
                })
                .pipe(Effect.orElseSucceed(() => undefined))
            : undefined;

          yield* prewarmAntigravityInstanceWorkspace(instanceId, {
            cwd,
            ...(workspace === undefined || workspace.extraRoots.length === 0
              ? {}
              : { extraRoots: workspace.extraRoots }),
          }).pipe(Effect.ignore, Effect.forkDetach);

          return jsonResponse({ ok: true, scheduled: true });
        }).pipe(Effect.catch((response) => Effect.succeed(response))),
      );

      return Layer.mergeAll(
        overviewRoute,
        installRoute,
        toggleRoute,
        configRoute,
        updateRoute,
        uninstallRoute,
        inspectFolderRoute,
        reloadRoute,
        panelsRoute,
        panelBundleRoute,
        pluginRpcRoute,
        acpPrewarmRoute,
      );
    }),
  );
}

export const layer = makeLayer();
