import type {
  A4ContributionCondition,
  A4HarnessFragment,
  A4HarnessInstructionPatch,
  A4HarnessSection,
  A4HarnessSlot,
  A4McpCatalogPatch,
  A4McpCatalogRule,
  A4McpDiscoveryMode,
  A4McpMatch,
  A4McpOperationName,
  A4McpRole,
  A4McpToolRegistrationDescriptor,
  A4McpVisibility,
  A4McpWhen,
  A4ObjectJsonSchema,
} from "./PluginTypes.ts";
import type { A4LoadedPluginContributionEntry } from "./PluginManager.ts";

const RESERVED_TRANSPORT_TOOLS: ReadonlySet<string> = new Set(["tool_search", "tool_call"]);
const DESTRUCTIVE_OR_WRITE_OPERATIONS: ReadonlySet<A4McpOperationName> = new Set([
  "orchestration.delegate",
  "orchestration.send",
  "orchestration.cancel",
]);
const OPEN_WORLD_OPERATIONS: ReadonlySet<A4McpOperationName> = new Set([
  "orchestration.delegate",
  "orchestration.send",
]);
const READ_ONLY_OPERATIONS: ReadonlySet<A4McpOperationName> = new Set([
  "orchestration.capabilities",
  "orchestration.resolve",
  "orchestration.awaitTask",
  "orchestration.taskStatus",
  "skills.list",
  "skills.read",
]);

const MAX_PLUGIN_TOOL_NAME_LEN = 64;
const MAX_SCHEMA_DEPTH = 10;
const PLUGIN_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

export interface A4CatalogSessionContext {
  readonly role: A4McpRole;
  readonly driver?: string;
  readonly discovery: A4McpDiscoveryMode;
  readonly platform: NodeJS.Platform;
  readonly hasMcp: boolean;
  readonly hasBrowserTools: boolean;
  readonly hasDeviceTools: boolean;
}

export interface A4BaseMcpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly isEnabled?: () => boolean;
}

export interface CompiledPluginToolBinding {
  readonly pluginId: string;
  readonly descriptor: A4McpToolRegistrationDescriptor;
  readonly allowedOperations: ReadonlyArray<A4McpOperationName>;
  readonly effectiveDeadlineMs: number;
  readonly allowRemoteDelegation: boolean;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
}

export interface CompiledMcpGuidance {
  readonly key: string;
  readonly id: string;
  readonly ownerPluginId: string;
  readonly text: string;
}

export interface CompiledMcpTool {
  readonly name: string;
  readonly source: "upstream" | "plugin";
  readonly visibility: A4McpVisibility | "default";
  readonly description: string;
  readonly canonicalDescription: string;
  readonly inputSchema: unknown;
  readonly isEnabled?: () => boolean;
  readonly pluginTool?: CompiledPluginToolBinding;
  readonly guidances: ReadonlyArray<CompiledMcpGuidance>;
}

export interface CompiledSkillSessionDefault {
  readonly pluginId: string;
  readonly ruleId: string;
  readonly delivery: "on-demand";
  readonly via: string;
  readonly match?: A4McpMatch;
}

export interface CompiledInstructionSection {
  readonly id: A4HarnessSection;
  readonly content: string;
}

export interface CompiledInstructionSlots {
  readonly catalog?: string;
  readonly skillNames?: string;
  readonly skillCount?: string;
  readonly eagerNames?: string;
}

export interface CompiledMcpToolExplanation {
  readonly name: string;
  readonly source: "upstream" | "plugin" | "unknown";
  readonly visibility: A4McpVisibility | "default";
  readonly visibilityOwner?: string;
  readonly patchedBy: ReadonlyArray<string>;
}

export interface EffectiveMcpCatalog {
  readonly fingerprint: string;
  readonly context: A4CatalogSessionContext;
  readonly tools: ReadonlyArray<CompiledMcpTool>;
  readonly toolsByName: ReadonlyMap<string, CompiledMcpTool>;
  readonly pluginToolsByName: ReadonlyMap<string, CompiledPluginToolBinding>;
  readonly textTransformsByTool: ReadonlyMap<
    string,
    ReadonlyArray<{ readonly pluginId: string; readonly handlerId: string }>
  >;
  readonly observersByTool: ReadonlyMap<
    string,
    ReadonlyArray<{ readonly pluginId: string; readonly handlerId: string }>
  >;
  readonly sessionSkillDefault: CompiledSkillSessionDefault | undefined;
  readonly instructionPatches: ReadonlyArray<{
    readonly pluginId: string;
    readonly patch: A4HarnessInstructionPatch;
  }>;
  readonly diagnostics: ReadonlyArray<string>;
  readonly applyInstructionPatches: (
    baseSections: ReadonlyArray<CompiledInstructionSection>,
    slots?: CompiledInstructionSlots,
  ) => ReadonlyArray<CompiledInstructionSection>;
  readonly explain: (toolName: string) => CompiledMcpToolExplanation;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPrefixMatch(match: A4McpMatch): match is { readonly prefix: string } {
  return !Array.isArray(match) && typeof match === "object" && match !== null && "prefix" in match;
}

export function matchesToolSelector(match: A4McpMatch, toolName: string): boolean {
  if (isPrefixMatch(match)) {
    return match.prefix.length > 0 && toolName.startsWith(match.prefix);
  }
  return match.includes(toolName);
}

function isSelectorCoveredByGrants(
  selector: A4McpMatch,
  grants: ReadonlyArray<A4McpMatch> | undefined,
): boolean {
  if (grants === undefined || grants.length === 0) return false;
  if (isPrefixMatch(selector)) {
    return grants.some((grant) => isPrefixMatch(grant) && selector.prefix.startsWith(grant.prefix));
  }
  return selector.every((name) => grants.some((grant) => matchesToolSelector(grant, name)));
}

function matchesWhen(when: A4McpWhen | undefined, ctx: A4CatalogSessionContext): boolean {
  if (when === undefined) return true;
  if (when.role !== undefined && when.role !== ctx.role) return false;
  if (when.driver !== undefined) {
    if (ctx.driver === undefined) return false;
    if (Array.isArray(when.driver)) {
      if (!when.driver.includes(ctx.driver)) return false;
    } else if (when.driver !== ctx.driver) {
      return false;
    }
  }
  if (when.discovery !== undefined && when.discovery !== ctx.discovery) return false;
  if (when.platform !== undefined && when.platform !== ctx.platform) return false;
  if (when.hasMcp !== undefined && when.hasMcp !== ctx.hasMcp) return false;
  if (when.hasBrowserTools !== undefined && when.hasBrowserTools !== ctx.hasBrowserTools) {
    return false;
  }
  if (when.hasDeviceTools !== undefined && when.hasDeviceTools !== ctx.hasDeviceTools) {
    return false;
  }
  return true;
}

function isBoundedLocalJsonSchema(schema: unknown, depth = 0): boolean {
  if (depth > MAX_SCHEMA_DEPTH) return false;
  if (schema === null || typeof schema !== "object") return false;
  if (Array.isArray(schema)) {
    return schema.every((item) => isBoundedLocalJsonSchema(item, depth + 1));
  }
  const rec = schema as Record<string, unknown>;
  if (typeof rec.$ref === "string" || typeof rec.$dynamicRef === "string") {
    return false;
  }
  for (const [key, value] of Object.entries(rec)) {
    if (
      key === "properties" ||
      key === "$defs" ||
      key === "definitions" ||
      key === "patternProperties"
    ) {
      if (isPlainRecord(value)) {
        for (const propSchema of Object.values(value)) {
          if (!isBoundedLocalJsonSchema(propSchema, depth + 1)) return false;
        }
      }
    } else if (
      key === "items" ||
      key === "additionalProperties" ||
      key === "anyOf" ||
      key === "oneOf" ||
      key === "allOf"
    ) {
      if (typeof value === "object" && value !== null) {
        if (!isBoundedLocalJsonSchema(value, depth + 1)) return false;
      }
    }
  }
  return true;
}

function isValidObjectSchema(schema: unknown): schema is A4ObjectJsonSchema {
  return isPlainRecord(schema) && schema.type === "object" && isBoundedLocalJsonSchema(schema);
}

function visibilityRank(v: A4McpVisibility | "default"): number {
  switch (v) {
    case "hidden":
      return 3;
    case "deferred":
      return 2;
    case "eager":
      return 1;
    case "default":
      return 0;
  }
}

function applySchemaParameterDescriptions(
  inputSchema: unknown,
  parameterDescriptions: Readonly<Record<string, string | null>> | undefined,
): unknown {
  if (parameterDescriptions === undefined || !isPlainRecord(inputSchema)) {
    return inputSchema;
  }
  if (!isPlainRecord(inputSchema.properties)) {
    return inputSchema;
  }
  let changed = false;
  const nextProperties: Record<string, unknown> = { ...inputSchema.properties };
  for (const [paramName, nextDesc] of Object.entries(parameterDescriptions)) {
    const existingProp = nextProperties[paramName];
    if (!isPlainRecord(existingProp)) {
      continue;
    }
    const clonedProp: Record<string, unknown> = { ...existingProp };
    if (nextDesc === null) {
      if (Object.hasOwn(clonedProp, "description")) {
        delete clonedProp.description;
        changed = true;
      }
    } else if (clonedProp.description !== nextDesc) {
      clonedProp.description = nextDesc;
      changed = true;
    }
    nextProperties[paramName] = clonedProp;
  }
  return changed ? { ...inputSchema, properties: nextProperties } : inputSchema;
}

function deriveToolAnnotations(operations: ReadonlyArray<A4McpOperationName>): {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
} {
  const allReadOnly =
    operations.length > 0 && operations.every((op) => READ_ONLY_OPERATIONS.has(op));
  const hasDestructive = operations.some((op) => DESTRUCTIVE_OR_WRITE_OPERATIONS.has(op));
  const hasOpenWorld = operations.some((op) => OPEN_WORLD_OPERATIONS.has(op));
  return {
    readOnlyHint: allReadOnly,
    destructiveHint: hasDestructive,
    idempotentHint: allReadOnly,
    openWorldHint: hasOpenWorld,
  };
}

function renderFragments(
  fragments: ReadonlyArray<A4HarnessFragment>,
  slots: CompiledInstructionSlots | undefined,
): string {
  const parts: Array<string> = [];
  for (const fragment of fragments) {
    if (typeof fragment === "string") {
      parts.push(fragment);
    } else {
      const slotName: A4HarnessSlot = fragment.slot;
      const value = slots?.[slotName];
      if (typeof value === "string" && value.length > 0) {
        parts.push(value);
      }
    }
  }
  return parts.join("");
}

function computeSimpleFingerprint(payload: unknown): string {
  const text = JSON.stringify(payload);
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `a4cat_${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export function hasActiveMcpOrHarnessContributions(
  entries: ReadonlyArray<A4LoadedPluginContributionEntry>,
): boolean {
  return entries.some((entry) => {
    const c = entry.contributions;
    return (
      c.sessionDefaults.length > 0 ||
      c.instructionPatches.length > 0 ||
      c.catalogRules.length > 0 ||
      c.catalogPatches.length > 0 ||
      c.tools.length > 0 ||
      c.textTransforms.length > 0 ||
      c.observers.length > 0
    );
  });
}

export function compileEffectiveMcpCatalog(input: {
  readonly entries: ReadonlyArray<A4LoadedPluginContributionEntry>;
  readonly baseTools: ReadonlyArray<A4BaseMcpToolDescriptor>;
  readonly context: A4CatalogSessionContext;
  readonly generation?: number;
}): EffectiveMcpCatalog | undefined {
  const { entries, baseTools, context, generation = 0 } = input;
  if (!hasActiveMcpOrHarnessContributions(entries)) {
    return undefined;
  }

  const diagnostics: Array<string> = [];
  const baseToolNames = new Set(baseTools.map((tool) => tool.name));
  const pluginToolsByName = new Map<string, CompiledPluginToolBinding>();

  // 1. Validate and collect plugin-registered tools (no collisions with upstream or reserved names).
  for (const entry of entries) {
    const caps = entry.manifest.capabilities;
    const mcpPerm = entry.manifest.permissions.mcp;
    if (!Object.hasOwn(caps, "mcp.tools.register") || mcpPerm === undefined) continue;
    if (!mcpPerm.roles.includes(context.role)) continue;

    for (const tool of entry.contributions.tools) {
      if (
        tool.name.length === 0 ||
        tool.name.length > MAX_PLUGIN_TOOL_NAME_LEN ||
        !PLUGIN_TOOL_NAME_RE.test(tool.name)
      ) {
        diagnostics.push(
          `Rejected invalid plugin tool name "${tool.name}" from "${entry.pluginId}"`,
        );
        continue;
      }
      if (RESERVED_TRANSPORT_TOOLS.has(tool.name) || baseToolNames.has(tool.name)) {
        diagnostics.push(
          `Rejected plugin tool "${tool.name}" from "${entry.pluginId}": name is reserved`,
        );
        continue;
      }
      if (pluginToolsByName.has(tool.name)) {
        diagnostics.push(`Rejected duplicate plugin tool "${tool.name}" from "${entry.pluginId}"`);
        continue;
      }
      const toolPerm = mcpPerm.tools?.[tool.name];
      if (toolPerm === undefined || !toolPerm.roles.includes(context.role)) {
        diagnostics.push(
          `Skipped plugin tool "${tool.name}" from "${entry.pluginId}": not permitted for role "${context.role}"`,
        );
        continue;
      }
      if (!isValidObjectSchema(tool.inputSchema) || !isValidObjectSchema(tool.outputSchema)) {
        diagnostics.push(
          `Rejected plugin tool "${tool.name}" from "${entry.pluginId}": invalid local JSON Schema`,
        );
        continue;
      }
      const hasOpsCap = Object.hasOwn(caps, "mcp.operations.invoke");
      if (tool.operations.length > 0 && !hasOpsCap) {
        diagnostics.push(
          `Rejected plugin tool "${tool.name}" from "${entry.pluginId}": missing mcp.operations.invoke`,
        );
        continue;
      }
      const invalidOp = tool.operations.find((op) => !toolPerm.operations.includes(op));
      if (invalidOp !== undefined) {
        diagnostics.push(
          `Rejected plugin tool "${tool.name}" from "${entry.pluginId}": unauthorized operation "${invalidOp}"`,
        );
        continue;
      }
      const effectiveDeadlineMs = Math.max(
        1_000,
        Math.min(tool.deadlineMs, toolPerm.maxDeadlineMs, 300_000),
      );
      pluginToolsByName.set(tool.name, {
        pluginId: entry.pluginId,
        descriptor: tool,
        allowedOperations: tool.operations,
        effectiveDeadlineMs,
        allowRemoteDelegation: mcpPerm.remoteDelegation === true,
        annotations: deriveToolAnnotations(tool.operations),
      });
    }
  }

  // 2. Collect all candidate tools (upstream + compiled plugin tools).
  const candidateToolNames = new Set<string>([...baseToolNames, ...pluginToolsByName.keys()]);
  const enabledCandidateNames = new Set<string>();
  for (const base of baseTools) {
    if (base.isEnabled === undefined || base.isEnabled()) {
      enabledCandidateNames.add(base.name);
    }
  }
  for (const name of pluginToolsByName.keys()) {
    enabledCandidateNames.add(name);
  }

  // 3. Collect authorized visibility rules & resolve requiresTools cleanly.
  const authorizedRules: Array<{ readonly pluginId: string; readonly rule: A4McpCatalogRule }> = [];
  for (const entry of entries) {
    const caps = entry.manifest.capabilities;
    const mcpPerm = entry.manifest.permissions.mcp;
    if (!Object.hasOwn(caps, "mcp.catalog.visibility") || mcpPerm === undefined) continue;
    if (!mcpPerm.roles.includes(context.role)) continue;
    for (const rule of entry.contributions.catalogRules) {
      if (!matchesWhen(rule.when, context)) continue;
      if (!isSelectorCoveredByGrants(rule.match, mcpPerm.visibility)) {
        diagnostics.push(
          `Skipped catalog rule "${rule.id}" from "${entry.pluginId}": selector exceeds visibility grant`,
        );
        continue;
      }
      authorizedRules.push({ pluginId: entry.pluginId, rule });
    }
  }

  const visibilityByTool = new Map<
    string,
    { readonly visibility: A4McpVisibility; readonly owner: string }
  >();

  // Fixed-point pass for visibility rules so hidden dependencies cannot satisfy requiresTools.
  const maxPasses = Math.max(2, authorizedRules.length + 1);
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let changed = false;
    const nextVisibility = new Map<
      string,
      { readonly visibility: A4McpVisibility; readonly owner: string }
    >();

    for (const { pluginId, rule } of authorizedRules) {
      const reqs = rule.requiresTools ?? [];
      const reqsMet = reqs.every(
        (reqName) =>
          enabledCandidateNames.has(reqName) &&
          visibilityByTool.get(reqName)?.visibility !== "hidden" &&
          !matchesToolSelector(rule.match, reqName),
      );
      if (!reqsMet) continue;

      for (const toolName of candidateToolNames) {
        if (!matchesToolSelector(rule.match, toolName)) continue;
        if (RESERVED_TRANSPORT_TOOLS.has(toolName) && rule.visibility === "hidden") {
          diagnostics.push(
            `Blocked attempt by "${pluginId}" to hide reserved transport tool "${toolName}"`,
          );
          continue;
        }
        const existing = nextVisibility.get(toolName);
        if (
          existing === undefined ||
          visibilityRank(rule.visibility) > visibilityRank(existing.visibility)
        ) {
          nextVisibility.set(toolName, { visibility: rule.visibility, owner: pluginId });
        }
      }
    }

    if (nextVisibility.size !== visibilityByTool.size) {
      changed = true;
    } else {
      for (const [name, val] of nextVisibility) {
        if (visibilityByTool.get(name)?.visibility !== val.visibility) {
          changed = true;
          break;
        }
      }
    }
    visibilityByTool.clear();
    for (const [name, val] of nextVisibility) {
      visibilityByTool.set(name, val);
    }
    if (!changed) break;
  }

  const isConditionSatisfied = (cond: A4ContributionCondition): boolean => {
    if (!matchesWhen(cond.when, context)) return false;
    if (cond.requiresTools === undefined || cond.requiresTools.length === 0) return true;
    return cond.requiresTools.every(
      (reqName) =>
        enabledCandidateNames.has(reqName) &&
        visibilityByTool.get(reqName)?.visibility !== "hidden",
    );
  };

  // 4. Collect authorized presentation patches.
  const patchesByTool = new Map<
    string,
    Array<{ readonly pluginId: string; readonly patch: A4McpCatalogPatch }>
  >();
  for (const entry of entries) {
    const caps = entry.manifest.capabilities;
    const mcpPerm = entry.manifest.permissions.mcp;
    if (!Object.hasOwn(caps, "mcp.catalog.presentation") || mcpPerm === undefined) continue;
    if (!mcpPerm.roles.includes(context.role)) continue;
    for (const patch of entry.contributions.catalogPatches) {
      if (!isConditionSatisfied(patch)) continue;
      if (!isSelectorCoveredByGrants(patch.match, mcpPerm.presentation)) {
        diagnostics.push(
          `Skipped catalog patch "${patch.id}" from "${entry.pluginId}": selector exceeds presentation grant`,
        );
        continue;
      }
      for (const toolName of candidateToolNames) {
        if (!matchesToolSelector(patch.match, toolName)) continue;
        const list = patchesByTool.get(toolName) ?? [];
        list.push({ pluginId: entry.pluginId, patch });
        patchesByTool.set(toolName, list);
      }
    }
  }

  // 5. Build compiled tools list preserving upstream order, followed by plugin tools sorted by name.
  const compiledTools: Array<CompiledMcpTool> = [];
  const toolsByName = new Map<string, CompiledMcpTool>();
  const patchOwnersByTool = new Map<string, ReadonlyArray<string>>();

  const compileOneTool = (
    name: string,
    source: "upstream" | "plugin",
    canonicalDescription: string,
    rawInputSchema: unknown,
    isEnabled?: () => boolean,
    pluginTool?: CompiledPluginToolBinding,
  ): CompiledMcpTool => {
    const vis = visibilityByTool.get(name)?.visibility ?? "default";
    const appliedPatches = patchesByTool.get(name) ?? [];
    let description = canonicalDescription;
    let inputSchema = rawInputSchema;
    const guidances: Array<CompiledMcpGuidance> = [];
    const owners: Array<string> = [];

    for (const { pluginId, patch } of appliedPatches) {
      if (typeof patch.description === "string" && patch.description.trim().length > 0) {
        description = patch.description.trim();
        owners.push(pluginId);
      }
      if (patch.parameterDescriptions !== undefined) {
        inputSchema = applySchemaParameterDescriptions(inputSchema, patch.parameterDescriptions);
        owners.push(pluginId);
      }
      if (patch.guidance !== undefined && patch.guidance.text.trim().length > 0) {
        guidances.push({
          key: `${pluginId}:${patch.guidance.id}`,
          id: patch.guidance.id,
          ownerPluginId: pluginId,
          text: patch.guidance.text.trim(),
        });
        owners.push(pluginId);
      }
    }

    guidances.sort((a, b) => a.key.localeCompare(b.key));
    patchOwnersByTool.set(name, Array.from(new Set(owners)));

    return {
      name,
      source,
      visibility: vis,
      description,
      canonicalDescription,
      inputSchema,
      ...(isEnabled === undefined ? {} : { isEnabled }),
      ...(pluginTool === undefined ? {} : { pluginTool }),
      guidances,
    };
  };

  for (const base of baseTools) {
    const compiled = compileOneTool(
      base.name,
      "upstream",
      base.description,
      base.inputSchema,
      base.isEnabled,
    );
    compiledTools.push(compiled);
    toolsByName.set(compiled.name, compiled);
  }
  const sortedPluginTools = [...pluginToolsByName.values()].toSorted((a, b) =>
    a.descriptor.name.localeCompare(b.descriptor.name),
  );
  for (const binding of sortedPluginTools) {
    const compiled = compileOneTool(
      binding.descriptor.name,
      "plugin",
      binding.descriptor.description,
      binding.descriptor.inputSchema,
      undefined,
      binding,
    );
    compiledTools.push(compiled);
    toolsByName.set(compiled.name, compiled);
  }

  // 6. Collect authorized text transforms & observers (exact tool names only, never transport tools).
  const textTransformsByTool = new Map<
    string,
    Array<{ readonly pluginId: string; readonly handlerId: string }>
  >();
  const observersByTool = new Map<
    string,
    Array<{ readonly pluginId: string; readonly handlerId: string }>
  >();

  for (const entry of entries) {
    const caps = entry.manifest.capabilities;
    const mcpPerm = entry.manifest.permissions.mcp;
    if (mcpPerm === undefined || !mcpPerm.roles.includes(context.role)) continue;

    if (Object.hasOwn(caps, "mcp.results.transform") && mcpPerm.transform !== undefined) {
      const granted = new Set(mcpPerm.transform);
      for (const tx of entry.contributions.textTransforms) {
        for (const toolName of tx.match) {
          if (RESERVED_TRANSPORT_TOOLS.has(toolName) || !granted.has(toolName)) continue;
          const list = textTransformsByTool.get(toolName) ?? [];
          list.push({ pluginId: entry.pluginId, handlerId: tx.id });
          textTransformsByTool.set(toolName, list);
        }
      }
    }

    if (Object.hasOwn(caps, "mcp.results.observe") && mcpPerm.observe !== undefined) {
      const granted = new Set(mcpPerm.observe);
      for (const obs of entry.contributions.observers) {
        for (const toolName of obs.match) {
          if (!granted.has(toolName)) continue;
          const list = observersByTool.get(toolName) ?? [];
          list.push({ pluginId: entry.pluginId, handlerId: obs.id });
          observersByTool.set(toolName, list);
        }
      }
    }
  }

  // 7. Collect authorized session skill defaults (requires active non-hidden `via` tool).
  let sessionSkillDefault: CompiledSkillSessionDefault | undefined;
  for (const entry of entries) {
    const caps = entry.manifest.capabilities;
    const harnessPerm = entry.manifest.permissions.harness;
    if (
      !Object.hasOwn(caps, "harness.session.defaults") ||
      harnessPerm === undefined ||
      harnessPerm.deferSkills !== true ||
      !harnessPerm.roles.includes(context.role)
    ) {
      continue;
    }
    for (const rule of entry.contributions.sessionDefaults) {
      if (!isConditionSatisfied(rule)) continue;
      const viaTool = toolsByName.get(rule.skills.via);
      if (viaTool === undefined || viaTool.visibility === "hidden") {
        diagnostics.push(
          `Skipped session default "${rule.id}" from "${entry.pluginId}": via tool "${rule.skills.via}" is unavailable`,
        );
        continue;
      }
      if (sessionSkillDefault === undefined) {
        sessionSkillDefault = {
          pluginId: entry.pluginId,
          ruleId: rule.id,
          delivery: rule.skills.delivery,
          via: rule.skills.via,
          ...(rule.skills.match === undefined ? {} : { match: rule.skills.match }),
        };
      }
    }
  }

  // 8. Collect authorized harness instruction patches.
  const instructionPatches: Array<{
    readonly pluginId: string;
    readonly patch: A4HarnessInstructionPatch;
  }> = [];
  for (const entry of entries) {
    const caps = entry.manifest.capabilities;
    const harnessPerm = entry.manifest.permissions.harness;
    if (
      !Object.hasOwn(caps, "harness.instructions") ||
      harnessPerm === undefined ||
      !harnessPerm.roles.includes(context.role)
    ) {
      continue;
    }
    const allowedSections = new Set(harnessPerm.sections ?? []);
    for (const patch of entry.contributions.instructionPatches) {
      if (!allowedSections.has(patch.section)) continue;
      if (!isConditionSatisfied(patch)) continue;
      instructionPatches.push({ pluginId: entry.pluginId, patch });
    }
  }

  const applyInstructionPatches = (
    baseSections: ReadonlyArray<CompiledInstructionSection>,
    slots?: CompiledInstructionSlots,
  ): ReadonlyArray<CompiledInstructionSection> => {
    if (instructionPatches.length === 0) return baseSections;

    const omittedSections = new Set<A4HarnessSection>();
    const replacedSections = new Map<A4HarnessSection, string>();
    const appendedBySection = new Map<
      A4HarnessSection,
      Array<{ readonly key: string; readonly text: string }>
    >();

    for (const { pluginId, patch } of instructionPatches) {
      if (patch.action === "omit") {
        if (!omittedSections.has(patch.section) && !replacedSections.has(patch.section)) {
          omittedSections.add(patch.section);
        }
      } else if (patch.action === "replace") {
        if (!omittedSections.has(patch.section) && !replacedSections.has(patch.section)) {
          replacedSections.set(patch.section, renderFragments(patch.content, slots));
        }
      } else {
        const list = appendedBySection.get(patch.section) ?? [];
        list.push({
          key: `${pluginId}:${patch.id}`,
          text: renderFragments(patch.content, slots),
        });
        appendedBySection.set(patch.section, list);
      }
    }

    const result: Array<CompiledInstructionSection> = [];
    const handledSections = new Set<A4HarnessSection>();
    for (const base of baseSections) {
      handledSections.add(base.id);
      if (omittedSections.has(base.id)) continue;
      let content = replacedSections.get(base.id) ?? base.content;
      const appends = appendedBySection.get(base.id);
      if (appends !== undefined && appends.length > 0) {
        const sortedAppends = appends.toSorted((a, b) => a.key.localeCompare(b.key));
        const suffix = sortedAppends
          .map((item) => item.text)
          .filter((t) => t.length > 0)
          .join("\n\n");
        if (suffix.length > 0) {
          content = content.length > 0 ? `${content}\n\n${suffix}` : suffix;
        }
      }
      if (content.trim().length > 0) {
        result.push({ id: base.id, content });
      }
    }

    // Allow replace/append patches targeting sections not present in baseSections (e.g., subagent).
    const extraSections: Array<A4HarnessSection> = [
      "orchestration",
      "subagent",
      "browser",
      "devices",
      "deferred_proxy",
      "acp_fallback",
    ];
    for (const section of extraSections) {
      if (handledSections.has(section) || omittedSections.has(section)) continue;
      const replaced = replacedSections.get(section);
      const appends = appendedBySection.get(section);
      if (replaced === undefined && (appends === undefined || appends.length === 0)) continue;
      let content = replaced ?? "";
      if (appends !== undefined && appends.length > 0) {
        const suffix = appends
          .toSorted((a, b) => a.key.localeCompare(b.key))
          .map((item) => item.text)
          .filter((t) => t.length > 0)
          .join("\n\n");
        if (suffix.length > 0) {
          content = content.length > 0 ? `${content}\n\n${suffix}` : suffix;
        }
      }
      if (content.trim().length > 0) {
        result.push({ id: section, content });
      }
    }

    return result;
  };

  const fingerprint = computeSimpleFingerprint({
    generation,
    context,
    plugins: entries.map((e) => ({ id: e.pluginId, version: e.version, config: e.config })),
    tools: compiledTools.map((t) => ({
      name: t.name,
      visibility: t.visibility,
      description: t.description,
    })),
    sessionSkillDefault,
    instructionPatchIds: instructionPatches.map((p) => `${p.pluginId}:${p.patch.id}`),
  });

  return {
    fingerprint,
    context,
    tools: compiledTools,
    toolsByName,
    pluginToolsByName,
    textTransformsByTool,
    observersByTool,
    sessionSkillDefault,
    instructionPatches,
    diagnostics,
    applyInstructionPatches,
    explain: (toolName) => {
      const tool = toolsByName.get(toolName);
      if (tool === undefined) {
        return {
          name: toolName,
          source: "unknown",
          visibility: "default",
          patchedBy: [],
        };
      }
      const visOwner = visibilityByTool.get(toolName)?.owner;
      return {
        name: toolName,
        source: tool.source,
        visibility: tool.visibility,
        ...(visOwner === undefined ? {} : { visibilityOwner: visOwner }),
        patchedBy: patchOwnersByTool.get(toolName) ?? [],
      };
    },
  };
}
