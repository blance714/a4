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

export interface A4PluginPermissions {
  readonly fs: ReadonlyArray<A4FsScopeGrant>;
  readonly network: ReadonlyArray<string>;
  readonly subprocess: ReadonlyArray<string>;
  readonly secrets: ReadonlyArray<string>;
}

export interface A4PendingUpdateInfo {
  readonly version: string;
  readonly sha256: string;
  readonly permissions: A4PluginPermissions;
  readonly downloadUrl?: string;
  readonly sourceDir?: string;
  readonly stagedAt: string;
}

export interface A4InspectableFolderRef {
  readonly label: string;
  readonly scope: string;
  readonly access: A4FsAccessMode;
  readonly path: string;
  readonly reason?: string;
}

export interface A4PluginHookHealth {
  readonly capability: string;
  readonly consecutiveFailures: number;
  readonly tripped: boolean;
  readonly drivers: ReadonlyArray<string>;
}

export interface A4InstalledPluginItem {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly enabled: boolean;
  readonly loaded: boolean;
  readonly mode: "managed" | "link" | "legacy";
  readonly trustTier: A4PluginTrustTier;
  readonly riskLevel: A4PermissionRiskLevel;
  readonly workerStatus: "running" | "degraded" | "stopped" | "disabled";
  readonly directory: string;
  readonly linkPath?: string;
  readonly sha256?: string;
  readonly capabilities: Readonly<Record<string, string>>;
  readonly permissions: A4PluginPermissions;
  readonly configSchema?: Readonly<Record<string, unknown>>;
  readonly config: Readonly<Record<string, unknown>>;
  readonly pendingUpdate?: A4PendingUpdateInfo;
  readonly inspectableFolders: ReadonlyArray<A4InspectableFolderRef>;
  readonly hooks: ReadonlyArray<A4PluginHookHealth>;
}

export interface A4MarketplacePluginItem {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly author: string;
  readonly homepage?: string;
  readonly trustTier: A4PluginTrustTier;
  readonly capabilities: Readonly<Record<string, string>>;
  readonly permissions: A4PluginPermissions;
  readonly riskLevel: A4PermissionRiskLevel;
  readonly configSchema?: Readonly<Record<string, unknown>>;
  readonly localSourcePath?: string;
  readonly downloadUrl?: string;
  readonly sha256?: string;
  readonly installed: boolean;
  readonly installedVersion?: string;
  readonly updateAvailable: boolean;
  readonly installable: boolean;
}

export interface A4PluginRuntimeSnapshot {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly riskLevel: A4PermissionRiskLevel;
  readonly trustTier: A4PluginTrustTier;
  readonly mode: "managed" | "link" | "legacy";
  readonly directory: string;
  readonly capabilities: Readonly<Record<string, string>>;
  readonly permissions: A4PluginPermissions;
  readonly workerStatus: "running" | "degraded";
  readonly hooks: ReadonlyArray<A4PluginHookHealth>;
}

export interface A4PluginsHealthSummary {
  readonly loadedCount: number;
  readonly enabledCount: number;
  readonly totalInstalled: number;
  readonly degradedCount: number;
  readonly plugins: ReadonlyArray<A4PluginRuntimeSnapshot>;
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

export interface A4PluginPanelBundleResponse {
  readonly pluginId: string;
  readonly panelId: string;
  readonly version: string;
  readonly code: string;
}

export interface A4PluginRpcResponse<T = unknown> {
  readonly ok: boolean;
  readonly result: T;
}

export interface A4PluginsOverviewResponse {
  readonly a4RootDir: string;
  readonly canOpenInOs: boolean;
  readonly installed: ReadonlyArray<A4InstalledPluginItem>;
  readonly marketplace: ReadonlyArray<A4MarketplacePluginItem>;
  readonly activePanels?: ReadonlyArray<A4ActivePluginPanelInfo>;
  readonly health: A4PluginsHealthSummary;
}

export interface A4FolderInspectionEntry {
  readonly name: string;
  readonly kind: "file" | "dir" | "other";
}

export interface A4FolderInspectionResponse {
  readonly inspection: {
    readonly exists: boolean;
    readonly resolvedPath: string;
    readonly entries: ReadonlyArray<A4FolderInspectionEntry>;
    readonly truncated: boolean;
  };
  readonly openedInOs: boolean;
}

export interface A4InstallMutationResponse {
  readonly result:
    | {
        readonly status: "installed";
        readonly pluginId: string;
        readonly version: string;
        readonly mode: "managed" | "link";
      }
    | {
        readonly status: "pending_escalation";
        readonly pluginId: string;
        readonly version: string;
      };
  readonly overview: A4PluginsOverviewResponse;
}

export interface A4OverviewMutationResponse {
  readonly ok?: boolean;
  readonly dismissed?: boolean;
  readonly overview: A4PluginsOverviewResponse;
}

export type A4ApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string };
