// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as Effect from "effect/Effect";

import {
  classifyPermissionRisk,
  parseA4PluginManifest,
  resolveActivePluginDirectory,
} from "./Manifest.ts";
import {
  canonicalizeTargetPathSync,
  executeGuardedFetch,
  executeGuardedWorkspaceRead,
  executeGuardedWorkspaceWrite,
  isPathWithinRootsSync,
  resolveAllowedFsRoots,
} from "./PermissionGuard.ts";
import type {
  A4AcpInstructionsInput,
  A4AcpInstructionsOutput,
  A4ActiveVersionPointer,
  A4BeforeSpawnInput,
  A4BeforeSpawnPatch,
  A4CapabilityId,
  A4ForkHeadInput,
  A4JsonObject,
  A4McpExecutionEvent,
  A4McpOperationName,
  A4McpTextBlock,
  A4McpTextView,
  A4McpToolResult,
  A4MutationOutcome,
  A4NormalizedPluginPermissionsV2,
  A4PermissionRiskLevel,
  A4PluginContributionsSnapshot,
  A4PluginLogger,
  A4PluginManifestV2,
  A4PluginPanelManifestEntry,
  A4PluginTrustTier,
  A4RewindByTimestampInput,
  A4RpcInvocationContext,
} from "./PluginTypes.ts";
import {
  createA4PluginWorkerHost,
  type A4McpOperationExecutor,
  type A4PluginWorkerHost,
} from "./WorkerHost.ts";

const MAX_INSTRUCTIONS_OUTPUT_BYTES = 64 * 1024;
const OFFICIAL_PLUGIN_IDS: ReadonlySet<string> = new Set([
  "antigravity-native-rewind",
  "antigravity-native-fork",
  "a4-orchestration",
  "a4-token-diet",
  "a4-context-inspector",
]);
const DEFAULT_BUNDLED_PLUGIN_IDS = [
  "a4-orchestration",
  "a4-token-diet",
  "a4-context-inspector",
] as const;
const CONTRIBUTION_CAPABILITIES: ReadonlySet<string> = new Set([
  "harness.session.defaults",
  "harness.instructions",
  "mcp.catalog.visibility",
  "mcp.catalog.presentation",
  "mcp.results.transform",
  "mcp.results.observe",
  "mcp.tools.register",
  "mcp.operations.invoke",
]);

function detectBundledA4PluginsDir(): string | undefined {
  const resourcesPath = (process as NodeJS.Process & { readonly resourcesPath?: string })
    .resourcesPath;
  if (typeof resourcesPath === "string" && resourcesPath.trim().length > 0) {
    const candidate = NodePath.join(resourcesPath, "a4-plugins");
    if (NodeFS.existsSync(candidate)) {
      return candidate;
    }
  }
  let current = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = NodePath.join(current, "a4-plugins");
    if (NodeFS.existsSync(candidate)) {
      return candidate;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

async function copyBundledPluginFiles(sourceDir: string, targetDir: string): Promise<void> {
  await NodeFSP.mkdir(targetDir, { recursive: true });
  const entries = await NodeFSP.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "src" || entry.name === "tsconfig.json" || entry.name === "node_modules") {
      continue;
    }
    const from = NodePath.join(sourceDir, entry.name);
    const to = NodePath.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await copyBundledPluginFiles(from, to);
    } else if (entry.isFile()) {
      await NodeFSP.copyFile(from, to);
    }
  }
}

async function bootstrapBundledDefaultPluginsIfNeeded(
  targetPluginsDir: string,
  a4RootDir: string,
): Promise<void> {
  const bundledDir = detectBundledA4PluginsDir();
  if (bundledDir === undefined) return;

  const rawRecord = await readRawStateRecord(a4RootDir);
  const bootstrapped = new Set<string>(
    Array.isArray(rawRecord.bootstrappedPlugins)
      ? rawRecord.bootstrappedPlugins.filter((id): id is string => typeof id === "string")
      : [],
  );
  let recordChanged = false;

  for (const pluginId of DEFAULT_BUNDLED_PLUGIN_IDS) {
    const sourceDir = NodePath.join(bundledDir, pluginId);
    const manifestPath = NodePath.join(sourceDir, "manifest.json");
    if (!NodeFS.existsSync(manifestPath)) continue;

    let bundledVersion: string | undefined;
    try {
      const parsed: unknown = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8"));
      if (isPlainRecord(parsed) && typeof parsed.version === "string" && parsed.version.trim()) {
        bundledVersion = parsed.version.trim();
      }
    } catch {
      continue;
    }
    if (bundledVersion === undefined) continue;

    const slotDir = NodePath.join(targetPluginsDir, pluginId);
    const activeJsonPath = NodePath.join(slotDir, "active.json");
    const slotExists = NodeFS.existsSync(slotDir);

    let shouldInstallManagedCopy = false;
    if (!slotExists) {
      if (!bootstrapped.has(pluginId)) {
        shouldInstallManagedCopy = true;
      }
    } else if (NodeFS.existsSync(activeJsonPath)) {
      try {
        const activeRaw: unknown = JSON.parse(await NodeFSP.readFile(activeJsonPath, "utf8"));
        if (isPlainRecord(activeRaw)) {
          if (
            activeRaw.mode === "link" &&
            typeof activeRaw.linkPath === "string" &&
            !NodeFS.existsSync(activeRaw.linkPath)
          ) {
            shouldInstallManagedCopy = true;
          } else if (
            activeRaw.mode === "managed" &&
            typeof activeRaw.version === "string" &&
            activeRaw.version !== bundledVersion &&
            !NodeFS.existsSync(NodePath.join(slotDir, "versions", bundledVersion))
          ) {
            shouldInstallManagedCopy = true;
          }
        }
      } catch {
        // Leave user-managed active.json untouched on parse error.
      }
    }

    if (shouldInstallManagedCopy) {
      const versionDir = NodePath.join(slotDir, "versions", bundledVersion);
      await copyBundledPluginFiles(sourceDir, versionDir);
      const pointer: A4ActiveVersionPointer = {
        version: bundledVersion,
        mode: "managed",
      };
      await NodeFSP.writeFile(activeJsonPath, `${JSON.stringify(pointer, null, 2)}\n`, "utf8");
    }

    if (!bootstrapped.has(pluginId)) {
      bootstrapped.add(pluginId);
      recordChanged = true;
    }
  }

  if (recordChanged) {
    rawRecord.bootstrappedPlugins = [...bootstrapped];
    await writeRawStateRecordAtomic(a4RootDir, rawRecord);
  }
}

export interface A4ActivePluginPanelInfo {
  readonly pluginId: string;
  readonly pluginName: string;
  readonly pluginVersion: string;
  readonly panelId: string;
  readonly title: string;
  readonly icon?: string;
  readonly shortcut?: string;
  readonly commandTitle?: string;
  readonly searchTerms?: ReadonlyArray<string>;
}

export interface A4PluginHookHealth {
  readonly capability: string;
  readonly consecutiveFailures: number;
  readonly tripped: boolean;
  readonly drivers: ReadonlyArray<string>;
}

export interface A4PluginRuntimeSnapshot {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly riskLevel: A4PermissionRiskLevel;
  readonly trustTier: A4PluginTrustTier;
  readonly mode: "managed" | "link" | "legacy";
  readonly directory: string;
  readonly capabilities: Readonly<Record<string, string>>;
  readonly permissions: A4NormalizedPluginPermissionsV2;
  readonly panels?: ReadonlyArray<A4PluginPanelManifestEntry>;
  readonly configSchema?: Readonly<Record<string, unknown>>;
  readonly config: Readonly<Record<string, unknown>>;
  readonly workerStatus: "running" | "degraded";
  readonly hooks: ReadonlyArray<A4PluginHookHealth>;
}

export interface LoadedA4PluginV2 {
  readonly manifest: A4PluginManifestV2;
  readonly directory: string;
  readonly entryPath: string;
  readonly pluginDataDir: string;
  readonly riskLevel: A4PermissionRiskLevel;
  readonly trustTier: A4PluginTrustTier;
  readonly pointer?: A4ActiveVersionPointer;
  readonly host: A4PluginWorkerHost;
}

export interface A4StateFile {
  readonly disabledPlugins?: ReadonlyArray<string>;
  readonly pluginOrder?: ReadonlyArray<string>;
  readonly configs?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface A4PluginManagerOptions {
  readonly setupTimeoutMs?: number;
  readonly transformTimeoutMs?: number;
  readonly mutationTimeoutMs?: number;
  readonly maxConsecutiveFailures?: number;
  readonly enableNodePermissionFlag?: boolean;
  readonly homeDir?: string;
  readonly dataRootDir?: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly logger?: Partial<A4PluginLogger>;
}

export interface A4LoadedPluginContributionEntry {
  readonly pluginId: string;
  readonly version: string;
  readonly trustTier: A4PluginTrustTier;
  readonly manifest: A4PluginManifestV2;
  readonly contributions: A4PluginContributionsSnapshot;
  readonly config: Readonly<Record<string, unknown>>;
}

export interface A4PluginManager {
  readonly loadFromDirectory: (pluginsDir?: string) => Promise<ReadonlyArray<LoadedA4PluginV2>>;
  readonly getLoadedPlugins: () => ReadonlyArray<LoadedA4PluginV2>;
  readonly getPluginSnapshots: () => ReadonlyArray<A4PluginRuntimeSnapshot>;
  readonly getContributionsGeneration: () => number;
  readonly getPluginContributions: () => ReadonlyArray<A4LoadedPluginContributionEntry>;
  readonly reloadAll: () => Promise<ReadonlyArray<LoadedA4PluginV2>>;
  readonly setPluginEnabled: (pluginId: string, enabled: boolean) => Promise<void>;
  readonly updatePluginConfig: (
    pluginId: string,
    config: Readonly<Record<string, unknown>>,
  ) => Promise<Readonly<Record<string, unknown>>>;
  readonly hasDriverCapability: (capability: A4CapabilityId, driver?: string) => boolean;
  readonly runRewindByTimestamp: (input: A4RewindByTimestampInput) => Promise<A4MutationOutcome>;
  readonly runForkHead: (input: A4ForkHeadInput) => Promise<A4MutationOutcome>;
  readonly runBeforeSpawn: (input: A4BeforeSpawnInput) => Promise<A4BeforeSpawnPatch | undefined>;
  readonly runTransformAcpInstructions: (
    input: A4AcpInstructionsInput,
  ) => Promise<A4AcpInstructionsOutput>;
  readonly runMcpTool: (input: {
    readonly pluginId: string;
    readonly name: string;
    readonly input: A4JsonObject;
    readonly deadlineMs: number;
    readonly allowedOperations: ReadonlyArray<A4McpOperationName>;
    readonly signal?: AbortSignal;
    readonly onOperation: A4McpOperationExecutor;
  }) => Promise<A4McpToolResult>;
  readonly runTransformModelText: (input: {
    readonly pluginId: string;
    readonly handlerId: string;
    readonly view: A4McpTextView;
    readonly timeoutMs?: number;
  }) => Promise<ReadonlyArray<A4McpTextBlock>>;
  readonly runObserveExecution: (input: {
    readonly pluginId: string;
    readonly handlerId: string;
    readonly event: A4McpExecutionEvent;
  }) => void;
  readonly listActivePanels: () => ReadonlyArray<A4ActivePluginPanelInfo>;
  readonly readPanelBundle: (
    pluginId: string,
    panelId: string,
  ) => Promise<{
    readonly pluginId: string;
    readonly panelId: string;
    readonly version: string;
    readonly code: string;
  }>;
  readonly invokePluginRpc: (input: {
    readonly pluginId: string;
    readonly method: string;
    readonly params: Readonly<Record<string, unknown>>;
    readonly rpcContext?: A4RpcInvocationContext;
    readonly stateDir?: string;
  }) => Promise<unknown>;
  readonly dispose: () => Promise<void>;
}

const defaultLogger: A4PluginLogger = {
  info: (message, detail) => {
    Effect.runSync(
      detail === undefined
        ? Effect.logInfo(`[a4-plugins] ${message}`)
        : Effect.logInfo(`[a4-plugins] ${message}`, detail),
    );
  },
  warn: (message, detail) => {
    Effect.runSync(
      detail === undefined
        ? Effect.logWarning(`[a4-plugins] ${message}`)
        : Effect.logWarning(`[a4-plugins] ${message}`, detail),
    );
  },
  error: (message, detail) => {
    Effect.runSync(
      detail === undefined
        ? Effect.logError(`[a4-plugins] ${message}`)
        : Effect.logError(`[a4-plugins] ${message}`, detail),
    );
  },
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateA4PluginConfig(
  configSchema: Readonly<Record<string, unknown>> | undefined,
  rawConfig: unknown,
):
  | { readonly ok: true; readonly config: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(rawConfig)) {
    return { ok: false, reason: "Plugin config must be a JSON object" };
  }
  if (configSchema === undefined || !isPlainRecord(configSchema.properties)) {
    return { ok: true, config: { ...rawConfig } };
  }

  const properties = configSchema.properties;
  const allowAdditional = configSchema.additionalProperties !== false;

  for (const [key, value] of Object.entries(rawConfig)) {
    const propSchema = properties[key];
    if (propSchema === undefined) {
      if (!allowAdditional) {
        return { ok: false, reason: `Unknown config property "${key}"` };
      }
      continue;
    }
    if (!isPlainRecord(propSchema)) {
      continue;
    }

    if (Array.isArray(propSchema.enum)) {
      if (!propSchema.enum.includes(value)) {
        return {
          ok: false,
          reason: `Config property "${key}" must be one of: ${propSchema.enum.map(String).join(", ")}`,
        };
      }
    }

    const declaredType = typeof propSchema.type === "string" ? propSchema.type : undefined;
    if (declaredType === "boolean" && typeof value !== "boolean") {
      return { ok: false, reason: `Config property "${key}" must be a boolean` };
    }
    if (declaredType === "string" && typeof value !== "string") {
      return { ok: false, reason: `Config property "${key}" must be a string` };
    }
    if (declaredType === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { ok: false, reason: `Config property "${key}" must be a finite number` };
      }
      if (typeof propSchema.minimum === "number" && value < propSchema.minimum) {
        return { ok: false, reason: `Config property "${key}" must be >= ${propSchema.minimum}` };
      }
      if (typeof propSchema.maximum === "number" && value > propSchema.maximum) {
        return { ok: false, reason: `Config property "${key}" must be <= ${propSchema.maximum}` };
      }
    }
    if (declaredType === "integer") {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        return { ok: false, reason: `Config property "${key}" must be an integer` };
      }
      if (typeof propSchema.minimum === "number" && value < propSchema.minimum) {
        return { ok: false, reason: `Config property "${key}" must be >= ${propSchema.minimum}` };
      }
      if (typeof propSchema.maximum === "number" && value > propSchema.maximum) {
        return { ok: false, reason: `Config property "${key}" must be <= ${propSchema.maximum}` };
      }
    }
    if (declaredType === "array" && !Array.isArray(value)) {
      return { ok: false, reason: `Config property "${key}" must be an array` };
    }
    if (declaredType === "object" && !isPlainRecord(value)) {
      return { ok: false, reason: `Config property "${key}" must be an object` };
    }
  }

  if (Array.isArray(configSchema.required)) {
    for (const reqKey of configSchema.required) {
      if (typeof reqKey !== "string") continue;
      if (!Object.hasOwn(rawConfig, reqKey)) {
        const propSchema = properties[reqKey];
        const hasDefault = isPlainRecord(propSchema) && Object.hasOwn(propSchema, "default");
        if (!hasDefault) {
          return { ok: false, reason: `Missing required config property "${reqKey}"` };
        }
      }
    }
  }

  return { ok: true, config: { ...rawConfig } };
}

async function readRawStateRecord(a4RootDir: string): Promise<Record<string, unknown>> {
  const statePath = NodePath.join(a4RootDir, "state.json");
  try {
    const rawText = await NodeFSP.readFile(statePath, "utf8");
    const parsed: unknown = JSON.parse(rawText);
    return isPlainRecord(parsed) ? { ...parsed } : {};
  } catch {
    return {};
  }
}

async function writeRawStateRecordAtomic(
  a4RootDir: string,
  record: Record<string, unknown>,
): Promise<void> {
  const statePath = NodePath.join(a4RootDir, "state.json");
  await NodeFSP.mkdir(a4RootDir, { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  await NodeFSP.writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  await NodeFSP.rename(tmpPath, statePath);
}

export function resolveDefaultA4PluginsDir(overrideDir?: string, homeDir?: string): string {
  const explicit = overrideDir?.trim();
  if (explicit) return NodePath.resolve(explicit);
  const envDir = process.env.A4_PLUGINS_DIR?.trim() || process.env.T4_PLUGINS_DIR?.trim();
  if (envDir) return NodePath.resolve(envDir);
  return NodePath.join(homeDir ?? NodeOS.homedir(), ".a4", "plugins");
}

async function readStateFile(a4RootDir: string): Promise<A4StateFile> {
  const statePath = NodePath.join(a4RootDir, "state.json");
  try {
    const rawText = await NodeFSP.readFile(statePath, "utf8");
    const parsed: unknown = JSON.parse(rawText);
    if (!isPlainRecord(parsed)) return {};
    const disabledPlugins = Array.isArray(parsed.disabledPlugins)
      ? parsed.disabledPlugins.filter((id): id is string => typeof id === "string")
      : undefined;
    const pluginOrder = Array.isArray(parsed.pluginOrder)
      ? parsed.pluginOrder.filter((id): id is string => typeof id === "string")
      : undefined;
    const configs: Record<string, Record<string, unknown>> = {};
    if (isPlainRecord(parsed.configs)) {
      for (const [key, val] of Object.entries(parsed.configs)) {
        if (isPlainRecord(val)) {
          configs[key] = val;
        }
      }
    }
    return {
      ...(disabledPlugins === undefined ? {} : { disabledPlugins }),
      ...(pluginOrder === undefined ? {} : { pluginOrder }),
      configs,
    };
  } catch {
    return {};
  }
}

function createPluginKvStore(pluginDataDir: string) {
  const storageFile = NodePath.join(pluginDataDir, "storage.json");
  let cache: Record<string, unknown> | undefined;
  let writeChain = Promise.resolve();

  const ensureLoaded = async (): Promise<Record<string, unknown>> => {
    if (cache !== undefined) return cache;
    try {
      const text = await NodeFSP.readFile(storageFile, "utf8");
      const parsed: unknown = JSON.parse(text);
      cache = isPlainRecord(parsed) ? { ...parsed } : {};
    } catch {
      cache = {};
    }
    return cache;
  };

  const persist = (snapshot: Record<string, unknown>): Promise<void> => {
    const next = writeChain.then(async () => {
      await NodeFSP.mkdir(pluginDataDir, { recursive: true });
      const tmpPath = `${storageFile}.tmp`;
      await NodeFSP.writeFile(tmpPath, JSON.stringify(snapshot, null, 2), "utf8");
      await NodeFSP.rename(tmpPath, storageFile);
    });
    writeChain = next.catch(() => {});
    return next;
  };

  return {
    get: async (key: string): Promise<unknown> => {
      const data = await ensureLoaded();
      return Object.hasOwn(data, key) ? data[key] : null;
    },
    set: async (key: string, value: unknown): Promise<void> => {
      const data = await ensureLoaded();
      data[key] = value;
      await persist({ ...data });
    },
    delete: async (key: string): Promise<void> => {
      const data = await ensureLoaded();
      delete data[key];
      await persist({ ...data });
    },
  };
}

export function createA4PluginManager(options?: A4PluginManagerOptions): A4PluginManager {
  const homeDir = options?.homeDir ?? NodeOS.homedir();
  const logger: A4PluginLogger = {
    info: options?.logger?.info ?? defaultLogger.info,
    warn: options?.logger?.warn ?? defaultLogger.warn,
    error: options?.logger?.error ?? defaultLogger.error,
  };

  let loadedPlugins: Array<LoadedA4PluginV2> = [];
  let stateSnapshot: A4StateFile = {};
  let lastLoadedDir: string | undefined;
  let contributionsGeneration = 0;

  const disposeCurrentPlugins = async (): Promise<void> => {
    const current = loadedPlugins.splice(0);
    await Promise.all(
      current.map(async (plugin) => {
        try {
          await plugin.host.dispose();
        } catch {}
      }),
    );
  };

  const sortLoadedPlugins = (
    items: Array<LoadedA4PluginV2>,
    order: ReadonlyArray<string> | undefined,
  ): Array<LoadedA4PluginV2> => {
    if (!order || order.length === 0) {
      return items.toSorted((a, b) => a.manifest.id.localeCompare(b.manifest.id));
    }
    const orderMap = new Map(order.map((id, idx) => [id, idx]));
    return items.toSorted((a, b) => {
      const rankA = orderMap.get(a.manifest.id);
      const rankB = orderMap.get(b.manifest.id);
      if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
      if (rankA !== undefined) return -1;
      if (rankB !== undefined) return 1;
      return a.manifest.id.localeCompare(b.manifest.id);
    });
  };

  const loadSingleSlot = async (
    slotDir: string,
    dataBaseDir: string,
    disabledSet: ReadonlySet<string>,
  ): Promise<LoadedA4PluginV2 | undefined> => {
    const active = await resolveActivePluginDirectory(slotDir);
    if (active === undefined) {
      return undefined;
    }

    const manifestPath = NodePath.join(active.directory, "manifest.json");
    let rawManifestText: string;
    try {
      rawManifestText = await NodeFSP.readFile(manifestPath, "utf8");
    } catch {
      return undefined;
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawManifestText);
    } catch (cause) {
      logger.warn(`Skipping plugin at ${active.directory}: invalid JSON in manifest.json`, cause);
      return undefined;
    }

    const parsed = parseA4PluginManifest(rawJson, { homeDir });
    if (!parsed.ok) {
      logger.warn(`Skipping plugin at ${active.directory}: invalid manifest (${parsed.reason})`);
      return undefined;
    }

    const manifest = parsed.manifest;
    if (disabledSet.has(manifest.id)) {
      return undefined;
    }

    let realPluginDir: string;
    try {
      realPluginDir = await NodeFSP.realpath(active.directory);
    } catch (cause) {
      logger.warn(`Skipping plugin "${manifest.id}": unable to resolve plugin directory`, cause);
      return undefined;
    }

    if (NodePath.isAbsolute(manifest.entry)) {
      logger.warn(
        `Skipping plugin "${manifest.id}": entry "${manifest.entry}" escapes plugin directory`,
      );
      return undefined;
    }

    const candidateEntry = NodePath.resolve(realPluginDir, manifest.entry);
    if (!isPathWithinRootsSync(candidateEntry, [realPluginDir])) {
      logger.warn(
        `Skipping plugin "${manifest.id}": entry "${manifest.entry}" escapes plugin directory`,
      );
      return undefined;
    }

    let realEntryPath: string;
    try {
      realEntryPath = await NodeFSP.realpath(candidateEntry);
    } catch (cause) {
      logger.warn(`Skipping plugin "${manifest.id}": entry "${manifest.entry}" not found`, cause);
      return undefined;
    }

    if (
      realEntryPath === realPluginDir ||
      !realEntryPath.startsWith(`${realPluginDir}${NodePath.sep}`)
    ) {
      logger.warn(
        `Skipping plugin "${manifest.id}": entry symlink "${manifest.entry}" resolves outside plugin directory`,
      );
      return undefined;
    }

    const safeDataSegment = manifest.id.replace(/[^a-zA-Z0-9._-]/g, "_");
    const pluginDataDir = NodePath.join(dataBaseDir, safeDataSegment);
    await NodeFSP.mkdir(pluginDataDir, { recursive: true });

    const baseRoots = resolveAllowedFsRoots({
      pluginDirectory: realPluginDir,
      pluginDataDir,
      permissions: manifest.permissions,
      homeDir,
    });

    const formatPluginLog = (msg: string) =>
      msg.startsWith(`Plugin "`) ||
      msg.startsWith("Circuit breaker ") ||
      msg.startsWith(`[${manifest.id}]`)
        ? msg
        : `[${manifest.id}] ${msg}`;
    const pluginLogger: A4PluginLogger = {
      info: (msg, detail) => logger.info(formatPluginLog(msg), detail),
      warn: (msg, detail) => logger.warn(formatPluginLog(msg), detail),
      error: (msg, detail) => logger.error(formatPluginLog(msg), detail),
    };

    const kvStore = createPluginKvStore(pluginDataDir);
    const workerHost = createA4PluginWorkerHost({
      pluginId: manifest.id,
      entryPath: realEntryPath,
      grantedCapabilities: Object.keys(manifest.capabilities),
      initialReadRoots: baseRoots.readRoots,
      initialWriteRoots: baseRoots.writeRoots,
      ...(options?.setupTimeoutMs === undefined ? {} : { setupTimeoutMs: options.setupTimeoutMs }),
      ...(options?.transformTimeoutMs === undefined
        ? {}
        : { transformTimeoutMs: options.transformTimeoutMs }),
      ...(options?.mutationTimeoutMs === undefined
        ? {}
        : { mutationTimeoutMs: options.mutationTimeoutMs }),
      ...(options?.maxConsecutiveFailures === undefined
        ? {}
        : { maxConsecutiveFailures: options.maxConsecutiveFailures }),
      ...(options?.enableNodePermissionFlag === undefined
        ? {}
        : { enableNodePermissionFlag: options.enableNodePermissionFlag }),
      callbacks: {
        logger: pluginLogger,
        getConfig: () => ({ ...stateSnapshot.configs?.[manifest.id] }),
        storageGet: kvStore.get,
        storageSet: kvStore.set,
        storageDelete: kvStore.delete,
        workspaceRead: (relativePath, invocation) =>
          executeGuardedWorkspaceRead({
            permissions: manifest.permissions,
            workspaceRoot: invocation?.workspaceRoot,
            relativePath,
          }),
        workspaceWrite: (relativePath, content, invocation) =>
          executeGuardedWorkspaceWrite({
            permissions: manifest.permissions,
            workspaceRoot: invocation?.workspaceRoot,
            relativePath,
            content,
          }),
        guardedFetch: (url, init) =>
          executeGuardedFetch({
            permissions: manifest.permissions,
            url,
            ...(init === undefined ? {} : { init }),
            ...(options?.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
          }),
      },
    });

    try {
      await workerHost.start();
    } catch (cause) {
      logger.warn(`Skipping plugin "${manifest.id}": setup() failed`, cause);
      await workerHost.dispose().catch(() => {});
      return undefined;
    }

    const isSymlinkSlot = (() => {
      try {
        return NodeFS.lstatSync(slotDir).isSymbolicLink();
      } catch {
        return false;
      }
    })();

    const trustTier: A4PluginTrustTier =
      active.pointer?.mode === "link" || isSymlinkSlot
        ? "local-dev"
        : OFFICIAL_PLUGIN_IDS.has(manifest.id)
          ? "official"
          : "community";

    return {
      manifest,
      directory: realPluginDir,
      entryPath: realEntryPath,
      pluginDataDir: canonicalizeTargetPathSync(pluginDataDir),
      riskLevel: classifyPermissionRisk(manifest.permissions),
      trustTier,
      ...(active.pointer === undefined ? {} : { pointer: active.pointer }),
      host: workerHost,
    };
  };

  const buildCallScope = (
    plugin: LoadedA4PluginV2,
    driver: string,
    profileDirectory: string | undefined,
  ) => {
    const resolved = resolveAllowedFsRoots({
      pluginDirectory: plugin.directory,
      pluginDataDir: plugin.pluginDataDir,
      permissions: plugin.manifest.permissions,
      driver,
      ...(profileDirectory === undefined ? {} : { profileDirectory }),
      homeDir,
    });
    for (const writeRoot of resolved.writeRoots) {
      try {
        NodeFS.mkdirSync(writeRoot, { recursive: true });
      } catch {}
    }
    return {
      callReadRoots: resolved.readRoots,
      callWriteRoots: resolved.writeRoots,
    };
  };

  const loadFromDirectoryImpl = async (
    overrideDir?: string,
  ): Promise<ReadonlyArray<LoadedA4PluginV2>> => {
    await disposeCurrentPlugins();
    lastLoadedDir = overrideDir;
    const targetDir = resolveDefaultA4PluginsDir(overrideDir, homeDir);
    const a4RootDir = NodePath.dirname(targetDir);
    if (
      overrideDir === undefined &&
      !options?.homeDir &&
      !process.env.A4_PLUGINS_DIR?.trim() &&
      !process.env.T4_PLUGINS_DIR?.trim() &&
      !process.env.VITEST
    ) {
      await bootstrapBundledDefaultPluginsIfNeeded(targetDir, a4RootDir).catch((cause) => {
        logger.warn("Failed to bootstrap bundled default A4 plugins", cause);
      });
    }
    stateSnapshot = await readStateFile(a4RootDir);
    const disabledSet = new Set(stateSnapshot.disabledPlugins ?? []);

    const dataBaseDir =
      options?.dataRootDir ??
      (overrideDir !== undefined
        ? NodePath.join(targetDir, ".a4-plugin-data")
        : NodePath.join(a4RootDir, "plugin-data"));

    let entries: Array<import("node:fs").Dirent>;
    try {
      entries = await NodeFSP.readdir(targetDir, { withFileTypes: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        return [];
      }
      logger.warn(`Unable to scan plugins directory ${targetDir}`, cause);
      return [];
    }

    const sortedEntries = entries.toSorted((a, b) => a.name.localeCompare(b.name));
    const candidates: Array<LoadedA4PluginV2> = [];
    const seenIds = new Set<string>();

    for (const entry of sortedEntries) {
      if (entry.name.startsWith(".")) continue;
      const entryPath = NodePath.join(targetDir, entry.name);
      if (!entry.isDirectory()) {
        if (!entry.isSymbolicLink()) continue;
        try {
          const stat = await NodeFSP.stat(entryPath);
          if (!stat.isDirectory()) continue;
        } catch {
          continue;
        }
      }
      const loaded = await loadSingleSlot(entryPath, dataBaseDir, disabledSet);
      if (loaded !== undefined) {
        if (seenIds.has(loaded.manifest.id)) {
          logger.warn(`Skipping duplicate plugin id "${loaded.manifest.id}" at ${entryPath}`);
          await loaded.host.dispose().catch(() => {});
          continue;
        }
        seenIds.add(loaded.manifest.id);
        candidates.push(loaded);
      }
    }

    loadedPlugins = sortLoadedPlugins(candidates, stateSnapshot.pluginOrder);
    contributionsGeneration += 1;
    if (loadedPlugins.length > 0) {
      logger.info(
        `Loaded ${loadedPlugins.length} A4 plugin(s): ${loadedPlugins
          .map((plugin) => `${plugin.manifest.id}@${plugin.manifest.version}`)
          .join(", ")}`,
      );
    }
    return loadedPlugins;
  };

  const resolvePluginManifestForConfig = async (
    pluginId: string,
    targetDir: string,
  ): Promise<A4PluginManifestV2 | undefined> => {
    const loaded = loadedPlugins.find((plugin) => plugin.manifest.id === pluginId);
    if (loaded !== undefined) {
      return loaded.manifest;
    }
    const slotDir = NodePath.join(targetDir, pluginId);
    const active = await resolveActivePluginDirectory(slotDir);
    if (active === undefined) {
      return undefined;
    }
    try {
      const rawText = await NodeFSP.readFile(
        NodePath.join(active.directory, "manifest.json"),
        "utf8",
      );
      const parsed = parseA4PluginManifest(JSON.parse(rawText), { homeDir });
      return parsed.ok ? parsed.manifest : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    loadFromDirectory: loadFromDirectoryImpl,

    getLoadedPlugins: () => loadedPlugins,

    getContributionsGeneration: () => contributionsGeneration,

    getPluginContributions: () =>
      loadedPlugins.map((plugin) => ({
        pluginId: plugin.manifest.id,
        version: plugin.manifest.version,
        trustTier: plugin.trustTier,
        manifest: plugin.manifest,
        contributions: plugin.host.getRegistrations().contributions,
        config: { ...stateSnapshot.configs?.[plugin.manifest.id] },
      })),

    getPluginSnapshots: (): ReadonlyArray<A4PluginRuntimeSnapshot> =>
      loadedPlugins.map((plugin) => {
        const regs = plugin.host.getRegistrations();
        const hooks: Array<A4PluginHookHealth> = Object.keys(plugin.manifest.capabilities).map(
          (capability) => {
            let drivers: ReadonlyArray<string> = [];
            if (capability === "provider.rewind.byTimestamp") {
              drivers = regs.rewindDrivers;
            } else if (capability === "provider.fork.head") {
              drivers = regs.forkDrivers;
            } else if (capability === "provider.beforeSpawn") {
              drivers = regs.beforeSpawnDrivers;
            }
            return {
              capability,
              consecutiveFailures: plugin.host.getConsecutiveFailures(capability),
              tripped: plugin.host.isHookTripped(capability),
              drivers,
            };
          },
        );
        const mode: "managed" | "link" | "legacy" =
          plugin.pointer?.mode === "link"
            ? "link"
            : plugin.pointer?.mode === "managed"
              ? "managed"
              : "legacy";
        return {
          id: plugin.manifest.id,
          name: plugin.manifest.name,
          version: plugin.manifest.version,
          ...(plugin.manifest.description === undefined
            ? {}
            : { description: plugin.manifest.description }),
          ...(plugin.manifest.author === undefined ? {} : { author: plugin.manifest.author }),
          ...(plugin.manifest.homepage === undefined ? {} : { homepage: plugin.manifest.homepage }),
          riskLevel: plugin.riskLevel,
          trustTier: plugin.trustTier,
          mode,
          directory: plugin.directory,
          capabilities: plugin.manifest.capabilities,
          permissions: plugin.manifest.permissions,
          ...(plugin.manifest.panels === undefined ? {} : { panels: plugin.manifest.panels }),
          ...(plugin.manifest.configSchema === undefined
            ? {}
            : { configSchema: plugin.manifest.configSchema }),
          config: { ...stateSnapshot.configs?.[plugin.manifest.id] },
          workerStatus: hooks.some((hook) => hook.tripped) ? "degraded" : "running",
          hooks,
        };
      }),

    reloadAll: () => loadFromDirectoryImpl(lastLoadedDir),

    async setPluginEnabled(pluginId, enabled) {
      const targetDir = resolveDefaultA4PluginsDir(lastLoadedDir, homeDir);
      const a4RootDir = NodePath.dirname(targetDir);
      const raw = await readRawStateRecord(a4RootDir);
      const existingDisabled = Array.isArray(raw.disabledPlugins)
        ? raw.disabledPlugins.filter((id): id is string => typeof id === "string")
        : [];
      const nextSet = new Set(existingDisabled);
      if (enabled) {
        nextSet.delete(pluginId);
      } else {
        nextSet.add(pluginId);
      }
      await writeRawStateRecordAtomic(a4RootDir, {
        ...raw,
        disabledPlugins: [...nextSet],
      });
      await loadFromDirectoryImpl(lastLoadedDir);
    },

    async updatePluginConfig(pluginId, config) {
      const targetDir = resolveDefaultA4PluginsDir(lastLoadedDir, homeDir);
      const a4RootDir = NodePath.dirname(targetDir);
      const manifest = await resolvePluginManifestForConfig(pluginId, targetDir);
      const validated = validateA4PluginConfig(manifest?.configSchema, config);
      if (!validated.ok) {
        throw new Error(validated.reason);
      }
      const raw = await readRawStateRecord(a4RootDir);
      const existingConfigs = isPlainRecord(raw.configs) ? { ...raw.configs } : {};
      existingConfigs[pluginId] = validated.config;
      await writeRawStateRecordAtomic(a4RootDir, {
        ...raw,
        configs: existingConfigs,
      });
      stateSnapshot = {
        ...stateSnapshot,
        configs: {
          ...stateSnapshot.configs,
          [pluginId]: validated.config,
        },
      };
      const loaded = loadedPlugins.find((item) => item.manifest.id === pluginId);
      const hasContributionCap =
        loaded !== undefined &&
        Object.keys(loaded.manifest.capabilities).some((cap) => CONTRIBUTION_CAPABILITIES.has(cap));
      if (hasContributionCap) {
        await loadFromDirectoryImpl(lastLoadedDir);
      }
      return validated.config;
    },

    hasDriverCapability(capability, driver) {
      return loadedPlugins.some((plugin) => plugin.host.hasDriverHandler(capability, driver));
    },

    async runRewindByTimestamp(input) {
      const normalizedProfile =
        input.profileDirectory.trim().length > 0
          ? canonicalizeTargetPathSync(input.profileDirectory)
          : input.profileDirectory;
      const normalizedInput = { ...input, profileDirectory: normalizedProfile };
      for (const plugin of loadedPlugins) {
        if (!plugin.host.hasDriverHandler("provider.rewind.byTimestamp", input.driver)) {
          continue;
        }
        const scope = buildCallScope(plugin, input.driver, normalizedProfile);
        const outcome = await plugin.host.runRewindByTimestamp(normalizedInput, scope);
        if (outcome.status !== "declined") {
          return outcome;
        }
      }
      return { status: "declined" };
    },

    async runForkHead(input) {
      const normalizedProfile =
        input.profileDirectory.trim().length > 0
          ? canonicalizeTargetPathSync(input.profileDirectory)
          : input.profileDirectory;
      const normalizedInput = { ...input, profileDirectory: normalizedProfile };
      for (const plugin of loadedPlugins) {
        if (!plugin.host.hasDriverHandler("provider.fork.head", input.driver)) {
          continue;
        }
        const scope = buildCallScope(plugin, input.driver, normalizedProfile);
        const outcome = await plugin.host.runForkHead(normalizedInput, scope);
        if (outcome.status !== "declined") {
          return outcome;
        }
      }
      return { status: "declined" };
    },

    async runBeforeSpawn(input) {
      const prependArgs: Array<string> = [];
      const appendArgs: Array<string> = [];
      const mergedEnv: Record<string, string> = {};
      const envOwners = new Map<string, string>();
      let touched = false;

      for (const plugin of loadedPlugins) {
        if (!plugin.host.hasDriverHandler("provider.beforeSpawn", input.driver)) {
          continue;
        }
        const patch = await plugin.host.runBeforeSpawn(input);
        if (patch === undefined) continue;
        if (patch.prependArgs && patch.prependArgs.length > 0) {
          prependArgs.push(...patch.prependArgs);
          touched = true;
        }
        if (patch.appendArgs && patch.appendArgs.length > 0) {
          appendArgs.push(...patch.appendArgs);
          touched = true;
        }
        if (patch.env) {
          for (const [key, val] of Object.entries(patch.env)) {
            const existingOwner = envOwners.get(key);
            if (existingOwner !== undefined && mergedEnv[key] !== val) {
              logger.warn(
                `Ignoring conflicting beforeSpawn env "${key}" from plugin "${plugin.manifest.id}" (already set by "${existingOwner}")`,
              );
              continue;
            }
            envOwners.set(key, plugin.manifest.id);
            mergedEnv[key] = val;
            touched = true;
          }
        }
      }

      if (!touched) return undefined;
      return {
        ...(prependArgs.length === 0 ? {} : { prependArgs }),
        ...(appendArgs.length === 0 ? {} : { appendArgs }),
        ...(Object.keys(mergedEnv).length === 0 ? {} : { env: mergedEnv }),
      };
    },

    async runTransformAcpInstructions(input) {
      let currentSections = input.sections;
      for (const plugin of loadedPlugins) {
        if (!plugin.host.hasDriverHandler("harness.acp.instructions")) {
          continue;
        }
        const output = await plugin.host.runTransformAcpInstructions({
          ...input,
          sections: currentSections,
        });
        const totalBytes = output.sections.reduce(
          (acc, sec) => acc + Buffer.byteLength(sec.content, "utf8"),
          0,
        );
        if (totalBytes > MAX_INSTRUCTIONS_OUTPUT_BYTES) {
          logger.warn(
            `Skipping oversized instructions output (${totalBytes}B) from plugin "${plugin.manifest.id}"`,
          );
          continue;
        }
        currentSections = output.sections;
      }
      return { sections: currentSections };
    },

    async runMcpTool(input) {
      const plugin = loadedPlugins.find((item) => item.manifest.id === input.pluginId);
      if (!plugin) {
        return {
          ok: false,
          code: "plugin_not_loaded",
          message: `Plugin "${input.pluginId}" is not loaded or enabled`,
        };
      }
      return await plugin.host.runMcpTool({
        name: input.name,
        input: input.input,
        deadlineMs: input.deadlineMs,
        allowedOperations: input.allowedOperations,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        onOperation: input.onOperation,
      });
    },

    async runTransformModelText(input) {
      const plugin = loadedPlugins.find((item) => item.manifest.id === input.pluginId);
      if (!plugin) {
        return input.view.blocks;
      }
      return await plugin.host.runTransformModelText({
        handlerId: input.handlerId,
        view: input.view,
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      });
    },

    runObserveExecution(input) {
      const plugin = loadedPlugins.find((item) => item.manifest.id === input.pluginId);
      if (!plugin) {
        return;
      }
      plugin.host.runObserveExecution({
        handlerId: input.handlerId,
        event: input.event,
      });
    },

    listActivePanels() {
      const panels: A4ActivePluginPanelInfo[] = [];
      for (const plugin of loadedPlugins) {
        if (!plugin.manifest.panels || plugin.manifest.panels.length === 0) continue;
        for (const panel of plugin.manifest.panels) {
          panels.push({
            pluginId: plugin.manifest.id,
            pluginName: plugin.manifest.name,
            pluginVersion: plugin.manifest.version,
            panelId: panel.id,
            title: panel.title,
            ...(panel.icon === undefined ? {} : { icon: panel.icon }),
            ...(panel.shortcut === undefined ? {} : { shortcut: panel.shortcut }),
            ...(panel.commandTitle === undefined ? {} : { commandTitle: panel.commandTitle }),
            ...(panel.searchTerms === undefined ? {} : { searchTerms: panel.searchTerms }),
          });
        }
      }
      return panels;
    },

    async readPanelBundle(pluginId, panelId) {
      const plugin = loadedPlugins.find((item) => item.manifest.id === pluginId);
      if (!plugin) {
        throw new Error(`Plugin "${pluginId}" is not loaded or enabled.`);
      }
      const panel = plugin.manifest.panels?.find((item) => item.id === panelId);
      if (!panel) {
        throw new Error(`Panel "${panelId}" is not declared by plugin "${pluginId}".`);
      }
      const candidatePath = NodePath.resolve(plugin.directory, panel.uiEntry);
      if (!isPathWithinRootsSync(candidatePath, [plugin.directory])) {
        throw new Error(`Forbidden uiEntry traversal for panel "${pluginId}:${panelId}".`);
      }
      const code = await NodeFSP.readFile(candidatePath, "utf8");
      return {
        pluginId: plugin.manifest.id,
        panelId: panel.id,
        version: plugin.manifest.version,
        code,
      };
    },

    async invokePluginRpc(input) {
      const plugin = loadedPlugins.find((item) => item.manifest.id === input.pluginId);
      if (!plugin) {
        throw new Error(`Plugin "${input.pluginId}" is not loaded or enabled.`);
      }
      const resolved = resolveAllowedFsRoots({
        pluginDirectory: plugin.directory,
        pluginDataDir: plugin.pluginDataDir,
        permissions: plugin.manifest.permissions,
        ...(input.stateDir === undefined ? {} : { stateDir: input.stateDir }),
        homeDir,
      });
      return await plugin.host.runPluginRpc(
        {
          method: input.method,
          params: input.params,
          ...(input.rpcContext === undefined ? {} : { rpcContext: input.rpcContext }),
        },
        {
          callReadRoots: resolved.readRoots,
          callWriteRoots: resolved.writeRoots,
        },
      );
    },

    dispose: disposeCurrentPlugins,
  };
}
