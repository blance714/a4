export type A4LegacyHookName =
  | "provider.rollback"
  | "provider.fork"
  | "process.beforeSpawn"
  | "mcp.tools"
  | "events.subscribe";

export type A4HookName = A4LegacyHookName;

export type A4CapabilityId =
  | "provider.rewind.byTimestamp"
  | "provider.fork.head"
  | "provider.beforeSpawn"
  | "harness.acp.instructions"
  | "harness.mcp.exposure"
  | "mcp.tools.deferred"
  | "events.orchestration"
  | "ui.panel"
  | "orchestration.thread.read";

export type A4PluginTrustTier = "official" | "local-dev" | "community";

export type A4PermissionRiskLevel = "L0" | "L1" | "L2" | "L3";

export type A4FsAccessMode = "read" | "write";

export type A4FsScopeGrant =
  | { readonly scope: "pluginData"; readonly access?: A4FsAccessMode }
  | { readonly scope: `providerSessions:${string}`; readonly access: A4FsAccessMode }
  | { readonly scope: "activeWorkspace"; readonly access: A4FsAccessMode }
  | { readonly scope: `providerConfig:${string}`; readonly access: A4FsAccessMode }
  | {
      readonly scope: "customPath";
      readonly path: string;
      readonly access: A4FsAccessMode;
      readonly reason: string;
    };

export interface A4PluginPermissionsV2 {
  readonly fs?: ReadonlyArray<A4FsScopeGrant>;
  readonly network?: ReadonlyArray<string>;
  readonly subprocess?: ReadonlyArray<string>;
  readonly secrets?: ReadonlyArray<string>;
}

export interface A4LegacyPluginPermissions {
  readonly fs?: ReadonlyArray<string>;
  readonly network?: boolean;
  readonly secrets?: ReadonlyArray<string>;
}

export type A4PluginPermissions = A4LegacyPluginPermissions;

export interface A4PluginPanelManifestEntry {
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly shortcut?: string;
  readonly commandTitle?: string;
  readonly searchTerms?: ReadonlyArray<string>;
  readonly uiEntry: string;
}

export interface A4PluginManifestV2 {
  readonly schema: 1;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly entry: string;
  readonly capabilities: Readonly<Record<string, string>>;
  readonly permissions: Required<A4PluginPermissionsV2>;
  readonly panels?: ReadonlyArray<A4PluginPanelManifestEntry>;
  readonly configSchema?: Readonly<Record<string, unknown>>;
  readonly legacyApiVersion?: 1;
}

export interface A4PluginManifest {
  readonly apiVersion?: 1;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly entry: string;
  readonly hooks: ReadonlyArray<A4HookName>;
  readonly permissions?: A4LegacyPluginPermissions;
}

export interface A4ActiveVersionPointer {
  readonly version: string;
  readonly sha256?: string;
  readonly mode?: "managed" | "link";
  readonly linkPath?: string;
}

export interface A4InvocationContext {
  readonly environmentId?: string;
  readonly providerInstanceId?: string;
  readonly threadId?: string;
  readonly workspaceRoot?: string;
  readonly operationId?: string;
}

export type A4MutationOutcome =
  | { readonly status: "declined" }
  | { readonly status: "failed_before_commit"; readonly reason: string }
  | { readonly status: "committed"; readonly operationId: string }
  | {
      readonly status: "recovery_required";
      readonly operationId: string;
      readonly detail: string;
    };

export interface A4MutationLifecycle {
  readonly operationId: string;
  readonly markCommitEntering: () => void;
  readonly markCommitted: () => void;
}

export interface A4RewindByTimestampInput {
  readonly driver: string;
  readonly sessionId: string;
  readonly profileDirectory: string;
  readonly beforeMs: number;
  readonly invocation?: A4InvocationContext;
}

export interface A4ForkHeadInput {
  readonly driver: string;
  readonly sourceSessionId: string;
  readonly targetSessionId: string;
  readonly profileDirectory: string;
  readonly invocation?: A4InvocationContext;
}

export interface A4BeforeSpawnInput {
  readonly driver: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly invocation?: A4InvocationContext;
}

export interface A4BeforeSpawnPatch {
  readonly prependArgs?: ReadonlyArray<string>;
  readonly appendArgs?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
}

export interface A4InstructionSection {
  readonly id: string;
  readonly content: string;
}

export interface A4AcpInstructionsInput {
  readonly driver: string;
  readonly interactionMode: "default" | "plan";
  readonly platform: NodeJS.Platform;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly subagent?: boolean;
  readonly sections: ReadonlyArray<A4InstructionSection>;
  readonly inheritedFromSessionId?: string;
  readonly invocation?: A4InvocationContext;
}

export interface A4AcpInstructionsOutput {
  readonly sections: ReadonlyArray<A4InstructionSection>;
}

export interface A4ProviderRollbackInput {
  readonly driver: string;
  readonly sessionId: string;
  readonly profileDirectory: string;
  readonly beforeMs: number;
  readonly invocation?: A4InvocationContext;
}

export type A4ProviderRollbackResult =
  | { readonly handled: true; readonly rewound: boolean }
  | { readonly handled: false };

export type A4ProviderRollbackHandler = (
  input: A4ProviderRollbackInput,
) => Promise<A4ProviderRollbackResult> | A4ProviderRollbackResult;

export interface A4ProviderForkInput {
  readonly driver: string;
  readonly sourceSessionId: string;
  readonly targetSessionId: string;
  readonly profileDirectory: string;
  readonly invocation?: A4InvocationContext;
}

export type A4ProviderForkResult =
  | { readonly handled: true; readonly forked: boolean }
  | { readonly handled: false };

export type A4ProviderForkHandler = (
  input: A4ProviderForkInput,
) => Promise<A4ProviderForkResult> | A4ProviderForkResult;

export interface A4PluginLogger {
  readonly info: (message: string, detail?: unknown) => void;
  readonly warn: (message: string, detail?: unknown) => void;
  readonly error: (message: string, detail?: unknown) => void;
}

export interface A4ScopedSqliteStatement {
  readonly all: (...params: ReadonlyArray<unknown>) => Array<Record<string, unknown>>;
  readonly get: (...params: ReadonlyArray<unknown>) => Record<string, unknown> | undefined;
  readonly run: (...params: ReadonlyArray<unknown>) => {
    readonly changes: number | bigint;
    readonly lastInsertRowid: number | bigint;
  };
}

export interface A4ScopedSqliteDb {
  readonly exec: (sql: string) => void;
  readonly prepare: (sql: string) => A4ScopedSqliteStatement;
  readonly close: () => void;
}

export interface A4ScopedSqliteOpenOptions {
  readonly readOnly?: boolean;
  readonly busyTimeoutMs?: number;
}

export interface A4FetchInit {
  readonly method?: "GET" | "POST" | "PUT" | "DELETE" | "HEAD";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
}

export interface A4FetchResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

export interface A4PluginStorage {
  readonly get: <T = unknown>(key: string) => Promise<T | null>;
  readonly set: (key: string, value: unknown) => Promise<void>;
  readonly delete: (key: string) => Promise<void>;
}

export interface A4WorkspaceProxy {
  readonly readFile: (relativePath: string) => Promise<string>;
  readonly writeFile: (relativePath: string, content: string) => Promise<void>;
}

export type A4RewindByTimestampHandler = (
  input: A4RewindByTimestampInput,
  tx: A4MutationLifecycle,
) => Promise<A4MutationOutcome> | A4MutationOutcome;

export type A4ForkHeadHandler = (
  input: A4ForkHeadInput,
  tx: A4MutationLifecycle,
) => Promise<A4MutationOutcome> | A4MutationOutcome;

export type A4BeforeSpawnHandler = (
  input: A4BeforeSpawnInput,
) => Promise<A4BeforeSpawnPatch | undefined> | A4BeforeSpawnPatch | undefined;

export type A4AcpInstructionsHandler = (
  input: A4AcpInstructionsInput,
) => Promise<A4AcpInstructionsOutput> | A4AcpInstructionsOutput;

export interface A4ThreadReadProviderThreadSnapshot {
  readonly id: string;
  readonly appThreadId: string;
  readonly ownerNodeId: string | null;
  readonly driver: string;
  readonly nativeSessionId: string | null;
  readonly model: string | null;
  readonly lastRunOrdinal: number | null;
  readonly updatedAtEpochMs: number;
}

export interface A4ThreadReadMessageSnapshot {
  readonly id: string;
  readonly role: string;
  readonly text: string;
}

export interface A4ThreadReadProviderTurnSnapshot {
  readonly id: string;
  readonly providerThreadId: string;
  readonly model?: string;
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly outputTokens: number;
}

export interface A4ThreadReadSnapshot {
  readonly threadId: string;
  readonly activeProviderThreadId: string | null;
  readonly providerThreads: ReadonlyArray<A4ThreadReadProviderThreadSnapshot>;
  readonly messages: ReadonlyArray<A4ThreadReadMessageSnapshot>;
  readonly providerTurns: ReadonlyArray<A4ThreadReadProviderTurnSnapshot>;
}

export interface A4RpcSessionDirs {
  readonly antigravityBrainDirs: ReadonlyArray<string>;
  readonly claudeProjectsDir: string | null;
  readonly codexSessionsDir: string | null;
}

export interface A4RpcInvocationContext {
  readonly threadId?: string;
  readonly threadSnapshot?: A4ThreadReadSnapshot;
  readonly sessionDirs?: A4RpcSessionDirs;
}

export type A4PluginRpcHandler = (
  params: Readonly<Record<string, unknown>>,
  rpcCtx: A4RpcInvocationContext,
) => Promise<unknown> | unknown;

export interface A4PluginRpcInput {
  readonly method: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly rpcContext?: A4RpcInvocationContext;
  readonly invocation?: A4InvocationContext;
}

export interface A4PluginContext<TConfig = Record<string, unknown>> {
  readonly pluginId: string;
  readonly hasCapability: (capability: string, range?: string) => boolean;
  readonly getConfig: () => Promise<TConfig>;
  readonly logger: A4PluginLogger;
  readonly storage: A4PluginStorage;
  readonly sqlite: {
    readonly open: (targetPath: string, options?: A4ScopedSqliteOpenOptions) => A4ScopedSqliteDb;
  };
  readonly workspace: A4WorkspaceProxy;
  readonly fetch: (url: string, init?: A4FetchInit) => Promise<A4FetchResponse>;
  readonly provider: {
    readonly onRewindByTimestamp: (driver: string, handler: A4RewindByTimestampHandler) => void;
    readonly onForkHead: (driver: string, handler: A4ForkHeadHandler) => void;
    readonly beforeSpawn: (driver: string, handler: A4BeforeSpawnHandler) => void;
    readonly onRollback: (driver: string, handler: A4ProviderRollbackHandler) => void;
    readonly onFork: (driver: string, handler: A4ProviderForkHandler) => void;
  };
  readonly harness: {
    readonly transformAcpInstructions: (handler: A4AcpInstructionsHandler) => void;
  };
  readonly rpc: {
    readonly handle: (method: string, handler: A4PluginRpcHandler) => void;
  };
}

export interface A4PluginDefinition<TConfig = Record<string, unknown>> {
  readonly setup: (ctx: A4PluginContext<TConfig>) => Promise<void> | void;
  readonly teardown?: () => Promise<void> | void;
}

export function definePlugin<TConfig = Record<string, unknown>>(
  def: A4PluginDefinition<TConfig>,
): A4PluginDefinition<TConfig> {
  return def;
}
