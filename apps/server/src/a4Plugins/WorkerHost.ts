// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- A4 plugin worker host manages Node worker_threads and unref'd hook deadline timers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Effect from "effect/Effect";

import type {
  A4AcpInstructionsInput,
  A4AcpInstructionsOutput,
  A4BeforeSpawnInput,
  A4BeforeSpawnPatch,
  A4CapabilityId,
  A4FetchInit,
  A4FetchResponse,
  A4ForkHeadInput,
  A4HarnessInstructionPatch,
  A4HarnessSessionRule,
  A4InvocationContext,
  A4JsonObject,
  A4McpCatalogPatch,
  A4McpCatalogRule,
  A4McpExecutionEvent,
  A4McpObserveDescriptor,
  A4McpOperationName,
  A4McpTextBlock,
  A4McpTextTransformDescriptor,
  A4McpTextView,
  A4McpToolRegistrationDescriptor,
  A4McpToolResult,
  A4MutationOutcome,
  A4PluginContributionsSnapshot,
  A4PluginLogger,
  A4PluginRpcInput,
  A4RewindByTimestampInput,
} from "./PluginTypes.ts";
import { A4_WORKER_BOOTSTRAP_SOURCE } from "./WorkerBootstrap.ts";

export interface A4WorkerHostCallbacks {
  readonly getConfig: () => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly storageGet: (key: string) => Promise<unknown> | unknown;
  readonly storageSet: (key: string, value: unknown) => Promise<void> | void;
  readonly storageDelete: (key: string) => Promise<void> | void;
  readonly workspaceRead: (
    relativePath: string,
    invocation?: A4InvocationContext,
  ) => Promise<string> | string;
  readonly workspaceWrite: (
    relativePath: string,
    content: string,
    invocation?: A4InvocationContext,
  ) => Promise<void> | void;
  readonly guardedFetch: (
    url: string,
    init?: A4FetchInit,
  ) => Promise<A4FetchResponse> | A4FetchResponse;
  readonly logger: A4PluginLogger;
}

export interface A4WorkerHostOptions {
  readonly pluginId: string;
  readonly entryPath: string;
  readonly grantedCapabilities: ReadonlyArray<string>;
  readonly initialReadRoots: ReadonlyArray<string>;
  readonly initialWriteRoots: ReadonlyArray<string>;
  readonly setupTimeoutMs?: number;
  readonly transformTimeoutMs?: number;
  readonly mutationTimeoutMs?: number;
  readonly maxConsecutiveFailures?: number;
  readonly maxOldGenerationSizeMb?: number;
  readonly enableNodePermissionFlag?: boolean;
  readonly callbacks?: Partial<A4WorkerHostCallbacks>;
}

export interface A4WorkerCallScope {
  readonly callReadRoots?: ReadonlyArray<string>;
  readonly callWriteRoots?: ReadonlyArray<string>;
}

export type A4McpOperationExecutor = (
  operation: A4McpOperationName,
  payload: A4JsonObject,
) => Promise<unknown>;

export interface A4RunMcpToolInput {
  readonly name: string;
  readonly input: A4JsonObject;
  readonly deadlineMs: number;
  readonly allowedOperations: ReadonlyArray<A4McpOperationName>;
  readonly signal?: AbortSignal;
  readonly onOperation: A4McpOperationExecutor;
}

export interface A4RunTransformModelTextInput {
  readonly handlerId: string;
  readonly view: A4McpTextView;
  readonly timeoutMs?: number;
}

export interface A4RunObserveExecutionInput {
  readonly handlerId: string;
  readonly event: A4McpExecutionEvent;
}

export interface A4PluginWorkerRegistrations {
  readonly rewindDrivers: ReadonlyArray<string>;
  readonly forkDrivers: ReadonlyArray<string>;
  readonly beforeSpawnDrivers: ReadonlyArray<string>;
  readonly hasAcpInstructionsHandler: boolean;
  readonly rpcMethods?: ReadonlyArray<string>;
  readonly contributions: A4PluginContributionsSnapshot;
}

export interface A4PluginWorkerHost {
  readonly pluginId: string;
  readonly start: () => Promise<A4PluginWorkerRegistrations>;
  readonly dispose: () => Promise<void>;
  readonly getRegistrations: () => A4PluginWorkerRegistrations;
  readonly hasDriverHandler: (capability: A4CapabilityId | string, driver?: string) => boolean;
  readonly isHookTripped: (capability: A4CapabilityId | string) => boolean;
  readonly getConsecutiveFailures: (capability: A4CapabilityId | string) => number;
  readonly runRewindByTimestamp: (
    input: A4RewindByTimestampInput,
    scope?: A4WorkerCallScope,
  ) => Promise<A4MutationOutcome>;
  readonly runForkHead: (
    input: A4ForkHeadInput,
    scope?: A4WorkerCallScope,
  ) => Promise<A4MutationOutcome>;
  readonly runBeforeSpawn: (
    input: A4BeforeSpawnInput,
    scope?: A4WorkerCallScope,
  ) => Promise<A4BeforeSpawnPatch | undefined>;
  readonly runTransformAcpInstructions: (
    input: A4AcpInstructionsInput,
    scope?: A4WorkerCallScope,
  ) => Promise<A4AcpInstructionsOutput>;
  readonly runPluginRpc: (input: A4PluginRpcInput, scope?: A4WorkerCallScope) => Promise<unknown>;
  readonly runMcpTool: (input: A4RunMcpToolInput) => Promise<A4McpToolResult>;
  readonly runTransformModelText: (
    input: A4RunTransformModelTextInput,
  ) => Promise<ReadonlyArray<A4McpTextBlock>>;
  readonly runObserveExecution: (input: A4RunObserveExecutionInput) => void;
}

interface RootAlias {
  readonly raw: string;
  readonly canonical: string;
}

type MutationStage = "none" | "commit_entering" | "committed";

interface PendingHookCall {
  readonly callId: number;
  readonly invocation: A4InvocationContext | undefined;
  mutationStage: MutationStage;
  stageOperationId: string | undefined;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

interface PendingTeardown {
  readonly callId: number;
  readonly resolve: () => void;
}

type WorkerLane = "primary" | "tool";

interface ActiveMcpInvocation {
  readonly allowedOperations: ReadonlySet<string>;
  readonly onOperation: A4McpOperationExecutor;
  readonly isAborted: () => boolean;
  readonly deadlineAtMs: number;
}

interface WorkerGeneration {
  readonly id: number;
  readonly lane: WorkerLane;
  readonly worker: NodeWorkerThreads.Worker;
  readonly sqliteReadRoots: ReadonlySet<string>;
  readonly sqliteWriteRoots: ReadonlySet<string>;
  readonly fsAllowedReadRoots: ReadonlyArray<string>;
  readonly fsAllowedWriteRoots: ReadonlyArray<string>;
  readonly pendingCalls: Map<number, PendingHookCall>;
  readonly activeMcpInvocations: Map<string, ActiveMcpInvocation>;
  readonly idleWaiters: Array<() => void>;
  pendingTeardown: PendingTeardown | undefined;
  inFlightCount: number;
  alive: boolean;
}

const DEFAULT_SETUP_TIMEOUT_MS = 3000;
const DEFAULT_TRANSFORM_TIMEOUT_MS = 3000;
const DEFAULT_MUTATION_TIMEOUT_MS = 15000;
const DEFAULT_TEXT_TRANSFORM_TIMEOUT_MS = 1500;
const TOOL_CANCEL_GRACE_MS = 500;
const MIN_TOOL_DEADLINE_MS = 1000;
const MAX_TOOL_DEADLINE_MS = 300_000;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 3;
const DEFAULT_MAX_OLD_GENERATION_SIZE_MB = 64;

const EMPTY_CONTRIBUTIONS: A4PluginContributionsSnapshot = {
  sessionDefaults: [],
  instructionPatches: [],
  catalogRules: [],
  catalogPatches: [],
  tools: [],
  textTransforms: [],
  observers: [],
};

const EMPTY_REGISTRATIONS: A4PluginWorkerRegistrations = {
  rewindDrivers: [],
  forkDrivers: [],
  beforeSpawnDrivers: [],
  hasAcpInstructionsHandler: false,
  rpcMethods: [],
  contributions: EMPTY_CONTRIBUTIONS,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function createAccessDeniedError(message: string): Error {
  return Object.assign(new Error(message), { code: "ERR_ACCESS_DENIED" });
}

function createTimeoutError(message: string): Error {
  return Object.assign(new Error(message), { code: "ERR_A4_HOOK_TIMEOUT" });
}

function isTimeoutError(error: unknown): boolean {
  return isPlainRecord(error) && error.code === "ERR_A4_HOOK_TIMEOUT";
}

export function canonicalizeFsPath(targetPath: string): string {
  let current = NodePath.resolve(targetPath);
  const tail: Array<string> = [];
  while (true) {
    try {
      const realAncestor = NodeFS.realpathSync(current);
      return tail.length === 0 ? realAncestor : NodePath.join(realAncestor, ...tail.toReversed());
    } catch (error) {
      const code = isPlainRecord(error) && typeof error.code === "string" ? error.code : undefined;
      if (code === "ENOENT") {
        const parent = NodePath.dirname(current);
        if (parent === current) {
          return NodePath.resolve(targetPath);
        }
        tail.push(NodePath.basename(current));
        current = parent;
        continue;
      }
      throw error;
    }
  }
}

function toRootAlias(targetPath: string): RootAlias {
  const raw = NodePath.resolve(targetPath);
  const canonical = canonicalizeFsPath(raw);
  return { raw, canonical };
}

function isInsideOrEqual(candidatePath: string, rootPath: string): boolean {
  const relative = NodePath.relative(rootPath, candidatePath);
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
}

export function isCanonicalPathCovered(
  candidateCanonicalPath: string,
  approvedCanonicalRoots: ReadonlyArray<string>,
): boolean {
  return approvedCanonicalRoots.some((root) => isInsideOrEqual(candidateCanonicalPath, root));
}

function normalizeHookKey(capability: string): string {
  switch (capability) {
    case "provider.rollback":
      return "provider.rewind.byTimestamp";
    case "provider.fork":
      return "provider.fork.head";
    case "process.beforeSpawn":
      return "provider.beforeSpawn";
    default:
      return capability;
  }
}

function isFetchInit(value: unknown): value is A4FetchInit {
  return isPlainRecord(value);
}

function parseContributions(raw: unknown): A4PluginContributionsSnapshot {
  if (!isPlainRecord(raw)) {
    return EMPTY_CONTRIBUTIONS;
  }
  const sessionDefaults = Array.isArray(raw.sessionDefaults)
    ? (raw.sessionDefaults.filter(
        (item): item is Record<string, unknown> =>
          isPlainRecord(item) && typeof item.id === "string" && isPlainRecord(item.skills),
      ) as unknown as ReadonlyArray<A4HarnessSessionRule>)
    : [];
  const instructionPatches = Array.isArray(raw.instructionPatches)
    ? (raw.instructionPatches.filter(
        (item): item is Record<string, unknown> =>
          isPlainRecord(item) &&
          typeof item.id === "string" &&
          typeof item.section === "string" &&
          typeof item.action === "string",
      ) as unknown as ReadonlyArray<A4HarnessInstructionPatch>)
    : [];
  const catalogRules = Array.isArray(raw.catalogRules)
    ? (raw.catalogRules.filter(
        (item): item is Record<string, unknown> =>
          isPlainRecord(item) &&
          typeof item.id === "string" &&
          typeof item.visibility === "string" &&
          (Array.isArray(item.match) || isPlainRecord(item.match)),
      ) as unknown as ReadonlyArray<A4McpCatalogRule>)
    : [];
  const catalogPatches = Array.isArray(raw.catalogPatches)
    ? (raw.catalogPatches.filter(
        (item): item is Record<string, unknown> =>
          isPlainRecord(item) &&
          typeof item.id === "string" &&
          (Array.isArray(item.match) || isPlainRecord(item.match)),
      ) as unknown as ReadonlyArray<A4McpCatalogPatch>)
    : [];
  const tools = Array.isArray(raw.tools)
    ? (raw.tools.filter(
        (item) =>
          isPlainRecord(item) &&
          typeof item.name === "string" &&
          typeof item.description === "string" &&
          isPlainRecord(item.inputSchema) &&
          isPlainRecord(item.outputSchema),
      ) as unknown as ReadonlyArray<A4McpToolRegistrationDescriptor>)
    : [];
  const textTransforms = Array.isArray(raw.textTransforms)
    ? (raw.textTransforms.filter(
        (item) => isPlainRecord(item) && typeof item.id === "string" && Array.isArray(item.match),
      ) as unknown as ReadonlyArray<A4McpTextTransformDescriptor>)
    : [];
  const observers = Array.isArray(raw.observers)
    ? (raw.observers.filter(
        (item) => isPlainRecord(item) && typeof item.id === "string" && Array.isArray(item.match),
      ) as unknown as ReadonlyArray<A4McpObserveDescriptor>)
    : [];
  return {
    sessionDefaults,
    instructionPatches,
    catalogRules,
    catalogPatches,
    tools,
    textTransforms,
    observers,
  };
}

function parseRegistrations(raw: unknown): A4PluginWorkerRegistrations {
  if (!isPlainRecord(raw)) {
    return EMPTY_REGISTRATIONS;
  }
  const toStringList = (val: unknown): ReadonlyArray<string> =>
    Array.isArray(val) ? val.filter((item): item is string => typeof item === "string") : [];
  return {
    rewindDrivers: toStringList(raw.rewindDrivers),
    forkDrivers: toStringList(raw.forkDrivers),
    beforeSpawnDrivers: toStringList(raw.beforeSpawnDrivers),
    hasAcpInstructionsHandler: raw.hasAcpInstructionsHandler === true,
    rpcMethods: toStringList(raw.rpcMethods),
    contributions: parseContributions(raw.contributions),
  };
}

function parseMcpToolResult(raw: unknown): A4McpToolResult {
  if (!isPlainRecord(raw) || typeof raw.ok !== "boolean") {
    return {
      ok: false,
      code: "invalid_tool_result",
      message: "Plugin tool returned an invalid result",
    };
  }
  if (raw.ok) {
    if (!isPlainRecord(raw.data)) {
      return {
        ok: false,
        code: "invalid_tool_result",
        message: "Plugin tool ok result must include a JSON object data payload",
      };
    }
    return { ok: true, data: raw.data as A4JsonObject };
  }
  return {
    ok: false,
    message:
      typeof raw.message === "string" && raw.message.length > 0
        ? raw.message
        : "Plugin tool failed",
    ...(typeof raw.code === "string" && raw.code.length > 0 ? { code: raw.code } : {}),
  };
}

function parseTransformedTextBlocks(
  raw: unknown,
  originalBlocks: ReadonlyArray<A4McpTextBlock>,
): ReadonlyArray<A4McpTextBlock> {
  if (!Array.isArray(raw)) {
    return originalBlocks;
  }
  const allowedIds = new Set(originalBlocks.map((block) => block.id));
  const replacements = new Map<string, string>();
  for (const item of raw) {
    if (!isPlainRecord(item) || typeof item.id !== "string" || typeof item.text !== "string") {
      return originalBlocks;
    }
    if (!allowedIds.has(item.id) || replacements.has(item.id)) {
      return originalBlocks;
    }
    replacements.set(item.id, item.text);
  }
  return originalBlocks.map((block) => {
    const replacement = replacements.get(block.id);
    return replacement === undefined ? block : { id: block.id, text: replacement };
  });
}

function parseMutationOutcome(raw: unknown, fallbackOperationId: string): A4MutationOutcome {
  if (!isPlainRecord(raw) || typeof raw.status !== "string") {
    return {
      status: "failed_before_commit",
      reason: "Plugin returned an invalid mutation outcome",
    };
  }
  switch (raw.status) {
    case "declined":
      return { status: "declined" };
    case "committed":
      return {
        status: "committed",
        operationId:
          typeof raw.operationId === "string" && raw.operationId.length > 0
            ? raw.operationId
            : fallbackOperationId,
      };
    case "recovery_required":
      return {
        status: "recovery_required",
        operationId:
          typeof raw.operationId === "string" && raw.operationId.length > 0
            ? raw.operationId
            : fallbackOperationId,
        detail:
          typeof raw.detail === "string" && raw.detail.length > 0
            ? raw.detail
            : "Plugin requested recovery without detail",
      };
    case "failed_before_commit":
      return {
        status: "failed_before_commit",
        reason:
          typeof raw.reason === "string" && raw.reason.length > 0
            ? raw.reason
            : "Plugin reported failure before commit",
      };
    default:
      return {
        status: "failed_before_commit",
        reason: `Unknown mutation status: ${raw.status}`,
      };
  }
}

function parseBeforeSpawnPatch(raw: unknown): A4BeforeSpawnPatch | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) return undefined;
  const prependArgs = Array.isArray(raw.prependArgs)
    ? raw.prependArgs.filter((item): item is string => typeof item === "string")
    : undefined;
  const appendArgs = Array.isArray(raw.appendArgs)
    ? raw.appendArgs.filter((item): item is string => typeof item === "string")
    : undefined;
  let env: Record<string, string> | undefined;
  if (isPlainRecord(raw.env)) {
    const nextEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.env)) {
      if (typeof v === "string") {
        nextEnv[k] = v;
      }
    }
    env = nextEnv;
  }
  if (prependArgs === undefined && appendArgs === undefined && env === undefined) {
    return undefined;
  }
  return {
    ...(prependArgs === undefined ? {} : { prependArgs }),
    ...(appendArgs === undefined ? {} : { appendArgs }),
    ...(env === undefined ? {} : { env }),
  };
}

function parseAcpInstructionsOutput(
  raw: unknown,
  fallbackSections: A4AcpInstructionsInput["sections"],
): A4AcpInstructionsOutput {
  if (!isPlainRecord(raw) || !Array.isArray(raw.sections)) {
    return { sections: fallbackSections };
  }
  const sections: Array<{ readonly id: string; readonly content: string }> = [];
  for (const item of raw.sections) {
    if (!isPlainRecord(item) || typeof item.id !== "string" || typeof item.content !== "string") {
      return { sections: fallbackSections };
    }
    sections.push({ id: item.id, content: item.content });
  }
  return { sections };
}

function sendWorkerMessage(worker: NodeWorkerThreads.Worker, message: unknown): void {
  worker.postMessage(message, []);
}

function makeDefaultLogger(pluginId: string): A4PluginLogger {
  return {
    info: (message, detail) => {
      Effect.runSync(
        detail === undefined
          ? Effect.logInfo(`[a4-plugins:${pluginId}] ${message}`)
          : Effect.logInfo(`[a4-plugins:${pluginId}] ${message}`, detail),
      );
    },
    warn: (message, detail) => {
      Effect.runSync(
        detail === undefined
          ? Effect.logWarning(`[a4-plugins:${pluginId}] ${message}`)
          : Effect.logWarning(`[a4-plugins:${pluginId}] ${message}`, detail),
      );
    },
    error: (message, detail) => {
      Effect.runSync(
        detail === undefined
          ? Effect.logError(`[a4-plugins:${pluginId}] ${message}`)
          : Effect.logError(`[a4-plugins:${pluginId}] ${message}`, detail),
      );
    },
  };
}

export function createA4PluginWorkerHost(options: A4WorkerHostOptions): A4PluginWorkerHost {
  const setupTimeoutMs = options.setupTimeoutMs ?? DEFAULT_SETUP_TIMEOUT_MS;
  const transformTimeoutMs = options.transformTimeoutMs ?? DEFAULT_TRANSFORM_TIMEOUT_MS;
  const mutationTimeoutMs = options.mutationTimeoutMs ?? DEFAULT_MUTATION_TIMEOUT_MS;
  const maxConsecutiveFailures = options.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
  const maxOldGenerationSizeMb =
    options.maxOldGenerationSizeMb ?? DEFAULT_MAX_OLD_GENERATION_SIZE_MB;
  const enableNodePermissionFlag = options.enableNodePermissionFlag ?? true;

  const fallbackMemoryStorage = new Map<string, unknown>();
  const defaultLogger = makeDefaultLogger(options.pluginId);
  const callbacks: A4WorkerHostCallbacks = {
    getConfig: options.callbacks?.getConfig ?? (() => ({})),
    storageGet:
      options.callbacks?.storageGet ??
      ((key: string) => (fallbackMemoryStorage.has(key) ? fallbackMemoryStorage.get(key) : null)),
    storageSet:
      options.callbacks?.storageSet ??
      ((key: string, value: unknown) => {
        fallbackMemoryStorage.set(key, value);
      }),
    storageDelete:
      options.callbacks?.storageDelete ??
      ((key: string) => {
        fallbackMemoryStorage.delete(key);
      }),
    workspaceRead:
      options.callbacks?.workspaceRead ??
      (() => {
        throw createAccessDeniedError("Workspace read access is denied for this plugin");
      }),
    workspaceWrite:
      options.callbacks?.workspaceWrite ??
      (() => {
        throw createAccessDeniedError("Workspace write access is denied for this plugin");
      }),
    guardedFetch:
      options.callbacks?.guardedFetch ??
      (() => {
        throw createAccessDeniedError("Network access is denied for this plugin");
      }),
    logger: options.callbacks?.logger ?? defaultLogger,
  };

  const canonicalEntryPath = canonicalizeFsPath(options.entryPath);
  const canonicalPluginDir = NodePath.dirname(canonicalEntryPath);
  const rawPluginDir = NodePath.dirname(NodePath.resolve(options.entryPath));

  const accumulatedReadRoots = new Set<string>();
  const accumulatedWriteRoots = new Set<string>();
  const accumulatedFsReadFlags = new Set<string>([canonicalPluginDir, rawPluginDir]);
  const accumulatedFsWriteFlags = new Set<string>();
  const accumulatedAliases = new Map<string, string>();

  const recordReadRoot = (rawRoot: string): RootAlias => {
    const alias = toRootAlias(rawRoot);
    accumulatedReadRoots.add(alias.canonical);
    accumulatedFsReadFlags.add(alias.canonical);
    accumulatedFsReadFlags.add(alias.raw);
    accumulatedAliases.set(alias.raw, alias.canonical);
    return alias;
  };

  const recordWriteRoot = (rawRoot: string): RootAlias => {
    const alias = toRootAlias(rawRoot);
    accumulatedWriteRoots.add(alias.canonical);
    accumulatedFsReadFlags.add(alias.canonical);
    accumulatedFsReadFlags.add(alias.raw);
    accumulatedFsWriteFlags.add(alias.canonical);
    accumulatedFsWriteFlags.add(alias.raw);
    accumulatedAliases.set(alias.raw, alias.canonical);
    return alias;
  };

  for (const root of options.initialReadRoots) {
    recordReadRoot(root);
  }
  for (const root of options.initialWriteRoots) {
    recordWriteRoot(root);
  }

  const consecutiveFailures = new Map<string, number>();
  let registrations: A4PluginWorkerRegistrations = EMPTY_REGISTRATIONS;
  let activeGeneration: WorkerGeneration | undefined;
  let transitionPromise: Promise<WorkerGeneration> | undefined;
  let toolGeneration: WorkerGeneration | undefined;
  let toolTransitionPromise: Promise<WorkerGeneration> | undefined;
  let disposePromise: Promise<void> | undefined;
  let disposed = false;
  let nextGenerationId = 1;
  let nextCallId = 1;

  const isHookTripped = (capability: A4CapabilityId | string): boolean => {
    const key = normalizeHookKey(capability);
    return (consecutiveFailures.get(key) ?? 0) >= maxConsecutiveFailures;
  };

  const getConsecutiveFailures = (capability: A4CapabilityId | string): number =>
    consecutiveFailures.get(normalizeHookKey(capability)) ?? 0;

  const recordHookSuccess = (hookKey: string): void => {
    consecutiveFailures.set(hookKey, 0);
  };

  const recordHookFailure = (hookKey: string, detail: unknown): void => {
    const count = (consecutiveFailures.get(hookKey) ?? 0) + 1;
    consecutiveFailures.set(hookKey, count);
    callbacks.logger.warn(
      `Plugin "${options.pluginId}" failed during ${hookKey} (${count}/${maxConsecutiveFailures})`,
      detail,
    );
    if (count === maxConsecutiveFailures) {
      callbacks.logger.warn(
        `Circuit breaker tripped for plugin "${options.pluginId}" hook "${hookKey}" after ${count} consecutive failures`,
      );
    }
  };

  const decrementInFlight = (gen: WorkerGeneration): void => {
    gen.inFlightCount = Math.max(0, gen.inFlightCount - 1);
    if (gen.inFlightCount === 0 && gen.idleWaiters.length > 0) {
      for (const notify of gen.idleWaiters.splice(0)) {
        notify();
      }
    }
  };

  const waitForWorkerIdle = (gen: WorkerGeneration): Promise<void> => {
    if (!gen.alive || gen.inFlightCount === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      gen.idleWaiters.push(resolve);
    });
  };

  const rejectAllPendingOnGeneration = (gen: WorkerGeneration, error: Error): void => {
    for (const pending of gen.pendingCalls.values()) {
      pending.reject(error);
    }
    gen.pendingCalls.clear();
    if (gen.pendingTeardown !== undefined) {
      const td = gen.pendingTeardown;
      gen.pendingTeardown = undefined;
      td.resolve();
    }
    gen.inFlightCount = 0;
    for (const notify of gen.idleWaiters.splice(0)) {
      notify();
    }
  };

  const retireWorkerGeneration = async (
    gen: WorkerGeneration,
    retireOptions: { readonly runTeardown: boolean },
  ): Promise<void> => {
    if (activeGeneration === gen) {
      activeGeneration = undefined;
    }
    if (toolGeneration === gen) {
      toolGeneration = undefined;
    }
    gen.activeMcpInvocations.clear();
    if (!gen.alive) {
      return;
    }
    if (retireOptions.runTeardown) {
      const teardownCallId = nextCallId++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          new Promise<void>((resolve) => {
            gen.pendingTeardown = { callId: teardownCallId, resolve };
            try {
              sendWorkerMessage(gen.worker, { type: "teardown", callId: teardownCallId });
            } catch {
              gen.pendingTeardown = undefined;
              resolve();
            }
          }),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.min(setupTimeoutMs, 1500));
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        gen.pendingTeardown = undefined;
      }
    }
    gen.alive = false;
    rejectAllPendingOnGeneration(gen, new Error(`Plugin "${options.pluginId}" worker terminated`));
    try {
      await gen.worker.terminate();
    } catch {}
  };

  const handleHostRpc = async (gen: WorkerGeneration, msg: Record<string, unknown>) => {
    const rpcId = typeof msg.rpcId === "number" ? msg.rpcId : undefined;
    const method = typeof msg.method === "string" ? msg.method : "";
    const args = Array.isArray(msg.args) ? msg.args : [];
    const callId = typeof msg.callId === "number" ? msg.callId : undefined;
    if (rpcId === undefined) return;

    if (gen.lane === "tool") {
      if (gen.alive) {
        sendWorkerMessage(gen.worker, {
          type: "host_rpc_result",
          rpcId,
          ok: false,
          errorCode: "ERR_ACCESS_DENIED",
          errorMessage: `Ambient host RPC "${method}" is forbidden on the MCP tool lane`,
        });
      }
      return;
    }

    const invocation = callId !== undefined ? gen.pendingCalls.get(callId)?.invocation : undefined;

    try {
      let value: unknown;
      switch (method) {
        case "getConfig":
          value = await callbacks.getConfig();
          break;
        case "storage.get":
          value = await callbacks.storageGet(String(args[0] ?? ""));
          break;
        case "storage.set":
          await callbacks.storageSet(String(args[0] ?? ""), args[1]);
          value = undefined;
          break;
        case "storage.delete":
          await callbacks.storageDelete(String(args[0] ?? ""));
          value = undefined;
          break;
        case "workspace.readFile":
          value = await callbacks.workspaceRead(String(args[0] ?? ""), invocation);
          break;
        case "workspace.writeFile":
          await callbacks.workspaceWrite(String(args[0] ?? ""), String(args[1] ?? ""), invocation);
          value = undefined;
          break;
        case "fetch":
          value = await callbacks.guardedFetch(
            String(args[0] ?? ""),
            isFetchInit(args[1]) ? args[1] : undefined,
          );
          break;
        default:
          throw new Error(`Unsupported host RPC method: ${method}`);
      }
      if (gen.alive) {
        sendWorkerMessage(gen.worker, {
          type: "host_rpc_result",
          rpcId,
          ok: true,
          value,
        });
      }
    } catch (error) {
      if (gen.alive) {
        const errorCode =
          isPlainRecord(error) && typeof error.code === "string" ? error.code : undefined;
        const errorMessage = error instanceof Error ? error.message : String(error);
        sendWorkerMessage(gen.worker, {
          type: "host_rpc_result",
          rpcId,
          ok: false,
          errorCode,
          errorMessage,
        });
      }
    }
  };

  const handleMcpOpCall = async (gen: WorkerGeneration, msg: Record<string, unknown>) => {
    const opCallId = typeof msg.opCallId === "number" ? msg.opCallId : undefined;
    if (opCallId === undefined) return;
    const invocationToken = typeof msg.invocationToken === "string" ? msg.invocationToken : "";
    const operation = typeof msg.operation === "string" ? msg.operation : "";
    const payload = isPlainRecord(msg.payload) ? (msg.payload as A4JsonObject) : {};

    const active = gen.activeMcpInvocations.get(invocationToken);
    if (active === undefined) {
      if (gen.alive) {
        sendWorkerMessage(gen.worker, {
          type: "mcp_op_result",
          opCallId,
          ok: false,
          errorCode: "ERR_ACCESS_DENIED",
          errorMessage: "MCP operation invocation token is invalid or expired",
        });
      }
      return;
    }
    if (active.isAborted() || performance.now() >= active.deadlineAtMs) {
      if (gen.alive) {
        sendWorkerMessage(gen.worker, {
          type: "mcp_op_result",
          opCallId,
          ok: false,
          errorCode: "ERR_ABORTED",
          errorMessage: "MCP tool invocation was cancelled or exceeded its deadline",
        });
      }
      return;
    }
    if (!active.allowedOperations.has(operation)) {
      if (gen.alive) {
        sendWorkerMessage(gen.worker, {
          type: "mcp_op_result",
          opCallId,
          ok: false,
          errorCode: "ERR_ACCESS_DENIED",
          errorMessage: `Operation "${operation}" is not authorized for this tool invocation`,
        });
      }
      return;
    }

    try {
      const value = await active.onOperation(operation as A4McpOperationName, payload);
      if (gen.alive) {
        sendWorkerMessage(gen.worker, {
          type: "mcp_op_result",
          opCallId,
          ok: true,
          value,
        });
      }
    } catch (error) {
      if (gen.alive) {
        const errorCode =
          isPlainRecord(error) && typeof error.code === "string" ? error.code : undefined;
        const errorMessage = error instanceof Error ? error.message : String(error);
        sendWorkerMessage(gen.worker, {
          type: "mcp_op_result",
          opCallId,
          ok: false,
          errorCode,
          errorMessage,
        });
      }
    }
  };

  const spawnWorkerGeneration = async (lane: WorkerLane = "primary"): Promise<WorkerGeneration> => {
    const isToolLane = lane === "tool";
    const sqliteReadRoots = isToolLane ? [] : [...accumulatedReadRoots];
    const sqliteWriteRoots = isToolLane ? [] : [...accumulatedWriteRoots];
    const fsAllowedReadRoots = isToolLane
      ? Array.from(new Set([canonicalPluginDir, rawPluginDir]))
      : [...accumulatedFsReadFlags];
    const fsAllowedWriteRoots = isToolLane ? [] : [...accumulatedFsWriteFlags];
    const baseRootAliases: Array<RootAlias> = isToolLane
      ? []
      : Array.from(accumulatedAliases.entries(), ([raw, canonical]) => ({ raw, canonical }));
    const rawConfig = await callbacks.getConfig();
    const frozenConfig = isPlainRecord(rawConfig) ? { ...rawConfig } : {};

    const execArgv: Array<string> = ["--no-warnings"];
    if (enableNodePermissionFlag) {
      execArgv.push("--permission");
      for (const readRoot of fsAllowedReadRoots) {
        execArgv.push(`--allow-fs-read=${readRoot}`);
      }
      for (const writeRoot of fsAllowedWriteRoots) {
        execArgv.push(`--allow-fs-write=${writeRoot}`);
      }
    }

    const worker = new NodeWorkerThreads.Worker(A4_WORKER_BOOTSTRAP_SOURCE, {
      eval: true,
      env: {},
      execArgv,
      resourceLimits: {
        maxOldGenerationSizeMb,
      },
      workerData: {
        pluginId: options.pluginId,
        entryPath: canonicalEntryPath,
        lane,
        frozenConfig,
        grantedCapabilities: [...options.grantedCapabilities],
        baseReadRoots: sqliteReadRoots,
        baseWriteRoots: sqliteWriteRoots,
        baseRootAliases,
      },
    });

    const gen: WorkerGeneration = {
      id: nextGenerationId++,
      lane,
      worker,
      sqliteReadRoots: new Set(sqliteReadRoots),
      sqliteWriteRoots: new Set(sqliteWriteRoots),
      fsAllowedReadRoots,
      fsAllowedWriteRoots,
      pendingCalls: new Map(),
      activeMcpInvocations: new Map(),
      idleWaiters: [],
      pendingTeardown: undefined,
      inFlightCount: 0,
      alive: true,
    };

    let startupSettled = false;
    let resolveReady!: (regs: A4PluginWorkerRegistrations) => void;
    let rejectReady!: (error: Error) => void;
    const readyPromise = new Promise<A4PluginWorkerRegistrations>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });

    worker.on("message", (rawMessage: unknown) => {
      if (!isPlainRecord(rawMessage) || typeof rawMessage.type !== "string") {
        return;
      }
      switch (rawMessage.type) {
        case "ready": {
          if (!startupSettled) {
            startupSettled = true;
            resolveReady(parseRegistrations(rawMessage.registrations));
          }
          return;
        }
        case "startup_error": {
          if (!startupSettled) {
            startupSettled = true;
            const err = new Error(
              typeof rawMessage.errorMessage === "string"
                ? rawMessage.errorMessage
                : `Plugin "${options.pluginId}" failed to initialize`,
            );
            if (typeof rawMessage.errorCode === "string") {
              Object.assign(err, { code: rawMessage.errorCode });
            }
            rejectReady(err);
          }
          return;
        }
        case "log": {
          const message =
            typeof rawMessage.message === "string"
              ? rawMessage.message
              : String(rawMessage.message);
          const detail = rawMessage.detail;
          if (rawMessage.level === "error") {
            callbacks.logger.error(message, detail);
          } else if (rawMessage.level === "warn") {
            callbacks.logger.warn(message, detail);
          } else {
            callbacks.logger.info(message, detail);
          }
          return;
        }
        case "host_rpc": {
          void handleHostRpc(gen, rawMessage);
          return;
        }
        case "mcp_op_call": {
          void handleMcpOpCall(gen, rawMessage);
          return;
        }
        case "mutation_stage": {
          const callId = typeof rawMessage.callId === "number" ? rawMessage.callId : undefined;
          if (callId === undefined) return;
          const pending = gen.pendingCalls.get(callId);
          if (!pending) return;
          if (typeof rawMessage.operationId === "string" && rawMessage.operationId.length > 0) {
            pending.stageOperationId = rawMessage.operationId;
          }
          if (rawMessage.stage === "committed") {
            pending.mutationStage = "committed";
          } else if (rawMessage.stage === "commit_entering" && pending.mutationStage === "none") {
            pending.mutationStage = "commit_entering";
          }
          return;
        }
        case "hook_result": {
          const callId = typeof rawMessage.callId === "number" ? rawMessage.callId : undefined;
          if (callId === undefined) return;
          const pending = gen.pendingCalls.get(callId);
          if (!pending) return;
          gen.pendingCalls.delete(callId);
          if (rawMessage.ok === true) {
            pending.resolve(rawMessage.value);
          } else {
            const err = new Error(
              typeof rawMessage.errorMessage === "string"
                ? rawMessage.errorMessage
                : "Plugin hook execution failed",
            );
            if (typeof rawMessage.errorCode === "string") {
              Object.assign(err, { code: rawMessage.errorCode });
            }
            pending.reject(err);
          }
          return;
        }
        case "teardown_done": {
          if (
            gen.pendingTeardown !== undefined &&
            rawMessage.callId === gen.pendingTeardown.callId
          ) {
            const td = gen.pendingTeardown;
            gen.pendingTeardown = undefined;
            td.resolve();
          }
          return;
        }
        default:
          return;
      }
    });

    worker.on("error", (error) => {
      gen.alive = false;
      if (activeGeneration === gen) {
        activeGeneration = undefined;
      }
      if (toolGeneration === gen) {
        toolGeneration = undefined;
      }
      gen.activeMcpInvocations.clear();
      const err = error instanceof Error ? error : new Error(String(error));
      if (!startupSettled) {
        startupSettled = true;
        rejectReady(err);
      }
      rejectAllPendingOnGeneration(gen, err);
    });

    worker.on("exit", (exitCode) => {
      const wasAlive = gen.alive;
      gen.alive = false;
      if (activeGeneration === gen) {
        activeGeneration = undefined;
      }
      if (toolGeneration === gen) {
        toolGeneration = undefined;
      }
      gen.activeMcpInvocations.clear();
      const err = new Error(
        `Plugin "${options.pluginId}" worker exited unexpectedly with code ${exitCode}`,
      );
      if (!startupSettled) {
        startupSettled = true;
        rejectReady(err);
      }
      if (wasAlive) {
        rejectAllPendingOnGeneration(gen, err);
      }
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const loadedRegistrations = await Promise.race([
        readyPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              createTimeoutError(
                `Plugin "${options.pluginId}" setup timed out after ${setupTimeoutMs}ms`,
              ),
            );
          }, setupTimeoutMs);
          timer.unref?.();
        }),
      ]);
      if (lane === "primary") {
        registrations = loadedRegistrations;
      }
      return gen;
    } catch (error) {
      gen.alive = false;
      try {
        await worker.terminate();
      } catch {}
      throw error;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };

  const doesGenerationCover = (
    gen: WorkerGeneration,
    requiredReadAliases: ReadonlyArray<RootAlias>,
    requiredWriteAliases: ReadonlyArray<RootAlias>,
  ): boolean => {
    const allReadsRequired = [
      ...requiredReadAliases.flatMap((item) => [item.canonical, item.raw]),
      ...requiredWriteAliases.flatMap((item) => [item.canonical, item.raw]),
    ];
    const readsCovered = allReadsRequired.every((candidate) =>
      isCanonicalPathCovered(candidate, gen.fsAllowedReadRoots),
    );
    if (!readsCovered) return false;
    const allWritesRequired = requiredWriteAliases.flatMap((item) => [item.canonical, item.raw]);
    return allWritesRequired.every((candidate) =>
      isCanonicalPathCovered(candidate, gen.fsAllowedWriteRoots),
    );
  };

  const waitForActiveTransition = async (): Promise<void> => {
    const inflight = transitionPromise;
    if (inflight === undefined) {
      return;
    }
    await inflight;
    await waitForActiveTransition();
  };

  const ensureWorkerGeneration = async (
    requiredReadAliases: ReadonlyArray<RootAlias>,
    requiredWriteAliases: ReadonlyArray<RootAlias>,
  ): Promise<WorkerGeneration> => {
    await waitForActiveTransition();
    if (disposed) {
      throw new Error(`Plugin "${options.pluginId}" worker host has been disposed`);
    }
    if (
      activeGeneration !== undefined &&
      activeGeneration.alive &&
      doesGenerationCover(activeGeneration, requiredReadAliases, requiredWriteAliases)
    ) {
      return activeGeneration;
    }

    const runTransition = (async () => {
      for (const alias of requiredReadAliases) {
        accumulatedReadRoots.add(alias.canonical);
        accumulatedFsReadFlags.add(alias.canonical);
        accumulatedFsReadFlags.add(alias.raw);
        accumulatedAliases.set(alias.raw, alias.canonical);
      }
      for (const alias of requiredWriteAliases) {
        accumulatedWriteRoots.add(alias.canonical);
        accumulatedFsReadFlags.add(alias.canonical);
        accumulatedFsReadFlags.add(alias.raw);
        accumulatedFsWriteFlags.add(alias.canonical);
        accumulatedFsWriteFlags.add(alias.raw);
        accumulatedAliases.set(alias.raw, alias.canonical);
      }
      const previous = activeGeneration;
      if (previous !== undefined) {
        await waitForWorkerIdle(previous);
        await retireWorkerGeneration(previous, { runTeardown: true });
      }
      if (disposed) {
        throw new Error(`Plugin "${options.pluginId}" worker host has been disposed`);
      }
      const spawned = await spawnWorkerGeneration();
      activeGeneration = spawned;
      return spawned;
    })();

    transitionPromise = runTransition;
    try {
      return await runTransition;
    } finally {
      if (transitionPromise === runTransition) {
        transitionPromise = undefined;
      }
    }
  };

  const ensureToolGeneration = async (): Promise<WorkerGeneration> => {
    if (toolTransitionPromise !== undefined) {
      await toolTransitionPromise;
    }
    if (disposed) {
      throw new Error(`Plugin "${options.pluginId}" worker host has been disposed`);
    }
    if (toolGeneration !== undefined && toolGeneration.alive) {
      return toolGeneration;
    }
    const runTransition = (async () => {
      if (disposed) {
        throw new Error(`Plugin "${options.pluginId}" worker host has been disposed`);
      }
      const spawned = await spawnWorkerGeneration("tool");
      toolGeneration = spawned;
      return spawned;
    })();
    toolTransitionPromise = runTransition;
    try {
      return await runTransition;
    } finally {
      if (toolTransitionPromise === runTransition) {
        toolTransitionPromise = undefined;
      }
    }
  };

  const prepareCallRoots = (
    scope: A4WorkerCallScope | undefined,
  ): {
    readonly readAliases: ReadonlyArray<RootAlias>;
    readonly writeAliases: ReadonlyArray<RootAlias>;
    readonly canonicalReadRoots: ReadonlyArray<string>;
    readonly canonicalWriteRoots: ReadonlyArray<string>;
    readonly callAliases: ReadonlyArray<RootAlias>;
  } => {
    const readAliases = (scope?.callReadRoots ?? []).map(toRootAlias);
    const writeAliases = (scope?.callWriteRoots ?? []).map(toRootAlias);
    return {
      readAliases,
      writeAliases,
      canonicalReadRoots: readAliases.map((item) => item.canonical),
      canonicalWriteRoots: writeAliases.map((item) => item.canonical),
      callAliases: [...readAliases, ...writeAliases],
    };
  };

  const hasRegisteredDriver = (hookKey: string, driver?: string): boolean => {
    switch (hookKey) {
      case "provider.rewind.byTimestamp":
        return driver !== undefined && registrations.rewindDrivers.includes(driver);
      case "provider.fork.head":
        return driver !== undefined && registrations.forkDrivers.includes(driver);
      case "provider.beforeSpawn":
        return driver !== undefined && registrations.beforeSpawnDrivers.includes(driver);
      case "harness.acp.instructions":
        return registrations.hasAcpInstructionsHandler;
      default:
        return false;
    }
  };

  const hasDriverHandler = (capability: A4CapabilityId | string, driver?: string): boolean => {
    if (disposed) return false;
    const hookKey = normalizeHookKey(capability);
    if (isHookTripped(hookKey)) return false;
    return hasRegisteredDriver(hookKey, driver);
  };

  const start = async (): Promise<A4PluginWorkerRegistrations> => {
    if (disposed) {
      throw new Error(`Plugin "${options.pluginId}" worker host has been disposed`);
    }
    await ensureWorkerGeneration([], []);
    return registrations;
  };

  const dispose = (): Promise<void> => {
    if (disposePromise !== undefined) {
      return disposePromise;
    }
    disposed = true;
    disposePromise = (async () => {
      if (transitionPromise !== undefined) {
        try {
          await transitionPromise;
        } catch {}
      }
      if (toolTransitionPromise !== undefined) {
        try {
          await toolTransitionPromise;
        } catch {}
      }
      const primary = activeGeneration;
      const tool = toolGeneration;
      await Promise.all([
        primary !== undefined
          ? waitForWorkerIdle(primary).then(() =>
              retireWorkerGeneration(primary, { runTeardown: true }),
            )
          : Promise.resolve(),
        tool !== undefined
          ? retireWorkerGeneration(tool, { runTeardown: false })
          : Promise.resolve(),
      ]);
    })();
    return disposePromise;
  };

  const invokeMutationHook = async (
    hookKey: "provider.rewind.byTimestamp" | "provider.fork.head",
    driver: string,
    payload: A4RewindByTimestampInput | A4ForkHeadInput,
    scope?: A4WorkerCallScope,
  ): Promise<A4MutationOutcome> => {
    if (disposed || isHookTripped(hookKey)) {
      return { status: "declined" };
    }
    const { readAliases, writeAliases, canonicalReadRoots, canonicalWriteRoots, callAliases } =
      prepareCallRoots(scope);

    let gen: WorkerGeneration;
    try {
      gen = await ensureWorkerGeneration(readAliases, writeAliases);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      recordHookFailure(hookKey, error);
      return { status: "failed_before_commit", reason };
    }

    if (!hasRegisteredDriver(hookKey, driver)) {
      return { status: "declined" };
    }

    const callId = nextCallId++;
    const operationId = payload.invocation?.operationId ?? NodeCrypto.randomUUID();
    gen.inFlightCount += 1;

    let pendingEntry: PendingHookCall | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const rawOutcome = await Promise.race([
        new Promise<unknown>((resolve, reject) => {
          pendingEntry = {
            callId,
            invocation: payload.invocation,
            mutationStage: "none",
            stageOperationId: operationId,
            resolve,
            reject,
          };
          gen.pendingCalls.set(callId, pendingEntry);
          sendWorkerMessage(gen.worker, {
            type: "invoke_hook",
            callId,
            hook: hookKey,
            operationId,
            payload,
            readRoots: canonicalReadRoots,
            writeRoots: canonicalWriteRoots,
            rootAliases: callAliases,
          });
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              createTimeoutError(
                `Plugin "${options.pluginId}" timed out during ${hookKey} after ${mutationTimeoutMs}ms`,
              ),
            );
          }, mutationTimeoutMs);
          timer.unref?.();
        }),
      ]);

      const outcome = parseMutationOutcome(
        rawOutcome,
        pendingEntry?.stageOperationId ?? operationId,
      );
      if (outcome.status === "declined" || outcome.status === "committed") {
        recordHookSuccess(hookKey);
      } else if (outcome.status === "failed_before_commit") {
        recordHookFailure(hookKey, outcome.reason);
      } else {
        recordHookFailure(hookKey, outcome.detail);
      }
      return outcome;
    } catch (error) {
      gen.pendingCalls.delete(callId);
      const observedStage: MutationStage = pendingEntry?.mutationStage ?? "none";
      const observedOpId = pendingEntry?.stageOperationId ?? operationId;
      const failureDetail = error instanceof Error ? error.message : String(error);

      if (isTimeoutError(error) || !gen.alive) {
        await retireWorkerGeneration(gen, { runTeardown: false });
      }

      if (observedStage === "committed") {
        recordHookSuccess(hookKey);
        return {
          status: "committed",
          operationId: observedOpId,
        };
      }
      if (observedStage === "commit_entering") {
        recordHookFailure(hookKey, error);
        return {
          status: "recovery_required",
          operationId: observedOpId,
          detail: failureDetail,
        };
      }
      recordHookFailure(hookKey, error);
      return {
        status: "failed_before_commit",
        reason: failureDetail,
      };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      gen.pendingCalls.delete(callId);
      decrementInFlight(gen);
    }
  };

  const invokeTransformHook = async <TResult>(
    hookKey: "provider.beforeSpawn" | "harness.acp.instructions",
    driver: string | undefined,
    payload: A4BeforeSpawnInput | A4AcpInstructionsInput,
    fallback: TResult,
    parseOutput: (raw: unknown) => TResult,
    scope?: A4WorkerCallScope,
  ): Promise<TResult> => {
    if (disposed || isHookTripped(hookKey)) {
      return fallback;
    }
    const { readAliases, writeAliases, canonicalReadRoots, canonicalWriteRoots, callAliases } =
      prepareCallRoots(scope);

    let gen: WorkerGeneration;
    try {
      gen = await ensureWorkerGeneration(readAliases, writeAliases);
    } catch (error) {
      recordHookFailure(hookKey, error);
      return fallback;
    }

    if (!hasRegisteredDriver(hookKey, driver)) {
      return fallback;
    }

    const callId = nextCallId++;
    gen.inFlightCount += 1;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const rawResult = await Promise.race([
        new Promise<unknown>((resolve, reject) => {
          gen.pendingCalls.set(callId, {
            callId,
            invocation: payload.invocation,
            mutationStage: "none",
            stageOperationId: undefined,
            resolve,
            reject,
          });
          sendWorkerMessage(gen.worker, {
            type: "invoke_hook",
            callId,
            hook: hookKey,
            payload,
            readRoots: canonicalReadRoots,
            writeRoots: canonicalWriteRoots,
            rootAliases: callAliases,
          });
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              createTimeoutError(
                `Plugin "${options.pluginId}" timed out during ${hookKey} after ${transformTimeoutMs}ms`,
              ),
            );
          }, transformTimeoutMs);
          timer.unref?.();
        }),
      ]);

      const parsed = parseOutput(rawResult);
      recordHookSuccess(hookKey);
      return parsed;
    } catch (error) {
      gen.pendingCalls.delete(callId);
      if (isTimeoutError(error) || !gen.alive) {
        await retireWorkerGeneration(gen, { runTeardown: false });
      }
      recordHookFailure(hookKey, error);
      return fallback;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      gen.pendingCalls.delete(callId);
      decrementInFlight(gen);
    }
  };

  return {
    pluginId: options.pluginId,
    start,
    dispose,
    getRegistrations: () => registrations,
    hasDriverHandler,
    isHookTripped,
    getConsecutiveFailures,
    runRewindByTimestamp: (input, scope) =>
      invokeMutationHook("provider.rewind.byTimestamp", input.driver, input, scope),
    runForkHead: (input, scope) =>
      invokeMutationHook("provider.fork.head", input.driver, input, scope),
    runBeforeSpawn: (input, scope) =>
      invokeTransformHook(
        "provider.beforeSpawn",
        input.driver,
        input,
        undefined,
        parseBeforeSpawnPatch,
        scope,
      ),
    runTransformAcpInstructions: (input, scope) =>
      invokeTransformHook(
        "harness.acp.instructions",
        undefined,
        input,
        { sections: input.sections },
        (raw) => parseAcpInstructionsOutput(raw, input.sections),
        scope,
      ),
    runPluginRpc: async (input, scope) => {
      if (disposed) {
        throw new Error(`Plugin "${options.pluginId}" worker host is disposed`);
      }
      const { readAliases, writeAliases, canonicalReadRoots, canonicalWriteRoots, callAliases } =
        prepareCallRoots(scope);
      const gen = await ensureWorkerGeneration(readAliases, writeAliases);
      const callId = nextCallId++;
      gen.inFlightCount += 1;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          new Promise<unknown>((resolve, reject) => {
            gen.pendingCalls.set(callId, {
              callId,
              invocation: input.invocation,
              mutationStage: "none",
              stageOperationId: undefined,
              resolve,
              reject,
            });
            sendWorkerMessage(gen.worker, {
              type: "invoke_hook",
              callId,
              hook: "plugin.rpc",
              payload: input,
              readRoots: canonicalReadRoots,
              writeRoots: canonicalWriteRoots,
              rootAliases: callAliases,
            });
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(
                createTimeoutError(
                  `Plugin "${options.pluginId}" RPC "${input.method}" timed out after ${mutationTimeoutMs}ms`,
                ),
              );
            }, mutationTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch (error) {
        gen.pendingCalls.delete(callId);
        if (isTimeoutError(error) || !gen.alive) {
          await retireWorkerGeneration(gen, { runTeardown: false });
        }
        throw error;
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        gen.pendingCalls.delete(callId);
        decrementInFlight(gen);
      }
    },

    runMcpTool: async (input) => {
      if (disposed) {
        return {
          ok: false,
          code: "plugin_disposed",
          message: `Plugin "${options.pluginId}" worker host is disposed`,
        };
      }
      if (input.signal?.aborted) {
        return {
          ok: false,
          code: "cancelled",
          message: `Tool "${input.name}" invocation was cancelled before start`,
        };
      }

      const deadlineMs = Math.max(
        MIN_TOOL_DEADLINE_MS,
        Math.min(MAX_TOOL_DEADLINE_MS, Math.trunc(input.deadlineMs)),
      );
      let gen: WorkerGeneration;
      try {
        gen = await ensureToolGeneration();
      } catch (error) {
        return {
          ok: false,
          code: "worker_unavailable",
          message: error instanceof Error ? error.message : String(error),
        };
      }

      const callId = nextCallId++;
      const invocationToken = NodeCrypto.randomBytes(24).toString("hex");
      const deadlineAtMs = performance.now() + deadlineMs;
      let aborted = false;
      gen.inFlightCount += 1;
      gen.activeMcpInvocations.set(invocationToken, {
        allowedOperations: new Set(input.allowedOperations),
        onOperation: input.onOperation,
        isAborted: () => aborted || input.signal?.aborted === true,
        deadlineAtMs,
      });

      const sendCancel = () => {
        if (!aborted) {
          aborted = true;
          if (gen.alive) {
            try {
              sendWorkerMessage(gen.worker, { type: "cancel_invocation", invocationToken });
            } catch {}
          }
        }
      };

      const onAbort = () => {
        sendCancel();
      };
      input.signal?.addEventListener("abort", onAbort, { once: true });

      let softTimer: ReturnType<typeof setTimeout> | undefined;
      let hardTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const rawResult = await Promise.race([
          new Promise<unknown>((resolve, reject) => {
            gen.pendingCalls.set(callId, {
              callId,
              invocation: undefined,
              mutationStage: "none",
              stageOperationId: undefined,
              resolve,
              reject,
            });
            sendWorkerMessage(gen.worker, {
              type: "invoke_hook",
              callId,
              hook: "mcp.tools.execute",
              payload: {
                name: input.name,
                input: input.input,
                invocationToken,
                deadlineMs,
                allowedOperations: [...input.allowedOperations],
              },
              readRoots: [],
              writeRoots: [],
              rootAliases: [],
            });
          }),
          new Promise<never>((_, reject) => {
            softTimer = setTimeout(() => {
              sendCancel();
              hardTimer = setTimeout(() => {
                reject(
                  createTimeoutError(
                    `Plugin "${options.pluginId}" MCP tool "${input.name}" timed out after ${deadlineMs}ms`,
                  ),
                );
              }, TOOL_CANCEL_GRACE_MS);
              hardTimer.unref?.();
            }, deadlineMs);
            softTimer.unref?.();
          }),
        ]);
        return parseMcpToolResult(rawResult);
      } catch (error) {
        gen.pendingCalls.delete(callId);
        if (isTimeoutError(error) || !gen.alive) {
          // Only retire the isolated tool lane; never disrupt the primary/transform lane.
          await retireWorkerGeneration(gen, { runTeardown: false });
        }
        return {
          ok: false,
          code: isTimeoutError(error) ? "timeout" : "tool_execution_error",
          message: error instanceof Error ? error.message : String(error),
        };
      } finally {
        if (softTimer !== undefined) {
          clearTimeout(softTimer);
        }
        if (hardTimer !== undefined) {
          clearTimeout(hardTimer);
        }
        input.signal?.removeEventListener("abort", onAbort);
        gen.activeMcpInvocations.delete(invocationToken);
        gen.pendingCalls.delete(callId);
        decrementInFlight(gen);
      }
    },

    runTransformModelText: async (input) => {
      const hookKey = "mcp.results.transform";
      if (disposed || isHookTripped(hookKey)) {
        return input.view.blocks;
      }
      if (!registrations.contributions.textTransforms.some((item) => item.id === input.handlerId)) {
        return input.view.blocks;
      }

      let gen: WorkerGeneration;
      try {
        gen = await ensureWorkerGeneration([], []);
      } catch (error) {
        recordHookFailure(hookKey, error);
        return input.view.blocks;
      }

      const timeoutMs = Math.max(
        100,
        Math.min(transformTimeoutMs, input.timeoutMs ?? DEFAULT_TEXT_TRANSFORM_TIMEOUT_MS),
      );
      const callId = nextCallId++;
      const invocationToken = NodeCrypto.randomBytes(16).toString("hex");
      gen.inFlightCount += 1;

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const raw = await Promise.race([
          new Promise<unknown>((resolve, reject) => {
            gen.pendingCalls.set(callId, {
              callId,
              invocation: undefined,
              mutationStage: "none",
              stageOperationId: undefined,
              resolve,
              reject,
            });
            sendWorkerMessage(gen.worker, {
              type: "invoke_hook",
              callId,
              hook: hookKey,
              payload: {
                handlerId: input.handlerId,
                view: input.view,
                invocationToken,
              },
              readRoots: [],
              writeRoots: [],
              rootAliases: [],
            });
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              if (gen.alive) {
                try {
                  sendWorkerMessage(gen.worker, { type: "cancel_invocation", invocationToken });
                } catch {}
              }
              reject(
                createTimeoutError(
                  `Plugin "${options.pluginId}" transformModelText "${input.handlerId}" timed out after ${timeoutMs}ms`,
                ),
              );
            }, timeoutMs);
            timer.unref?.();
          }),
        ]);
        const parsed = parseTransformedTextBlocks(raw, input.view.blocks);
        recordHookSuccess(hookKey);
        return parsed;
      } catch (error) {
        gen.pendingCalls.delete(callId);
        if (isTimeoutError(error) || !gen.alive) {
          await retireWorkerGeneration(gen, { runTeardown: false });
        }
        recordHookFailure(hookKey, error);
        return input.view.blocks;
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        gen.pendingCalls.delete(callId);
        decrementInFlight(gen);
      }
    },

    runObserveExecution: (input) => {
      const hookKey = "mcp.results.observe";
      if (disposed || isHookTripped(hookKey)) {
        return;
      }
      if (!registrations.contributions.observers.some((item) => item.id === input.handlerId)) {
        return;
      }
      const gen = activeGeneration;
      if (gen === undefined || !gen.alive) {
        return;
      }
      const callId = nextCallId++;
      try {
        sendWorkerMessage(gen.worker, {
          type: "invoke_hook",
          callId,
          hook: hookKey,
          payload: {
            handlerId: input.handlerId,
            event: input.event,
          },
          readRoots: [],
          writeRoots: [],
          rootAliases: [],
        });
      } catch {}
    },
  };
}
