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
  | "harness.session.defaults"
  | "harness.instructions"
  | "mcp.tools.deferred"
  | "mcp.catalog.visibility"
  | "mcp.catalog.presentation"
  | "mcp.results.transform"
  | "mcp.results.observe"
  | "mcp.tools.register"
  | "mcp.operations.invoke"
  | "events.orchestration"
  | "ui.panel"
  | "orchestration.thread.read";

export type A4JsonValue =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<A4JsonValue>
  | { readonly [key: string]: A4JsonValue };

export type A4JsonObject = { readonly [key: string]: A4JsonValue };

export type A4ObjectJsonSchema = A4JsonObject & { readonly type: "object" };

export type A4McpRole = "main" | "subagent";

export type A4McpDiscoveryMode = "full" | "native" | "deferred" | "deferred-proxy";

export type A4McpMatch = ReadonlyArray<string> | { readonly prefix: string };

export interface A4McpWhen {
  readonly role?: A4McpRole;
  readonly driver?: string | ReadonlyArray<string>;
  readonly discovery?: A4McpDiscoveryMode;
  readonly platform?: "darwin" | "linux" | "win32";
  readonly hasMcp?: boolean;
  readonly hasBrowserTools?: boolean;
  readonly hasDeviceTools?: boolean;
}

export interface A4ContributionCondition {
  readonly id: string;
  readonly when?: A4McpWhen;
  readonly requiresTools?: ReadonlyArray<string>;
}

export type A4McpVisibility = "eager" | "deferred" | "hidden";

export interface A4McpCatalogRule extends A4ContributionCondition {
  readonly match: A4McpMatch;
  readonly visibility: A4McpVisibility;
}

export interface A4McpCatalogPatch extends A4ContributionCondition {
  readonly match: A4McpMatch;
  readonly description?: string;
  readonly parameterDescriptions?: Readonly<Record<string, string | null>>;
  readonly guidance?: { readonly id: string; readonly text: string };
}

export interface A4McpCatalogContribution {
  readonly rules?: ReadonlyArray<A4McpCatalogRule>;
  readonly patches?: ReadonlyArray<A4McpCatalogPatch>;
}

export type A4HarnessSection =
  | "orchestration"
  | "subagent"
  | "browser"
  | "devices"
  | "deferred_proxy"
  | "acp_fallback";

export type A4HarnessSlot = "catalog" | "skillNames" | "skillCount" | "eagerNames";

export type A4HarnessFragment = string | { readonly slot: A4HarnessSlot };

export type A4HarnessInstructionPatch = A4ContributionCondition & {
  readonly section: A4HarnessSection;
} & (
    | { readonly action: "omit" }
    | {
        readonly action: "replace" | "append";
        readonly content: ReadonlyArray<A4HarnessFragment>;
      }
  );

export interface A4HarnessSessionRule extends A4ContributionCondition {
  readonly skills: {
    readonly delivery: "on-demand";
    readonly via: string;
    readonly match?: A4McpMatch;
  };
}

export type A4McpOperationName =
  | "orchestration.capabilities"
  | "orchestration.delegate"
  | "orchestration.resolve"
  | "orchestration.send"
  | "orchestration.awaitTask"
  | "orchestration.taskStatus"
  | "orchestration.cancel"
  | "skills.list"
  | "skills.read";

export interface A4McpTaskRef {
  readonly taskId: string;
  readonly revision: string;
  readonly alias?: string;
}

export type A4McpTaskStatus =
  | "queued"
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface A4McpTaskSnapshot extends A4McpTaskRef {
  readonly status: A4McpTaskStatus;
  readonly canFollowUp: boolean;
  readonly model?: string;
  readonly executedModel?: string;
  readonly providerInstanceId?: string;
  readonly link?: string;
  readonly summary?: string;
  readonly truncated?: boolean;
  readonly hasPendingQuestion?: boolean;
  readonly pendingApproval?: string;
}

export interface A4McpTaskObservation {
  readonly task: A4McpTaskSnapshot;
  readonly reason: "accepted" | "terminal" | "paused" | "timeout";
}

export interface A4McpOperationTarget {
  readonly providerInstanceId?: string;
  readonly model?: string;
  readonly environmentId?: string;
  readonly projectId?: string;
  readonly options?: Readonly<Record<string, string | number | boolean>>;
}

export interface A4McpDelegateOperationInput {
  readonly key: string;
  readonly task: string;
  readonly alias?: string;
  readonly target?: A4McpOperationTarget;
  readonly title?: string;
  readonly role?: "implementation" | "research" | "review" | "design" | "test" | "general";
  readonly isolation?: "shared" | "worktree";
  readonly runtimeMode?:
    | "inherit"
    | "approval-required"
    | "auto-accept-edits"
    | "auto"
    | "full-access";
  readonly interactionMode?: "inherit" | "default" | "plan";
  readonly waitMs?: number;
}

export interface A4McpSendOperationInput {
  readonly key: string;
  readonly ref: A4McpTaskRef;
  readonly message: string;
  readonly mode?: "auto" | "steer" | "queue";
  readonly freshContext?: boolean;
  readonly waitMs?: number;
}

export interface A4McpSkillItem {
  readonly skillId: string;
  readonly name: string;
  readonly description: string;
  readonly hasFile: boolean;
}

export interface A4McpModelCapability {
  readonly providerInstanceId: string;
  readonly driver: string;
  readonly model: string;
  readonly label: string;
  readonly canRunChildTask: boolean;
  readonly options: ReadonlyArray<{
    readonly id: string;
    readonly values: ReadonlyArray<string | number | boolean>;
  }>;
}

export interface A4McpPage<T> {
  readonly items: ReadonlyArray<T>;
  readonly nextCursor?: string;
}

export interface A4McpOperationMap {
  readonly orchestration: {
    readonly capabilities: (input: {
      readonly search?: string;
      readonly cursor?: string;
    }) => Promise<A4McpPage<A4McpModelCapability>>;
    readonly delegate: (input: A4McpDelegateOperationInput) => Promise<A4McpTaskObservation>;
    readonly resolve: (input: { readonly alias: string }) => Promise<A4McpTaskRef>;
    readonly send: (input: A4McpSendOperationInput) => Promise<A4McpTaskObservation>;
    readonly awaitTask: (input: {
      readonly ref: A4McpTaskRef;
      readonly timeoutMs: number;
    }) => Promise<A4McpTaskObservation>;
    readonly taskStatus: (input: { readonly ref: A4McpTaskRef }) => Promise<A4McpTaskSnapshot>;
    readonly cancel: (input: {
      readonly key: string;
      readonly ref: A4McpTaskRef;
      readonly reason?: string;
    }) => Promise<{
      readonly taskId: string;
      readonly status: string;
      readonly cancelled: boolean;
    }>;
  };
  readonly skills: {
    readonly list: (input: { readonly cursor?: string }) => Promise<A4McpPage<A4McpSkillItem>>;
    readonly read: (input: { readonly skillId: string; readonly maxBytes?: number }) => Promise<{
      readonly name: string;
      readonly content: string;
      readonly truncated: boolean;
      readonly baseUri?: string;
    }>;
  };
}

export type A4McpToolResult =
  | { readonly ok: true; readonly data: A4JsonObject }
  | { readonly ok: false; readonly message: string; readonly code?: string };

export interface A4McpToolCallContext {
  readonly signal: AbortSignal;
  readonly remainingMs: () => number;
  readonly operations: Partial<A4McpOperationMap>;
}

export interface A4McpToolRegistrationDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: A4ObjectJsonSchema;
  readonly outputSchema: A4ObjectJsonSchema;
  readonly operations: ReadonlyArray<A4McpOperationName>;
  readonly deadlineMs: number;
  readonly requestIdParameter?: string;
}

export interface A4McpToolDefinition extends A4McpToolRegistrationDescriptor {
  readonly execute: (
    input: A4JsonObject,
    call: A4McpToolCallContext,
  ) => Promise<A4McpToolResult> | A4McpToolResult;
}

export interface A4McpTextBlock {
  readonly id: string;
  readonly text: string;
}

export interface A4McpTextView {
  readonly name: string;
  readonly blocks: ReadonlyArray<A4McpTextBlock>;
}

export type A4McpTextTransformHandler = (
  view: A4McpTextView,
  signal: AbortSignal,
) => Promise<ReadonlyArray<A4McpTextBlock>> | ReadonlyArray<A4McpTextBlock>;

export interface A4McpExecutionEvent {
  readonly name: string;
  readonly outcome: "success" | "error" | "cancelled" | "denied";
  readonly durationMs: number;
}

export interface A4McpTextTransformDescriptor {
  readonly id: string;
  readonly match: ReadonlyArray<string>;
}

export interface A4McpObserveDescriptor {
  readonly id: string;
  readonly match: ReadonlyArray<string>;
}

export interface A4PluginContributionsSnapshot {
  readonly sessionDefaults: ReadonlyArray<A4HarnessSessionRule>;
  readonly instructionPatches: ReadonlyArray<A4HarnessInstructionPatch>;
  readonly catalogRules: ReadonlyArray<A4McpCatalogRule>;
  readonly catalogPatches: ReadonlyArray<A4McpCatalogPatch>;
  readonly tools: ReadonlyArray<A4McpToolRegistrationDescriptor>;
  readonly textTransforms: ReadonlyArray<A4McpTextTransformDescriptor>;
  readonly observers: ReadonlyArray<A4McpObserveDescriptor>;
}

export interface A4HarnessPermissions {
  readonly roles: ReadonlyArray<A4McpRole>;
  readonly sections?: ReadonlyArray<A4HarnessSection>;
  readonly deferSkills?: boolean;
}

export interface A4McpToolPermissionEntry {
  readonly roles: ReadonlyArray<A4McpRole>;
  readonly operations: ReadonlyArray<A4McpOperationName>;
  readonly maxDeadlineMs: number;
}

export interface A4McpPermissions {
  readonly roles: ReadonlyArray<A4McpRole>;
  readonly visibility?: ReadonlyArray<A4McpMatch>;
  readonly presentation?: ReadonlyArray<A4McpMatch>;
  readonly transform?: ReadonlyArray<string>;
  readonly observe?: ReadonlyArray<string>;
  readonly tools?: Readonly<Record<string, A4McpToolPermissionEntry>>;
  readonly remoteDelegation?: boolean;
}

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
  readonly harness?: A4HarnessPermissions;
  readonly mcp?: A4McpPermissions;
}

export interface A4NormalizedPluginPermissionsV2 {
  readonly fs: ReadonlyArray<A4FsScopeGrant>;
  readonly network: ReadonlyArray<string>;
  readonly subprocess: ReadonlyArray<string>;
  readonly secrets: ReadonlyArray<string>;
  readonly harness?: A4HarnessPermissions;
  readonly mcp?: A4McpPermissions;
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
  readonly permissions: A4NormalizedPluginPermissionsV2;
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

export interface A4ContributionContext<TConfig = Record<string, unknown>> {
  readonly config: TConfig;
  readonly harness: {
    readonly configureSessionDefaults: (rules: ReadonlyArray<A4HarnessSessionRule>) => void;
    readonly configureInstructions: (patches: ReadonlyArray<A4HarnessInstructionPatch>) => void;
  };
  readonly mcp: {
    readonly configureCatalog: (input: A4McpCatalogContribution) => void;
    readonly registerTool: (def: A4McpToolDefinition) => void;
    readonly transformModelText: (
      filter: A4McpTextTransformDescriptor,
      handler: A4McpTextTransformHandler,
    ) => void;
    readonly observeExecution: (
      filter: A4McpObserveDescriptor,
      handler: (event: A4McpExecutionEvent) => void,
    ) => void;
  };
}

export interface A4PluginDefinition<TConfig = Record<string, unknown>> {
  readonly setup?: (ctx: A4PluginContext<TConfig>) => Promise<void> | void;
  readonly contribute?: (ctx: A4ContributionContext<TConfig>) => void;
  readonly teardown?: () => Promise<void> | void;
}

export function definePlugin<TConfig = Record<string, unknown>>(
  def: A4PluginDefinition<TConfig>,
): A4PluginDefinition<TConfig> {
  return def;
}
