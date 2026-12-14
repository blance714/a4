import {
  createA4PluginManager,
  resolveDefaultA4PluginsDir,
  type A4PluginManager,
  type LoadedA4PluginV2,
} from "./PluginManager.ts";
import type {
  A4ForkHeadInput,
  A4HookName,
  A4MutationOutcome,
  A4PluginDefinition,
  A4PluginLogger,
  A4PluginManifest,
  A4PluginManifestV2,
  A4ProviderForkInput,
  A4ProviderForkResult,
  A4ProviderRollbackInput,
  A4ProviderRollbackResult,
  A4RewindByTimestampInput,
} from "./PluginTypes.ts";

export interface LoadedA4Plugin {
  readonly manifest: A4PluginManifest;
  readonly manifestV2: A4PluginManifestV2;
  readonly directory: string;
  readonly entryPath: string;
  readonly definition: A4PluginDefinition;
}

export interface A4PluginRuntime {
  readonly loadFromDirectory: (pluginsDir?: string) => Promise<ReadonlyArray<LoadedA4Plugin>>;
  readonly getLoadedPlugins: () => ReadonlyArray<LoadedA4Plugin>;
  readonly hasProviderRollbackHandler: (driver: string) => boolean;
  readonly runProviderRollback: (
    input: A4ProviderRollbackInput,
  ) => Promise<A4ProviderRollbackResult>;
  readonly runProviderRewindOutcome?: (
    input: A4RewindByTimestampInput,
  ) => Promise<A4MutationOutcome>;
  readonly hasProviderForkHandler: (driver: string) => boolean;
  readonly runProviderFork: (input: A4ProviderForkInput) => Promise<A4ProviderForkResult>;
  readonly runProviderForkOutcome?: (input: A4ForkHeadInput) => Promise<A4MutationOutcome>;
  readonly clear: () => void;
  readonly dispose?: () => Promise<void>;
  readonly manager?: A4PluginManager;
}

function toLegacyHooks(manifestV2: A4PluginManifestV2): ReadonlyArray<A4HookName> {
  const hooks: Array<A4HookName> = [];
  if (Object.hasOwn(manifestV2.capabilities, "provider.rewind.byTimestamp")) {
    hooks.push("provider.rollback");
  }
  if (Object.hasOwn(manifestV2.capabilities, "provider.fork.head")) {
    hooks.push("provider.fork");
  }
  if (Object.hasOwn(manifestV2.capabilities, "provider.beforeSpawn")) {
    hooks.push("process.beforeSpawn");
  }
  if (Object.hasOwn(manifestV2.capabilities, "mcp.tools.deferred")) {
    hooks.push("mcp.tools");
  }
  if (Object.hasOwn(manifestV2.capabilities, "events.orchestration")) {
    hooks.push("events.subscribe");
  }
  return hooks;
}

function toLoadedLegacyPlugin(plugin: LoadedA4PluginV2): LoadedA4Plugin {
  const manifest: A4PluginManifest = {
    ...(plugin.manifest.legacyApiVersion === 1 ? { apiVersion: 1 as const } : {}),
    id: plugin.manifest.id,
    name: plugin.manifest.name,
    version: plugin.manifest.version,
    entry: plugin.manifest.entry,
    hooks: toLegacyHooks(plugin.manifest),
  };
  return {
    manifest,
    manifestV2: plugin.manifest,
    directory: plugin.directory,
    entryPath: plugin.entryPath,
    definition: {
      setup: () => {},
    },
  };
}

export function createA4PluginRuntime(options?: {
  readonly hookTimeoutMs?: number;
  readonly maxConsecutiveFailures?: number;
  readonly logger?: Partial<A4PluginLogger>;
}): A4PluginRuntime {
  const manager = createA4PluginManager({
    ...(options?.hookTimeoutMs === undefined
      ? {}
      : {
          setupTimeoutMs: Math.max(options.hookTimeoutMs, 1000),
          transformTimeoutMs: options.hookTimeoutMs,
          mutationTimeoutMs: options.hookTimeoutMs,
        }),
    ...(options?.maxConsecutiveFailures === undefined
      ? {}
      : { maxConsecutiveFailures: options.maxConsecutiveFailures }),
    ...(options?.logger === undefined ? {} : { logger: options.logger }),
  });

  let legacyProjection: Array<LoadedA4Plugin> = [];

  return {
    manager,
    async loadFromDirectory(overrideDir) {
      const loaded = await manager.loadFromDirectory(overrideDir);
      legacyProjection = loaded.map(toLoadedLegacyPlugin);
      return legacyProjection;
    },
    getLoadedPlugins: () => legacyProjection,
    hasProviderRollbackHandler: (driver) =>
      manager.hasDriverCapability("provider.rewind.byTimestamp", driver),
    runProviderRewindOutcome: (input) => manager.runRewindByTimestamp(input),
    async runProviderRollback(input) {
      const hadHandler = manager.hasDriverCapability("provider.rewind.byTimestamp", input.driver);
      const outcome = await manager.runRewindByTimestamp(input);
      if (outcome.status === "committed") {
        return { handled: true, rewound: true };
      }
      if (outcome.status === "declined" && hadHandler) {
        return { handled: true, rewound: false };
      }
      return { handled: false };
    },
    hasProviderForkHandler: (driver) => manager.hasDriverCapability("provider.fork.head", driver),
    runProviderForkOutcome: (input) => manager.runForkHead(input),
    async runProviderFork(input) {
      const hadHandler = manager.hasDriverCapability("provider.fork.head", input.driver);
      const outcome = await manager.runForkHead(input);
      if (outcome.status === "committed") {
        return { handled: true, forked: true };
      }
      if (outcome.status === "declined" && hadHandler) {
        return { handled: true, forked: false };
      }
      return { handled: false };
    },
    clear() {
      legacyProjection = [];
      void manager.dispose();
    },
    dispose: () => {
      legacyProjection = [];
      return manager.dispose();
    },
  };
}

let defaultRuntime = createA4PluginRuntime();
let defaultPluginsLoadPromise: Promise<ReadonlyArray<LoadedA4Plugin>> | undefined;
let defaultPluginsLoadKey: string | undefined;

export function loadDefaultA4Plugins(pluginsDir?: string): Promise<ReadonlyArray<LoadedA4Plugin>> {
  const targetDir = resolveDefaultA4PluginsDir(pluginsDir);
  defaultPluginsLoadKey = targetDir;
  const loadPromise = defaultRuntime.loadFromDirectory(targetDir);
  defaultPluginsLoadPromise = loadPromise;
  return loadPromise;
}

export async function ensureDefaultA4PluginsLoaded(): Promise<ReadonlyArray<LoadedA4Plugin>> {
  if (
    process.env.VITEST &&
    !process.env.A4_PLUGINS_DIR?.trim() &&
    !process.env.T4_PLUGINS_DIR?.trim()
  ) {
    return defaultRuntime.getLoadedPlugins();
  }
  const targetDir = resolveDefaultA4PluginsDir();
  if (defaultPluginsLoadPromise !== undefined && defaultPluginsLoadKey === targetDir) {
    return defaultPluginsLoadPromise;
  }
  return loadDefaultA4Plugins(targetDir);
}

export function getLoadedA4Plugins(): ReadonlyArray<LoadedA4Plugin> {
  return defaultRuntime.getLoadedPlugins();
}

export function getDefaultA4PluginManager(): A4PluginManager | undefined {
  return defaultRuntime.manager;
}

export function hasProviderRollbackHandler(driver: string): boolean {
  return defaultRuntime.hasProviderRollbackHandler(driver);
}

export function runProviderRollback(
  input: A4ProviderRollbackInput,
): Promise<A4ProviderRollbackResult> {
  return defaultRuntime.runProviderRollback(input);
}

export function runProviderRewindOutcome(
  input: A4RewindByTimestampInput,
): Promise<A4MutationOutcome> {
  return defaultRuntime.runProviderRewindOutcome !== undefined
    ? defaultRuntime.runProviderRewindOutcome(input)
    : defaultRuntime
        .runProviderRollback(input)
        .then((res) =>
          res.handled && res.rewound
            ? { status: "committed", operationId: "legacy-rewind" }
            : { status: "declined" },
        );
}

export function hasProviderForkHandler(driver: string): boolean {
  return defaultRuntime.hasProviderForkHandler(driver);
}

export function runProviderFork(input: A4ProviderForkInput): Promise<A4ProviderForkResult> {
  return defaultRuntime.runProviderFork(input);
}

export function runProviderForkOutcome(input: A4ForkHeadInput): Promise<A4MutationOutcome> {
  return defaultRuntime.runProviderForkOutcome !== undefined
    ? defaultRuntime.runProviderForkOutcome(input)
    : defaultRuntime
        .runProviderFork(input)
        .then((res) =>
          res.handled && res.forked
            ? { status: "committed", operationId: "legacy-fork" }
            : { status: "declined" },
        );
}

export function resetDefaultA4PluginsForTests(): void {
  defaultRuntime.clear();
  defaultRuntime = createA4PluginRuntime();
  defaultPluginsLoadPromise = undefined;
  defaultPluginsLoadKey = undefined;
}
