import { describe, expect, it } from "vite-plus/test";

import {
  buildInitialConfigDraft,
  diffEscalatedPermissions,
  extractConfigSchemaFields,
  filterMarketplacePlugins,
  riskBadgePresentation,
  summarizePermissions,
  trustTierPresentation,
} from "./A4PluginsSettings.logic";
import type { A4MarketplacePluginItem } from "./types";

describe("A4PluginsSettings.logic", () => {
  it("maps L0-L3 risk levels and trust tiers accurately", () => {
    expect(riskBadgePresentation("L0")).toMatchObject({
      shortLabel: "🟢 L0",
      badgeVariant: "success",
      requiresInstallConfirmation: false,
    });
    expect(riskBadgePresentation("L1")).toMatchObject({
      shortLabel: "🟢 L1",
      badgeVariant: "success",
      requiresInstallConfirmation: false,
    });
    expect(riskBadgePresentation("L2")).toMatchObject({
      shortLabel: "🟡 L2",
      badgeVariant: "warning",
      requiresInstallConfirmation: true,
    });
    expect(riskBadgePresentation("L3")).toMatchObject({
      shortLabel: "🔴 L3",
      badgeVariant: "error",
      requiresInstallConfirmation: true,
    });

    expect(trustTierPresentation("official")).toEqual({ label: "Official", badgeVariant: "info" });
    expect(trustTierPresentation("local-dev")).toEqual({ label: "DEV", badgeVariant: "warning" });
    expect(trustTierPresentation("community")).toEqual({
      label: "Community",
      badgeVariant: "secondary",
    });
  });

  it("summarizes permissions and computes escalation diffs", () => {
    const current = {
      fs: [{ scope: "providerSessions:antigravity" as const, access: "write" as const }],
      network: [],
      subprocess: [],
      secrets: [],
    };
    const next = {
      fs: [
        { scope: "providerSessions:antigravity" as const, access: "write" as const },
        {
          scope: "customPath" as const,
          path: "~/Documents/notes",
          access: "read" as const,
          reason: "Index local notes",
        },
      ],
      network: ["api.example.com"],
      subprocess: [],
      secrets: [],
    };

    const summary = summarizePermissions(next);
    expect(summary).toHaveLength(3);
    const escalated = diffEscalatedPermissions(current, next);
    expect(escalated.map((item) => item.category)).toEqual(["fs", "network"]);
    expect(escalated[0]?.detail).toBe("Index local notes");
  });

  it("extracts dynamic configSchema fields and merges defaults with saved values", () => {
    const fields = extractConfigSchemaFields({
      type: "object",
      properties: {
        enabled: { type: "boolean", title: "Enabled", default: true },
        profile: { type: "string", enum: ["balanced", "aggressive"], default: "balanced" },
        maxTokens: { type: "integer", minimum: 500, maximum: 8000, default: 2000 },
        prefix: { type: "string", description: "Optional tag" },
      },
    });
    expect(fields.map((field) => `${field.key}:${field.kind}`)).toEqual([
      "enabled:boolean",
      "profile:enum",
      "maxTokens:number",
      "prefix:string",
    ]);

    const draft = buildInitialConfigDraft(fields, { profile: "aggressive" });
    expect(draft).toEqual({
      enabled: true,
      profile: "aggressive",
      maxTokens: 2000,
      prefix: "",
    });
  });

  it("filters marketplace plugins across id, description, capabilities, and risk level", () => {
    const items: ReadonlyArray<A4MarketplacePluginItem> = [
      {
        id: "antigravity-native-rewind",
        name: "Antigravity Native Rewind",
        version: "0.2.0",
        description: "In-place rollback",
        author: "A4 Official",
        trustTier: "official",
        capabilities: { "provider.rewind.byTimestamp": "^1.0" },
        permissions: { fs: [], network: [], subprocess: [], secrets: [] },
        riskLevel: "L1",
        installed: false,
        updateAvailable: false,
        installable: true,
      },
      {
        id: "a4-token-diet",
        name: "A4 Token Diet",
        version: "0.1.0",
        description: "Compacts prompt instructions",
        author: "A4 Official",
        trustTier: "official",
        capabilities: { "harness.acp.instructions": "^1.0" },
        permissions: { fs: [], network: [], subprocess: [], secrets: [] },
        riskLevel: "L0",
        installed: true,
        installedVersion: "0.1.0",
        updateAvailable: false,
        installable: true,
      },
    ];

    expect(filterMarketplacePlugins(items, "rewind").map((item) => item.id)).toEqual([
      "antigravity-native-rewind",
    ]);
    expect(filterMarketplacePlugins(items, "L0").map((item) => item.id)).toEqual(["a4-token-diet"]);
    expect(filterMarketplacePlugins(items, "harness.acp").map((item) => item.id)).toEqual([
      "a4-token-diet",
    ]);
    expect(filterMarketplacePlugins(items, "")).toHaveLength(2);
  });
});
