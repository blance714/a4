import { mSource, msg } from "gt-react";
import type {
  A4FsScopeGrant,
  A4MarketplacePluginItem,
  A4PermissionRiskLevel,
  A4PluginPermissions,
  A4PluginTrustTier,
} from "./types";

export interface RiskBadgePresentation {
  readonly emoji: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly badgeVariant: "success" | "warning" | "error";
  readonly requiresInstallConfirmation: boolean;
}

export interface TrustTierPresentation {
  readonly label: string;
  readonly badgeVariant: "info" | "warning" | "secondary";
}

export interface PermissionSummaryItem {
  readonly key: string;
  readonly category: "fs" | "network" | "subprocess" | "secrets";
  readonly label: string;
  readonly detail?: string;
}

export interface ConfigSchemaField {
  readonly key: string;
  readonly title: string;
  readonly description?: string;
  readonly kind: "boolean" | "enum" | "number" | "string";
  readonly integer?: boolean;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly enumOptions?: ReadonlyArray<string>;
  readonly defaultValue?: unknown;
}

export function riskBadgePresentation(risk: A4PermissionRiskLevel): RiskBadgePresentation {
  switch (risk) {
    case "L0":
      return {
        emoji: "🟢",
        label: mSource(msg("L0 · Pure Sandbox")),
        shortLabel: "🟢 L0",
        badgeVariant: "success",
        requiresInstallConfirmation: false,
      };
    case "L1":
      return {
        emoji: "🟢",
        label: mSource(msg("L1 · Scoped Sessions")),
        shortLabel: "🟢 L1",
        badgeVariant: "success",
        requiresInstallConfirmation: false,
      };
    case "L2":
      return {
        emoji: "🟡",
        label: mSource(msg("L2 · Workspace / Network")),
        shortLabel: "🟡 L2",
        badgeVariant: "warning",
        requiresInstallConfirmation: true,
      };
    case "L3":
      return {
        emoji: "🔴",
        label: mSource(msg("L3 · Elevated Host Access")),
        shortLabel: "🔴 L3",
        badgeVariant: "error",
        requiresInstallConfirmation: true,
      };
  }
}

export function trustTierPresentation(tier: A4PluginTrustTier): TrustTierPresentation {
  switch (tier) {
    case "official":
      return { label: mSource(msg("Official")), badgeVariant: "info" };
    case "local-dev":
      return { label: mSource(msg("DEV")), badgeVariant: "warning" };
    case "community":
      return { label: mSource(msg("Community")), badgeVariant: "secondary" };
  }
}

function describeFsGrant(grant: A4FsScopeGrant): PermissionSummaryItem {
  if (grant.scope === "pluginData") {
    const access = grant.access ?? "write";
    return {
      key: `fs:pluginData:${access}`,
      category: "fs",
      label: mSource(msg`Plugin data (${{ access }})`),
    };
  }
  if (grant.scope === "activeWorkspace") {
    return {
      key: `fs:activeWorkspace:${grant.access}`,
      category: "fs",
      label: mSource(msg`Active workspace (${{ access: grant.access }})`),
    };
  }
  if (grant.scope === "customPath") {
    return {
      key: `fs:customPath:${grant.path}:${grant.access}`,
      category: "fs",
      label: mSource(msg`Custom folder (${{ access: grant.access }}): ${{ path: grant.path }}`),
      detail: grant.reason,
    };
  }
  return {
    key: `fs:${grant.scope}:${grant.access}`,
    category: "fs",
    label: `${grant.scope} (${grant.access})`,
  };
}

export function summarizePermissions(
  permissions: A4PluginPermissions,
): ReadonlyArray<PermissionSummaryItem> {
  const items: Array<PermissionSummaryItem> = [];
  for (const grant of permissions.fs) {
    items.push(describeFsGrant(grant));
  }
  for (const host of permissions.network) {
    items.push({
      key: `network:${host}`,
      category: "network",
      label: mSource(msg`Network: ${{ host }}`),
    });
  }
  for (const bin of permissions.subprocess) {
    items.push({
      key: `subprocess:${bin}`,
      category: "subprocess",
      label: mSource(msg`Subprocess: ${{ bin }}`),
    });
  }
  for (const secret of permissions.secrets) {
    items.push({
      key: `secret:${secret}`,
      category: "secrets",
      label: mSource(msg`Secret: ${{ secret }}`),
    });
  }
  return items;
}

export function diffEscalatedPermissions(
  current: A4PluginPermissions,
  next: A4PluginPermissions,
): ReadonlyArray<PermissionSummaryItem> {
  const currentKeys = new Set(summarizePermissions(current).map((item) => item.key));
  return summarizePermissions(next).filter((item) => !currentKeys.has(item.key));
}

export function filterMarketplacePlugins(
  entries: ReadonlyArray<A4MarketplacePluginItem>,
  query: string,
): ReadonlyArray<A4MarketplacePluginItem> {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return entries;
  }
  return entries.filter((entry) => {
    const haystack = [
      entry.id,
      entry.name,
      entry.description,
      entry.author,
      entry.riskLevel,
      entry.trustTier,
      ...Object.keys(entry.capabilities),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(normalized);
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function extractConfigSchemaFields(
  configSchema: Readonly<Record<string, unknown>> | undefined,
): ReadonlyArray<ConfigSchemaField> {
  if (!configSchema || !isPlainRecord(configSchema.properties)) {
    return [];
  }
  const fields: Array<ConfigSchemaField> = [];
  for (const [key, rawProp] of Object.entries(configSchema.properties)) {
    if (!isPlainRecord(rawProp)) continue;
    const title = typeof rawProp.title === "string" ? rawProp.title : key;
    const description = typeof rawProp.description === "string" ? rawProp.description : undefined;
    const enumValues = Array.isArray(rawProp.enum)
      ? rawProp.enum.filter((item): item is string => typeof item === "string")
      : undefined;

    if (enumValues && enumValues.length > 0) {
      fields.push({
        key,
        title,
        ...(description === undefined ? {} : { description }),
        kind: "enum",
        enumOptions: enumValues,
        ...(Object.hasOwn(rawProp, "default") ? { defaultValue: rawProp.default } : {}),
      });
      continue;
    }

    const declaredType = typeof rawProp.type === "string" ? rawProp.type : "string";
    if (declaredType === "boolean") {
      fields.push({
        key,
        title,
        ...(description === undefined ? {} : { description }),
        kind: "boolean",
        ...(Object.hasOwn(rawProp, "default") ? { defaultValue: rawProp.default } : {}),
      });
    } else if (declaredType === "number" || declaredType === "integer") {
      fields.push({
        key,
        title,
        ...(description === undefined ? {} : { description }),
        kind: "number",
        integer: declaredType === "integer",
        ...(typeof rawProp.minimum === "number" ? { minimum: rawProp.minimum } : {}),
        ...(typeof rawProp.maximum === "number" ? { maximum: rawProp.maximum } : {}),
        ...(Object.hasOwn(rawProp, "default") ? { defaultValue: rawProp.default } : {}),
      });
    } else {
      fields.push({
        key,
        title,
        ...(description === undefined ? {} : { description }),
        kind: "string",
        ...(Object.hasOwn(rawProp, "default") ? { defaultValue: rawProp.default } : {}),
      });
    }
  }
  return fields;
}

export function buildInitialConfigDraft(
  fields: ReadonlyArray<ConfigSchemaField>,
  currentConfig: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const draft: Record<string, unknown> = { ...currentConfig };
  for (const field of fields) {
    if (Object.hasOwn(draft, field.key)) continue;
    if (field.defaultValue !== undefined) {
      draft[field.key] = field.defaultValue;
    } else if (field.kind === "boolean") {
      draft[field.key] = false;
    } else if (field.kind === "enum") {
      draft[field.key] = field.enumOptions?.[0] ?? "";
    } else if (field.kind === "number") {
      draft[field.key] = field.minimum ?? 0;
    } else {
      draft[field.key] = "";
    }
  }
  return draft;
}
