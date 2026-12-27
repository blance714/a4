import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileIcon,
  FolderIcon,
  FolderOpenIcon,
  LinkIcon,
  PuzzleIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";

import { SettingsPageContainer, SettingsSection } from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../components/ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../components/ui/alert-dialog";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../components/ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Spinner } from "../components/ui/spinner";
import { Switch } from "../components/ui/switch";
import { toastManager } from "../components/ui/toast";
import { Toggle, ToggleGroup } from "../components/ui/toggle-group";
import { useEnvironmentScope } from "../state/session";
import {
  buildInitialConfigDraft,
  diffEscalatedPermissions,
  extractConfigSchemaFields,
  filterMarketplacePlugins,
  riskBadgePresentation,
  summarizePermissions,
  trustTierPresentation,
} from "./A4PluginsSettings.logic";
import {
  fetchA4PluginsOverview,
  inspectA4PluginFolder,
  installA4Plugin,
  reloadA4Plugins,
  toggleA4Plugin,
  uninstallA4Plugin,
  updateA4Plugin,
  updateA4PluginConfig,
} from "./client";
import type {
  A4FolderInspectionResponse,
  A4InspectableFolderRef,
  A4InstalledPluginItem,
  A4MarketplacePluginItem,
  A4PluginsOverviewResponse,
} from "./types";

type A4PluginsTab = "installed" | "marketplace" | "health";

export function A4PluginsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  if (environment === null) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="a4-plugins" title={gt`A4 Plugins`}>
          <div className="px-4 py-6 text-sm text-muted-foreground">
            <T>Connect an environment to manage A4 plugins.</T>
          </div>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <A4PluginsEnvironmentView
      key={environment.environmentId}
      environmentId={environment.environmentId}
    />
  );
}

function A4PluginsEnvironmentView({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const [activeTab, setActiveTab] = useState<A4PluginsTab>("installed");
  const [overview, setOverview] = useState<A4PluginsOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [localPluginPath, setLocalPluginPath] = useState("");
  const [localInstallMode, setLocalInstallMode] = useState<"link" | "managed">("link");
  const [pendingConfirmInstall, setPendingConfirmInstall] =
    useState<A4MarketplacePluginItem | null>(null);
  const [pendingUninstall, setPendingUninstall] = useState<A4InstalledPluginItem | null>(null);
  const [uninstallDeleteData, setUninstallDeleteData] = useState(false);

  const loadOverview = async (forceRefresh = false) => {
    setLoading(true);
    const result = await fetchA4PluginsOverview(environmentId, { forceRefresh });
    if (result.ok) {
      setOverview(result.data);
      setLoadError(null);
    } else {
      setLoadError(result.error);
    }
    setLoading(false);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the selected environment's A4 plugins overview over HTTP on mount
  useEffect(() => {
    let cancelled = false;
    void fetchA4PluginsOverview(environmentId).then((result) => {
      if (cancelled) return;
      if (result.ok) {
        setOverview(result.data);
        setLoadError(null);
      } else {
        setLoadError(result.error);
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId]);

  const handleTogglePlugin = async (plugin: A4InstalledPluginItem, nextEnabled: boolean) => {
    setBusyKey(`toggle:${plugin.id}`);
    const result = await toggleA4Plugin(environmentId, {
      pluginId: plugin.id,
      enabled: nextEnabled,
    });
    setBusyKey(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Failed to toggle plugin`,
        description: result.error,
      });
      return;
    }
    setOverview(result.data.overview);
    toastManager.add({
      type: "success",
      title: nextEnabled
        ? gt`Enabled ${{ name: plugin.name }}`
        : gt`Disabled ${{ name: plugin.name }}`,
    });
  };

  const handleSaveConfig = async (
    pluginId: string,
    config: Readonly<Record<string, unknown>>,
  ): Promise<string | null> => {
    setBusyKey(`config:${pluginId}`);
    const result = await updateA4PluginConfig(environmentId, { pluginId, config });
    setBusyKey(null);
    if (!result.ok) {
      return result.error;
    }
    setOverview(result.data.overview);
    toastManager.add({ type: "success", title: gt`Plugin settings saved` });
    return null;
  };

  const handleApprovePendingUpdate = async (plugin: A4InstalledPluginItem) => {
    setBusyKey(`update:${plugin.id}`);
    const result = await updateA4Plugin(environmentId, {
      pluginId: plugin.id,
      approveEscalation: true,
    });
    setBusyKey(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Failed to approve update`,
        description: result.error,
      });
      return;
    }
    setOverview(result.data.overview);
    toastManager.add({
      type: "success",
      title: gt`Updated ${{ name: plugin.name }} to v${{ version: plugin.pendingUpdate?.version ?? "" }}`,
    });
  };

  const handleSkipPendingUpdate = async (plugin: A4InstalledPluginItem) => {
    setBusyKey(`skip:${plugin.id}`);
    const result = await updateA4Plugin(environmentId, {
      pluginId: plugin.id,
      dismissPending: true,
    });
    setBusyKey(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Failed to skip update`,
        description: result.error,
      });
      return;
    }
    setOverview(result.data.overview);
    toastManager.add({
      type: "info",
      title: gt`Skipped pending update for ${{ name: plugin.name }}`,
    });
  };

  const executeCatalogInstall = async (item: A4MarketplacePluginItem) => {
    setBusyKey(`install:${item.id}`);
    const result = await installA4Plugin(environmentId, {
      catalogId: item.id,
      approvedPermissions: true,
    });
    setBusyKey(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Failed to install ${{ name: item.name }}`,
        description: result.error,
      });
      return;
    }
    setOverview(result.data.overview);
    if (result.data.result.status === "pending_escalation") {
      toastManager.add({
        type: "warning",
        title: gt`${{ name: item.name }} requires permission approval`,
        description: gt`Review and approve the new permissions under Installed.`,
      });
      setActiveTab("installed");
    } else {
      toastManager.add({
        type: "success",
        title: gt`Installed ${{ name: item.name }} v${{ version: result.data.result.version }}`,
      });
    }
  };

  const handleMarketplaceInstallClick = (item: A4MarketplacePluginItem) => {
    const risk = riskBadgePresentation(item.riskLevel);
    if (risk.requiresInstallConfirmation) {
      setPendingConfirmInstall(item);
      return;
    }
    void executeCatalogInstall(item);
  };

  const handleLocalPluginSubmit = async () => {
    const trimmed = localPluginPath.trim();
    if (trimmed.length === 0) return;
    setBusyKey("local-install");
    const result = await installA4Plugin(environmentId, {
      localPath: trimmed,
      mode: localInstallMode,
      approvedPermissions: true,
    });
    setBusyKey(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title:
          localInstallMode === "link"
            ? gt`Failed to link local plugin`
            : gt`Failed to install local plugin`,
        description: result.error,
      });
      return;
    }
    setOverview(result.data.overview);
    setLocalPluginPath("");
    toastManager.add({
      type: "success",
      title:
        localInstallMode === "link"
          ? gt`Linked ${{ id: result.data.result.pluginId }} (DEV)`
          : gt`Installed ${{ id: result.data.result.pluginId }}`,
    });
    setActiveTab("installed");
  };

  const handleConfirmUninstall = async () => {
    const target = pendingUninstall;
    if (!target) return;
    setPendingUninstall(null);
    setBusyKey(`uninstall:${target.id}`);
    const result = await uninstallA4Plugin(environmentId, {
      pluginId: target.id,
      deleteData: uninstallDeleteData,
    });
    setBusyKey(null);
    setUninstallDeleteData(false);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Failed to uninstall ${{ name: target.name }}`,
        description: result.error,
      });
      return;
    }
    setOverview(result.data.overview);
    toastManager.add({ type: "success", title: gt`Uninstalled ${{ name: target.name }}` });
  };

  const handleReloadAll = async () => {
    setBusyKey("reload-all");
    const result = await reloadA4Plugins(environmentId);
    setBusyKey(null);
    if (!result.ok) {
      toastManager.add({
        type: "error",
        title: gt`Failed to reload plugins`,
        description: result.error,
      });
      return;
    }
    setOverview(result.data.overview);
    toastManager.add({ type: "success", title: gt`Reloaded A4 plugin workers` });
  };

  const installedItems = overview?.installed ?? [];
  const marketplaceItems = filterMarketplacePlugins(overview?.marketplace ?? [], searchQuery);
  const health = overview?.health ?? null;

  return (
    <SettingsPageContainer>
      <div className="flex flex-wrap items-center justify-between gap-3 px-3 sm:px-4">
        <ToggleGroup
          value={[activeTab]}
          onValueChange={(next) => {
            const picked = next[0] as A4PluginsTab | undefined;
            if (picked) setActiveTab(picked);
          }}
        >
          <Toggle value="installed">
            <T>
              Installed (<Var>{installedItems.length}</Var>)
            </T>
          </Toggle>
          <Toggle value="marketplace">
            <T>
              Marketplace (<Var>{overview?.marketplace.length ?? 0}</Var>)
            </T>
          </Toggle>
          <Toggle value="health">
            <T>
              Health &amp; Sandbox (<Var>{health?.loadedCount ?? 0}</Var>)
            </T>
          </Toggle>
        </ToggleGroup>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={loading || busyKey !== null}
            onClick={() => void loadOverview(true)}
          >
            <RefreshCwIcon className="size-3.5" aria-hidden />
            <T>Refresh</T>
          </Button>
        </div>
      </div>

      {!canWrite ? (
        <div className="px-3 sm:px-4">
          <Alert variant="info" size="compact">
            <AlertTitle>
              <T>Read-only session</T>
            </AlertTitle>
            <AlertDescription>
              <T>
                This connection can inspect installed plugins and health, but lacks settings:write
                permission to install, toggle, configure, or uninstall plugins.
              </T>
            </AlertDescription>
          </Alert>
        </div>
      ) : null}

      {loadError !== null ? (
        <div className="px-3 sm:px-4">
          <Alert variant="error">
            <AlertTriangleIcon aria-hidden />
            <AlertTitle>
              <T>Unable to load A4 plugins</T>
            </AlertTitle>
            <AlertDescription>{loadError}</AlertDescription>
            <AlertAction>
              <Button size="xs" variant="outline" onClick={() => void loadOverview(false)}>
                <T>Retry</T>
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}

      {loading && overview === null ? (
        <div className="flex items-center gap-2 px-4 py-8 text-sm text-muted-foreground">
          <Spinner />
          <T>Loading A4 plugins…</T>
        </div>
      ) : null}

      {overview !== null && activeTab === "installed" ? (
        <SettingsSection
          id="a4-plugins-installed"
          title={gt`Installed Plugins`}
          description={gt`Managed under ${{ root: overview.a4RootDir }}`}
        >
          {installedItems.length === 0 ? (
            <div className="flex flex-col items-start gap-3 px-4 py-6">
              <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                <PuzzleIcon className="size-4 text-muted-foreground" aria-hidden />
                <T>No A4 plugins installed yet</T>
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  Browse the Marketplace tab to install built-in plugins or link a local plugin
                  directory.
                </T>
              </p>
              <Button size="sm" variant="outline" onClick={() => setActiveTab("marketplace")}>
                <T>Open Marketplace</T>
              </Button>
            </div>
          ) : (
            installedItems.map((plugin) => (
              <InstalledPluginCard
                key={plugin.id}
                environmentId={environmentId}
                plugin={plugin}
                canWrite={canWrite}
                canOpenInOs={overview.canOpenInOs}
                busyKey={busyKey}
                onToggle={handleTogglePlugin}
                onSaveConfig={handleSaveConfig}
                onApprovePendingUpdate={handleApprovePendingUpdate}
                onSkipPendingUpdate={handleSkipPendingUpdate}
                onRequestUninstall={(target) => {
                  setUninstallDeleteData(false);
                  setPendingUninstall(target);
                }}
              />
            ))
          )}
        </SettingsSection>
      ) : null}

      {overview !== null && activeTab === "marketplace" ? (
        <>
          <SettingsSection
            id="a4-plugins-marketplace"
            title={gt`Plugin Marketplace`}
            description={gt`Official starter plugins and configured registry packages.`}
          >
            <div className="px-4 py-3">
              <Input
                type="search"
                size="sm"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.currentTarget.value)}
                placeholder={gt`Search plugins by name, capability, or risk level (L0-L3)…`}
                aria-label={gt`Search marketplace plugins`}
              />
            </div>
            {marketplaceItems.length === 0 ? (
              <div className="px-4 py-6 text-xs text-muted-foreground">
                <T>
                  No catalog plugins match “<Var>{searchQuery}</Var>”.
                </T>
              </div>
            ) : (
              marketplaceItems.map((item) => (
                <MarketplacePluginCard
                  key={item.id}
                  item={item}
                  canWrite={canWrite}
                  busy={busyKey === `install:${item.id}`}
                  onInstall={handleMarketplaceInstallClick}
                />
              ))
            )}
          </SettingsSection>

          <SettingsSection
            id="a4-plugins-link-local"
            title={gt`Link Local Plugin`}
            description={gt`Point A4 directly at a local plugin folder for development (marked DEV), or install a managed snapshot copy.`}
          >
            <div className="flex flex-col gap-3 px-4 py-3.5">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <Input
                    size="sm"
                    font="mono"
                    value={localPluginPath}
                    onChange={(event) => setLocalPluginPath(event.currentTarget.value)}
                    placeholder={gt`/path/to/my-a4-plugin or ~/dev/my-plugin`}
                    aria-label={gt`Local plugin directory path`}
                    disabled={!canWrite || busyKey === "local-install"}
                  />
                </div>
                <div className="w-40 shrink-0">
                  <Select
                    value={localInstallMode}
                    onValueChange={(val) => {
                      if (val === "link" || val === "managed") setLocalInstallMode(val);
                    }}
                    disabled={!canWrite || busyKey === "local-install"}
                  >
                    <SelectTrigger size="sm" aria-label={gt`Local install mode`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="link">
                        <T>Dev Link (Live)</T>
                      </SelectItem>
                      <SelectItem value="managed">
                        <T>Managed Copy</T>
                      </SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
                <Button
                  size="sm"
                  variant="default"
                  disabled={!canWrite || localPluginPath.trim().length === 0 || busyKey !== null}
                  onClick={() => void handleLocalPluginSubmit()}
                >
                  <LinkIcon className="size-3.5" aria-hidden />
                  {localInstallMode === "link" ? <T>Link Plugin</T> : <T>Install Copy</T>}
                </Button>
              </div>
            </div>
          </SettingsSection>
        </>
      ) : null}

      {overview !== null && activeTab === "health" && health !== null ? (
        <SettingsSection
          id="a4-plugins-health"
          title={gt`Health & Sandbox`}
          description={gt`Live Node worker isolation status, active capabilities, and per-hook circuit breakers.`}
          headerAction={
            <Button
              size="sm"
              variant="outline"
              disabled={!canWrite || busyKey !== null}
              onClick={() => void handleReloadAll()}
            >
              <RefreshCwIcon className="size-3.5" aria-hidden />
              <T>Reload All</T>
            </Button>
          }
        >
          <div className="grid grid-cols-2 gap-3 px-4 py-3 sm:grid-cols-4">
            <HealthMetricCard label={gt`Loaded Workers`} value={String(health.loadedCount)} />
            <HealthMetricCard label={gt`Enabled`} value={String(health.enabledCount)} />
            <HealthMetricCard label={gt`Total Installed`} value={String(health.totalInstalled)} />
            <HealthMetricCard label={gt`Degraded`} value={String(health.degradedCount)} />
          </div>
          {health.plugins.length === 0 ? (
            <div className="px-4 py-6 text-xs text-muted-foreground">
              <T>No active plugin workers are currently running.</T>
            </div>
          ) : (
            health.plugins.map((snapshot) => {
              const risk = riskBadgePresentation(snapshot.riskLevel);
              const trust = trustTierPresentation(snapshot.trustTier);
              return (
                <div key={snapshot.id} className="space-y-3 px-4 py-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">{snapshot.name}</span>
                      <span className="font-mono text-xs text-muted-foreground">
                        {`v${snapshot.version}`}
                      </span>
                      <Badge size="sm" variant={trust.badgeVariant}>
                        {trust.label}
                      </Badge>
                      <Badge size="sm" variant={risk.badgeVariant}>
                        {risk.shortLabel}
                      </Badge>
                    </div>
                    <Badge
                      size="sm"
                      variant={snapshot.workerStatus === "running" ? "success" : "error"}
                    >
                      {snapshot.workerStatus === "running" ? (
                        <CheckCircle2Icon aria-hidden />
                      ) : (
                        <ShieldAlertIcon aria-hidden />
                      )}
                      {snapshot.workerStatus === "running" ? (
                        <T>Worker Running</T>
                      ) : (
                        <T>Worker Degraded</T>
                      )}
                    </Badge>
                  </div>
                  <div className="space-y-1.5">
                    {snapshot.hooks.map((hook) => (
                      <div
                        key={hook.capability}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-foreground">{hook.capability}</span>
                          {hook.drivers.length > 0 ? (
                            <span className="text-muted-foreground">
                              <T>
                                drivers: <Var>{hook.drivers.join(", ")}</Var>
                              </T>
                            </span>
                          ) : null}
                        </div>
                        <Badge size="sm" variant={hook.tripped ? "error" : "success"}>
                          {hook.tripped ? (
                            <T>
                              Circuit Open (<Var>{hook.consecutiveFailures}</Var> failures)
                            </T>
                          ) : (
                            <T>
                              Healthy (<Var>{hook.consecutiveFailures}</Var> failures)
                            </T>
                          )}
                        </Badge>
                      </div>
                    ))}
                  </div>
                </div>
              );
            })
          )}
        </SettingsSection>
      ) : null}

      <AlertDialog
        open={pendingConfirmInstall !== null}
        onOpenChange={(open) => {
          if (!open) setPendingConfirmInstall(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Approve <Var>{pendingConfirmInstall?.riskLevel}</Var> permissions for{" "}
                <Var>{pendingConfirmInstall?.name}</Var>
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This plugin requests elevated host permissions. Review the grants below before
                installing:
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {pendingConfirmInstall !== null ? (
            <div className="space-y-2 px-6 pb-4">
              {summarizePermissions(pendingConfirmInstall.permissions).map((perm) => (
                <div
                  key={perm.key}
                  className="rounded-lg border border-border/60 bg-muted/30 px-3 py-2 text-xs"
                >
                  <div className="font-medium text-foreground">{perm.label}</div>
                  {perm.detail ? (
                    <div className="mt-0.5 text-muted-foreground">{perm.detail}</div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button variant="outline">
                  <T>Cancel</T>
                </Button>
              }
            />
            <Button
              variant="default"
              onClick={() => {
                const target = pendingConfirmInstall;
                setPendingConfirmInstall(null);
                if (target) void executeCatalogInstall(target);
              }}
            >
              <T>Approve &amp; Install</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      <AlertDialog
        open={pendingUninstall !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingUninstall(null);
            setUninstallDeleteData(false);
          }
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Uninstall <Var>{pendingUninstall?.name}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This removes the plugin package from the environment and stops its worker sandbox.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="flex items-center justify-between gap-3 px-6 pb-4">
            <span className="text-xs text-muted-foreground">
              <T>Also permanently delete stored plugin data</T>
            </span>
            <Switch
              checked={uninstallDeleteData}
              onCheckedChange={(checked) => setUninstallDeleteData(Boolean(checked))}
              aria-label={gt`Delete plugin data`}
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogClose
              render={
                <Button variant="outline">
                  <T>Cancel</T>
                </Button>
              }
            />
            <Button variant="destructive" onClick={() => void handleConfirmUninstall()}>
              <T>Uninstall</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsPageContainer>
  );
}

function HealthMetricCard({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2.5">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 text-lg font-semibold text-foreground">{value}</div>
    </div>
  );
}

function InstalledPluginCard({
  environmentId,
  plugin,
  canWrite,
  canOpenInOs,
  busyKey,
  onToggle,
  onSaveConfig,
  onApprovePendingUpdate,
  onSkipPendingUpdate,
  onRequestUninstall,
}: {
  readonly environmentId: EnvironmentId;
  readonly plugin: A4InstalledPluginItem;
  readonly canWrite: boolean;
  readonly canOpenInOs: boolean;
  readonly busyKey: string | null;
  readonly onToggle: (plugin: A4InstalledPluginItem, nextEnabled: boolean) => Promise<void>;
  readonly onSaveConfig: (
    pluginId: string,
    config: Readonly<Record<string, unknown>>,
  ) => Promise<string | null>;
  readonly onApprovePendingUpdate: (plugin: A4InstalledPluginItem) => Promise<void>;
  readonly onSkipPendingUpdate: (plugin: A4InstalledPluginItem) => Promise<void>;
  readonly onRequestUninstall: (plugin: A4InstalledPluginItem) => void;
}) {
  const gt = useGT();
  const risk = riskBadgePresentation(plugin.riskLevel);
  const trust = trustTierPresentation(plugin.trustTier);
  const permissionItems = summarizePermissions(plugin.permissions);
  const schemaFields = extractConfigSchemaFields(plugin.configSchema);
  const [configOpen, setConfigOpen] = useState(false);
  const [draftConfig, setDraftConfig] = useState<Record<string, unknown>>(() =>
    buildInitialConfigDraft(schemaFields, plugin.config),
  );
  const [configError, setConfigError] = useState<string | null>(null);

  const escalatedDiff = plugin.pendingUpdate
    ? diffEscalatedPermissions(plugin.permissions, plugin.pendingUpdate.permissions)
    : [];

  const handleSave = async () => {
    setConfigError(null);
    const error = await onSaveConfig(plugin.id, draftConfig);
    if (error !== null) {
      setConfigError(error);
    }
  };

  return (
    <div className="space-y-3 px-4 py-3.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">{plugin.name}</h3>
            <span className="font-mono text-xs text-muted-foreground">{`v${plugin.version}`}</span>
            <Badge size="sm" variant={trust.badgeVariant}>
              {trust.label}
            </Badge>
            <Badge size="sm" variant={risk.badgeVariant}>
              {risk.shortLabel}
            </Badge>
            {plugin.mode === "link" ? (
              <Badge size="sm" variant="outline">
                <T>Linked</T>
              </Badge>
            ) : null}
          </div>
          {plugin.description ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{plugin.description}</p>
          ) : null}
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {Object.keys(plugin.capabilities).map((cap) => (
              <Badge key={cap} size="sm" variant="outline">
                {cap}
              </Badge>
            ))}
            {permissionItems.length === 0 ? (
              <span className="text-xs text-muted-foreground">
                <T>No host permissions requested</T>
              </span>
            ) : (
              permissionItems.map((perm) => (
                <Badge key={perm.key} size="sm" variant="secondary">
                  {perm.label}
                </Badge>
              ))
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Switch
            checked={plugin.enabled}
            disabled={!canWrite || busyKey !== null}
            onCheckedChange={(checked) => void onToggle(plugin, Boolean(checked))}
            aria-label={gt`Enable ${{ name: plugin.name }}`}
          />
          <Button
            size="icon-xs"
            variant="ghost-muted"
            disabled={!canWrite || busyKey !== null}
            aria-label={gt`Uninstall ${{ name: plugin.name }}`}
            onClick={() => onRequestUninstall(plugin)}
          >
            <Trash2Icon className="size-3.5" aria-hidden />
          </Button>
        </div>
      </div>

      {plugin.pendingUpdate !== undefined ? (
        <Alert variant="warning" size="compact">
          <AlertTriangleIcon aria-hidden />
          <AlertTitle>
            <T>
              待批准新权限 · Pending Update v<Var>{plugin.pendingUpdate.version}</Var>
            </T>
          </AlertTitle>
          <AlertDescription>
            <div>
              <T>
                This update requests additional permissions and has been paused until you approve
                it:
              </T>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {escalatedDiff.map((perm) => (
                <Badge key={perm.key} size="sm" variant="warning">
                  {`+ ${perm.label}`}
                </Badge>
              ))}
            </div>
          </AlertDescription>
          <AlertAction>
            <Button
              size="xs"
              variant="default"
              disabled={!canWrite || busyKey !== null}
              onClick={() => void onApprovePendingUpdate(plugin)}
            >
              <T>Approve &amp; Activate</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={!canWrite || busyKey !== null}
              onClick={() => void onSkipPendingUpdate(plugin)}
            >
              <T>Skip</T>
            </Button>
          </AlertAction>
        </Alert>
      ) : null}

      {plugin.inspectableFolders.length > 0 || schemaFields.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {plugin.inspectableFolders.map((folder) => (
            <FolderInspectPopover
              key={`${folder.scope}:${folder.path}`}
              environmentId={environmentId}
              folder={folder}
              canOpenInOs={canOpenInOs && canWrite}
            />
          ))}
          {schemaFields.length > 0 ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                if (!configOpen) {
                  setDraftConfig(buildInitialConfigDraft(schemaFields, plugin.config));
                  setConfigError(null);
                }
                setConfigOpen((prev) => !prev);
              }}
            >
              <SlidersHorizontalIcon className="size-3" aria-hidden />
              <T>Configure</T>
              {configOpen ? (
                <ChevronDownIcon className="size-3" aria-hidden />
              ) : (
                <ChevronRightIcon className="size-3" aria-hidden />
              )}
            </Button>
          ) : null}
        </div>
      ) : null}

      {configOpen && schemaFields.length > 0 ? (
        <div className="space-y-3 rounded-lg border border-border/60 bg-muted/20 p-3">
          {schemaFields.map((field) => (
            <div key={field.key} className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-medium text-foreground">{field.title}</div>
                {field.description ? (
                  <div className="text-xs text-muted-foreground">{field.description}</div>
                ) : null}
              </div>
              <div className="shrink-0">
                {field.kind === "boolean" ? (
                  <Switch
                    checked={Boolean(draftConfig[field.key])}
                    disabled={!canWrite}
                    onCheckedChange={(checked) =>
                      setDraftConfig((prev) => ({ ...prev, [field.key]: Boolean(checked) }))
                    }
                    aria-label={field.title}
                  />
                ) : field.kind === "enum" ? (
                  <div className="w-40">
                    <Select
                      value={String(draftConfig[field.key] ?? field.enumOptions?.[0] ?? "")}
                      disabled={!canWrite}
                      onValueChange={(value) => {
                        if (typeof value === "string") {
                          setDraftConfig((prev) => ({ ...prev, [field.key]: value }));
                        }
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={field.title}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {(field.enumOptions ?? []).map((option) => (
                          <SelectItem key={option} value={option}>
                            {option}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : field.kind === "number" ? (
                  <div className="w-32">
                    <Input
                      type="number"
                      size="compact"
                      disabled={!canWrite}
                      value={String(draftConfig[field.key] ?? "")}
                      onChange={(event) => {
                        const raw = event.currentTarget.value;
                        const num = field.integer ? Number.parseInt(raw, 10) : Number(raw);
                        setDraftConfig((prev) => ({
                          ...prev,
                          [field.key]: Number.isFinite(num) ? num : raw,
                        }));
                      }}
                      aria-label={field.title}
                    />
                  </div>
                ) : (
                  <div className="w-52">
                    <Input
                      type="text"
                      size="compact"
                      disabled={!canWrite}
                      value={String(draftConfig[field.key] ?? "")}
                      onChange={(event) =>
                        setDraftConfig((prev) => ({
                          ...prev,
                          [field.key]: event.currentTarget.value,
                        }))
                      }
                      aria-label={field.title}
                    />
                  </div>
                )}
              </div>
            </div>
          ))}
          {configError !== null ? <p className="text-xs text-destructive">{configError}</p> : null}
          <div className="flex justify-end">
            <Button
              size="xs"
              variant="default"
              disabled={!canWrite || busyKey === `config:${plugin.id}`}
              onClick={() => void handleSave()}
            >
              <T>Save Settings</T>
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function FolderInspectPopover({
  environmentId,
  folder,
  canOpenInOs,
}: {
  readonly environmentId: EnvironmentId;
  readonly folder: A4InspectableFolderRef;
  readonly canOpenInOs: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<A4FolderInspectionResponse | null>(null);

  const fetchPreview = async () => {
    setLoading(true);
    setError(null);
    const res = await inspectA4PluginFolder(environmentId, {
      path: folder.path,
      openInFinder: false,
    });
    setLoading(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setResult(res.data);
  };

  const handleOpenInOs = async () => {
    setOpening(true);
    const res = await inspectA4PluginFolder(environmentId, {
      path: folder.path,
      openInFinder: true,
    });
    setOpening(false);
    if (!res.ok) {
      toastManager.add({
        type: "error",
        title: gt`Could not open folder`,
        description: res.error,
      });
      return;
    }
    setResult(res.data);
    toastManager.add({ type: "success", title: gt`Opened target folder in file manager` });
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) {
          void fetchPreview();
        }
      }}
    >
      <PopoverTrigger
        render={
          <Button size="xs" variant="outline">
            <FolderOpenIcon className="size-3" aria-hidden />
            <T>
              查看目标目录 · <Var>{folder.label}</Var>
            </T>
          </Button>
        }
      />
      <PopoverPopup width="md" align="start">
        <div className="space-y-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <PopoverTitle>{folder.label}</PopoverTitle>
              <p className="mt-1 break-all font-mono text-2xs text-muted-foreground">
                {result?.inspection.resolvedPath ?? folder.path}
              </p>
            </div>
            {canOpenInOs ? (
              <Button
                size="xs"
                variant="outline"
                disabled={opening || result?.inspection.exists === false}
                onClick={() => void handleOpenInOs()}
              >
                <ExternalLinkIcon className="size-3" aria-hidden />
                <T>在 Finder 中打开</T>
              </Button>
            ) : null}
          </div>

          {folder.reason ? (
            <p className="text-xs text-muted-foreground">
              <T>
                Reason: <Var>{folder.reason}</Var>
              </T>
            </p>
          ) : null}

          {loading ? (
            <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
              <Spinner />
              <T>Inspecting directory entries…</T>
            </div>
          ) : error !== null ? (
            <p className="text-xs text-destructive">{error}</p>
          ) : result !== null && !result.inspection.exists ? (
            <p className="text-xs text-muted-foreground">
              <T>Directory does not exist yet on this environment.</T>
            </p>
          ) : result !== null ? (
            <div className="max-h-56 space-y-1 overflow-y-auto rounded-md border border-border/60 bg-muted/20 p-2">
              {result.inspection.entries.length === 0 ? (
                <div className="py-2 text-center text-xs text-muted-foreground">
                  <T>Directory is empty</T>
                </div>
              ) : (
                result.inspection.entries.map((entry) => (
                  <div
                    key={`${entry.kind}:${entry.name}`}
                    className="flex items-center gap-1.5 font-mono text-xs text-foreground"
                  >
                    {entry.kind === "dir" ? (
                      <FolderIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                    ) : (
                      <FileIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                    )}
                    <span className="truncate">{entry.name}</span>
                  </div>
                ))
              )}
              {result.inspection.truncated ? (
                <div className="pt-1 text-2xs text-muted-foreground">
                  <T>
                    Showing first <Var>{result.inspection.entries.length}</Var> entries (filenames
                    only).
                  </T>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

function MarketplacePluginCard({
  item,
  canWrite,
  busy,
  onInstall,
}: {
  readonly item: A4MarketplacePluginItem;
  readonly canWrite: boolean;
  readonly busy: boolean;
  readonly onInstall: (item: A4MarketplacePluginItem) => void;
}) {
  const gt = useGT();
  const risk = riskBadgePresentation(item.riskLevel);
  const trust = trustTierPresentation(item.trustTier);
  const permissions = summarizePermissions(item.permissions);

  return (
    <div className="space-y-2.5 px-4 py-3.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-medium text-foreground">{item.name}</h3>
            <span className="font-mono text-xs text-muted-foreground">{`v${item.version}`}</span>
            <Badge size="sm" variant={trust.badgeVariant}>
              {trust.label}
            </Badge>
            <Badge size="sm" variant={risk.badgeVariant}>
              {risk.label}
            </Badge>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{item.description}</p>
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {Object.keys(item.capabilities).map((cap) => (
              <Badge key={cap} size="sm" variant="outline">
                {cap}
              </Badge>
            ))}
            {permissions.length === 0 ? (
              <Badge size="sm" variant="success">
                <T>Zero host permissions</T>
              </Badge>
            ) : (
              permissions.map((perm) => (
                <Badge key={perm.key} size="sm" variant="secondary">
                  {perm.label}
                </Badge>
              ))
            )}
          </div>
        </div>

        <div className="shrink-0">
          {item.installed && !item.updateAvailable ? (
            <Badge size="control" variant="success">
              <T>
                Installed (v<Var>{item.installedVersion}</Var>)
              </T>
            </Badge>
          ) : (
            <Button
              size="sm"
              variant={item.updateAvailable ? "outline" : "default"}
              disabled={!canWrite || !item.installable || busy}
              onClick={() => onInstall(item)}
            >
              <DownloadIcon className="size-3.5" aria-hidden />
              {busy
                ? gt`Installing…`
                : item.updateAvailable
                  ? gt`Update to v${{ version: item.version }}`
                  : item.installable
                    ? gt`Install`
                    : gt`Unavailable`}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
