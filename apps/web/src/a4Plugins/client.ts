import {
  EnvironmentRegistry,
  EnvironmentSupervisor,
  type PreparedHttpAuthorization,
} from "@t3tools/client-runtime/connection";
import { environmentEndpointUrl } from "@t3tools/client-runtime/environment";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { mSource, msg } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type {
  A4ActivePluginPanelInfo,
  A4ApiResult,
  A4FolderInspectionResponse,
  A4InstallMutationResponse,
  A4OverviewMutationResponse,
  A4PluginPanelBundleResponse,
  A4PluginRpcResponse,
  A4PluginsOverviewResponse,
} from "./types";
import { syncA4PanelsFromOverview } from "../a4Ui/panelRegistryStore";

export interface A4HttpRequestOptions {
  readonly environmentId: EnvironmentId;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly body?: unknown;
}

function formatErrorBody(payload: unknown, fallbackStatus: number): string {
  if (payload !== null && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (typeof record.message === "string" && record.message.trim().length > 0) {
      return record.message;
    }
    if (typeof record.reason === "string" && record.reason.trim().length > 0) {
      return record.reason;
    }
    if (typeof record.error === "string" && record.error.trim().length > 0) {
      return record.error;
    }
  }
  return mSource(msg`Request failed (${{ status: fallbackStatus }})`);
}

const buildAuthHeaders = Effect.fn("a4Plugins.client.buildAuthHeaders")(function* (
  authorization: PreparedHttpAuthorization | null,
  method: "GET" | "POST",
  url: string,
): Effect.fn.Return<Result.Result<Readonly<Record<string, string>>, string>, never, never> {
  if (authorization === null) {
    return Result.succeed({});
  }
  if (authorization._tag === "Bearer") {
    return Result.succeed({ authorization: `Bearer ${authorization.token}` });
  }
  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  if (Option.isNone(signer)) {
    return Result.fail(
      mSource(msg("Relay DPoP authorization is unavailable for this environment.")),
    );
  }
  const proof = yield* signer.value
    .createProof({
      method,
      url,
      accessToken: authorization.accessToken,
    })
    .pipe(Effect.option);
  if (Option.isNone(proof)) {
    return Result.fail(mSource(msg("Failed to create DPoP request proof.")));
  }
  return Result.succeed({
    authorization: `DPoP ${authorization.accessToken}`,
    dpop: proof.value,
  });
});

export function resolveA4RequestUrl(httpBaseUrl: string, pathAndQuery: string): string {
  const queryIndex = pathAndQuery.indexOf("?");
  const pathname = queryIndex >= 0 ? pathAndQuery.slice(0, queryIndex) : pathAndQuery;
  const search = queryIndex >= 0 ? pathAndQuery.slice(queryIndex) : "";
  const url = new URL(environmentEndpointUrl(httpBaseUrl, pathname));
  url.search = search;
  return url.toString();
}

const executeEnvironmentA4Request = Effect.fn("a4Plugins.client.executeRequest")(function* <T>(
  input: A4HttpRequestOptions,
): Effect.fn.Return<
  A4ApiResult<T>,
  never,
  EnvironmentRegistry.EnvironmentRegistry | HttpClient.HttpClient
> {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const httpClient = yield* HttpClient.HttpClient;
  const preparedResult = yield* registry
    .run(
      input.environmentId,
      Effect.flatMap(EnvironmentSupervisor.EnvironmentSupervisor, (supervisor) =>
        SubscriptionRef.get(supervisor.prepared),
      ),
    )
    .pipe(Effect.option);

  if (Option.isNone(preparedResult) || Option.isNone(preparedResult.value)) {
    return { ok: false, error: mSource(msg("The selected environment is not connected.")) };
  }

  const prepared = preparedResult.value.value;
  const requestUrl = resolveA4RequestUrl(prepared.httpBaseUrl, input.path);
  const authHeadersResult = yield* buildAuthHeaders(
    prepared.httpAuthorization,
    input.method,
    requestUrl,
  );
  if (Result.isFailure(authHeadersResult)) {
    return { ok: false, error: authHeadersResult.failure };
  }

  const baseRequest = HttpClientRequest.make(input.method)(requestUrl).pipe(
    HttpClientRequest.setHeaders(authHeadersResult.success),
  );
  const requestResult =
    input.body === undefined
      ? Result.succeed(baseRequest)
      : yield* HttpClientRequest.bodyJson(baseRequest, input.body).pipe(Effect.result);
  if (Result.isFailure(requestResult)) {
    return { ok: false, error: mSource(msg("Failed to encode request payload.")) };
  }

  const sendEffect = httpClient.execute(requestResult.success);
  const scopedSend =
    prepared.httpAuthorization === null
      ? sendEffect.pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { credentials: "include" }),
        )
      : sendEffect;

  const responseResult = yield* scopedSend.pipe(Effect.result);
  if (Result.isFailure(responseResult)) {
    const err = responseResult.failure;
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const response = responseResult.success;
  const payload = yield* response.json.pipe(Effect.orElseSucceed(() => null));
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, error: formatErrorBody(payload, response.status) };
  }
  if (payload === null || typeof payload !== "object") {
    return { ok: false, error: mSource(msg("Server returned an unexpected non-JSON response.")) };
  }
  return { ok: true, data: payload as T };
});

export async function runA4Request<T>(input: A4HttpRequestOptions): Promise<A4ApiResult<T>> {
  const effect = AtomRegistry.getResult(appAtomRegistry, connectionAtomRuntime).pipe(
    Effect.flatMap((context) => Effect.provide(executeEnvironmentA4Request<T>(input), context)),
    Effect.orElseSucceed((): A4ApiResult<T> => ({
      ok: false,
      error: mSource(msg("Environment connection runtime is not ready.")),
    })),
  );
  return await Effect.runPromise(effect);
}

export async function fetchA4PluginsOverview(
  environmentId: EnvironmentId,
  options?: { readonly forceRefresh?: boolean },
): Promise<A4ApiResult<A4PluginsOverviewResponse>> {
  const query = options?.forceRefresh ? "?refresh=1" : "";
  const res = await runA4Request<A4PluginsOverviewResponse>({
    environmentId,
    method: "GET",
    path: `/api/a4/plugins/overview${query}`,
  });
  if (res.ok) {
    syncA4PanelsFromOverview(environmentId, res.data.activePanels);
  }
  return res;
}

export async function installA4Plugin(
  environmentId: EnvironmentId,
  payload: {
    readonly catalogId?: string;
    readonly localPath?: string;
    readonly mode?: "managed" | "link";
    readonly downloadUrl?: string;
    readonly sha256?: string;
    readonly approvedPermissions: boolean;
  },
): Promise<A4ApiResult<A4InstallMutationResponse>> {
  const res = await runA4Request<A4InstallMutationResponse>({
    environmentId,
    method: "POST",
    path: "/api/a4/plugins/install",
    body: payload,
  });
  if (res.ok) {
    syncA4PanelsFromOverview(environmentId, res.data.overview.activePanels);
  }
  return res;
}

export async function toggleA4Plugin(
  environmentId: EnvironmentId,
  payload: { readonly pluginId: string; readonly enabled: boolean },
): Promise<A4ApiResult<A4OverviewMutationResponse>> {
  const res = await runA4Request<A4OverviewMutationResponse>({
    environmentId,
    method: "POST",
    path: "/api/a4/plugins/toggle",
    body: payload,
  });
  if (res.ok) {
    syncA4PanelsFromOverview(environmentId, res.data.overview.activePanels);
  }
  return res;
}

export function updateA4PluginConfig(
  environmentId: EnvironmentId,
  payload: { readonly pluginId: string; readonly config: Readonly<Record<string, unknown>> },
): Promise<A4ApiResult<A4OverviewMutationResponse>> {
  return runA4Request<A4OverviewMutationResponse>({
    environmentId,
    method: "POST",
    path: "/api/a4/plugins/config",
    body: payload,
  });
}

export function updateA4Plugin(
  environmentId: EnvironmentId,
  payload: {
    readonly pluginId: string;
    readonly approveEscalation?: boolean;
    readonly dismissPending?: boolean;
  },
): Promise<A4ApiResult<A4InstallMutationResponse | A4OverviewMutationResponse>> {
  return runA4Request<A4InstallMutationResponse | A4OverviewMutationResponse>({
    environmentId,
    method: "POST",
    path: "/api/a4/plugins/update",
    body: payload,
  });
}

export async function uninstallA4Plugin(
  environmentId: EnvironmentId,
  payload: { readonly pluginId: string; readonly deleteData?: boolean },
): Promise<A4ApiResult<A4OverviewMutationResponse>> {
  const res = await runA4Request<A4OverviewMutationResponse>({
    environmentId,
    method: "POST",
    path: "/api/a4/plugins/uninstall",
    body: payload,
  });
  if (res.ok) {
    syncA4PanelsFromOverview(environmentId, res.data.overview.activePanels);
  }
  return res;
}

export function inspectA4PluginFolder(
  environmentId: EnvironmentId,
  payload: { readonly path: string; readonly openInFinder?: boolean },
): Promise<A4ApiResult<A4FolderInspectionResponse>> {
  return runA4Request<A4FolderInspectionResponse>({
    environmentId,
    method: "POST",
    path: "/api/a4/plugins/inspect-folder",
    body: payload,
  });
}

export async function reloadA4Plugins(
  environmentId: EnvironmentId,
): Promise<A4ApiResult<A4OverviewMutationResponse>> {
  const res = await runA4Request<A4OverviewMutationResponse>({
    environmentId,
    method: "POST",
    path: "/api/a4/plugins/reload",
    body: {},
  });
  if (res.ok) {
    syncA4PanelsFromOverview(environmentId, res.data.overview.activePanels);
  }
  return res;
}

export function fetchA4ActivePanels(
  environmentId: EnvironmentId,
): Promise<A4ApiResult<{ readonly panels: ReadonlyArray<A4ActivePluginPanelInfo> }>> {
  return runA4Request<{ readonly panels: ReadonlyArray<A4ActivePluginPanelInfo> }>({
    environmentId,
    method: "GET",
    path: "/api/a4/plugins/panels",
  });
}

export function fetchA4PanelBundle(
  environmentId: EnvironmentId,
  pluginId: string,
  panelId: string,
): Promise<A4ApiResult<A4PluginPanelBundleResponse>> {
  const query = `?pluginId=${encodeURIComponent(pluginId)}&panelId=${encodeURIComponent(panelId)}`;
  return runA4Request<A4PluginPanelBundleResponse>({
    environmentId,
    method: "GET",
    path: `/api/a4/plugins/panel-bundle${query}`,
  });
}

export function invokeA4PluginRpc<TResult = unknown>(
  environmentId: EnvironmentId,
  payload: {
    readonly pluginId: string;
    readonly method: string;
    readonly params?: Readonly<Record<string, unknown>>;
    readonly threadId?: string;
  },
): Promise<A4ApiResult<A4PluginRpcResponse<TResult>>> {
  return runA4Request<A4PluginRpcResponse<TResult>>({
    environmentId,
    method: "POST",
    path: "/api/a4/plugins/rpc",
    body: payload,
  });
}

const PREWARM_COOLDOWN_MS = 45_000;
const recentPrewarmByKey = new Map<string, number>();

export function triggerA4AntigravityTypingPrewarm(
  environmentId: EnvironmentId,
  payload: {
    readonly instanceId: string;
    readonly threadId?: string;
    readonly projectId?: string;
    readonly scratch?: boolean;
  },
): void {
  const targetKey = `${environmentId}|${payload.instanceId}|${
    payload.scratch === true ? "scratch" : `${payload.threadId ?? ""}:${payload.projectId ?? ""}`
  }`;
  const now = Date.now();
  const previous = recentPrewarmByKey.get(targetKey);
  if (previous !== undefined && now - previous < PREWARM_COOLDOWN_MS) {
    return;
  }
  recentPrewarmByKey.set(targetKey, now);
  if (recentPrewarmByKey.size > 64) {
    for (const [key, timestamp] of recentPrewarmByKey) {
      if (now - timestamp >= PREWARM_COOLDOWN_MS) {
        recentPrewarmByKey.delete(key);
      }
    }
  }
  void runA4Request<{ readonly ok: boolean; readonly scheduled: boolean }>({
    environmentId,
    method: "POST",
    path: "/api/a4/acp/prewarm",
    body: payload,
  }).catch(() => undefined);
}
