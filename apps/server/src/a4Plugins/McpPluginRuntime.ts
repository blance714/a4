import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  compileEffectiveMcpCatalog,
  hasActiveMcpOrHarnessContributions,
  matchesToolSelector,
  type A4BaseMcpToolDescriptor,
  type A4CatalogSessionContext,
  type CompiledInstructionSection,
  type CompiledInstructionSlots,
  type EffectiveMcpCatalog,
} from "./McpCatalogCompiler.ts";
import { getDefaultA4PluginManager } from "./PluginLoader.ts";
import type { A4PluginManager } from "./PluginManager.ts";
import type { A4McpDiscoveryMode, A4McpRole, A4ObjectJsonSchema } from "./PluginTypes.ts";

let managerOverride: A4PluginManager | undefined;
let baseToolsProvider: (() => ReadonlyArray<A4BaseMcpToolDescriptor>) | undefined;

export function setA4McpPluginManagerOverride(manager: A4PluginManager | undefined): void {
  managerOverride = manager;
}

export function setA4BaseMcpToolsProvider(
  provider: (() => ReadonlyArray<A4BaseMcpToolDescriptor>) | undefined,
): void {
  baseToolsProvider = provider;
}

export function getActiveA4McpPluginManager(): A4PluginManager | undefined {
  return managerOverride ?? getDefaultA4PluginManager();
}

function getRegisteredA4BaseMcpTools(): ReadonlyArray<A4BaseMcpToolDescriptor> {
  return baseToolsProvider?.() ?? [];
}

export function compileA4CatalogForSession(input: {
  readonly baseTools?: ReadonlyArray<A4BaseMcpToolDescriptor>;
  readonly context: A4CatalogSessionContext;
  readonly manager?: A4PluginManager;
}): EffectiveMcpCatalog | undefined {
  const manager = input.manager ?? getActiveA4McpPluginManager();
  if (manager === undefined) return undefined;
  const entries = manager.getPluginContributions();
  if (!hasActiveMcpOrHarnessContributions(entries)) return undefined;
  return compileEffectiveMcpCatalog({
    entries,
    baseTools: input.baseTools ?? getRegisteredA4BaseMcpTools(),
    context: input.context,
    generation: manager.getContributionsGeneration(),
  });
}

export interface A4ResolvedSessionSkillDefault {
  readonly disabledSkills: ReadonlyArray<string>;
  readonly availableSkillNames: ReadonlyArray<string>;
  readonly via: string;
}

export function resolveA4SessionSkillDefault(input: {
  readonly role: A4McpRole;
  readonly driver: string;
  readonly discovery: A4McpDiscoveryMode;
  readonly hasMcp: boolean;
  readonly discoveredSkillNames: ReadonlyArray<string>;
  readonly baseDisabledSkills: ReadonlyArray<string>;
  readonly threadSkillOverrides?: Readonly<Record<string, boolean>> | undefined;
  readonly manager?: A4PluginManager;
}): A4ResolvedSessionSkillDefault | undefined {
  if (!input.hasMcp) return undefined;
  const catalog = compileA4CatalogForSession({
    context: {
      role: input.role,
      driver: input.driver,
      discovery: input.discovery,
      platform: HostProcess.Platform.defaultValue(),
      hasMcp: input.hasMcp,
      hasBrowserTools: false,
      hasDeviceTools: false,
    },
    ...(input.manager === undefined ? {} : { manager: input.manager }),
  });
  const rule = catalog?.sessionSkillDefault;
  if (rule === undefined) return undefined;

  const overridesByLower = new Map<string, { readonly name: string; readonly enabled: boolean }>();
  for (const [rawName, enabled] of Object.entries(input.threadSkillOverrides ?? {})) {
    const trimmed = rawName.trim();
    if (trimmed.length > 0) {
      overridesByLower.set(trimmed.toLowerCase(), { name: trimmed, enabled });
    }
  }

  const baseDisabledLower = new Set<string>();
  for (const rawName of input.baseDisabledSkills) {
    const trimmed = rawName.trim();
    if (trimmed.length > 0) baseDisabledLower.add(trimmed.toLowerCase());
  }
  for (const [lower, override] of overridesByLower) {
    if (override.enabled) {
      baseDisabledLower.delete(lower);
    } else {
      baseDisabledLower.add(lower);
    }
  }

  const availableByLower = new Map<string, string>();
  const disabledByLower = new Map<string, string>();
  const addDisabled = (rawName: string) => {
    const trimmed = rawName.trim();
    if (trimmed.length === 0) return;
    const lower = trimmed.toLowerCase();
    if (overridesByLower.get(lower)?.enabled === true) return;
    if (!disabledByLower.has(lower)) {
      disabledByLower.set(lower, trimmed);
    }
  };

  for (const name of input.baseDisabledSkills) addDisabled(name);
  for (const rawName of input.discoveredSkillNames) {
    const trimmed = rawName.trim();
    if (trimmed.length === 0) continue;
    const lower = trimmed.toLowerCase();
    if (baseDisabledLower.has(lower)) continue;
    const shouldDefer = rule.match === undefined || matchesToolSelector(rule.match, trimmed);
    if (shouldDefer) {
      if (!availableByLower.has(lower)) {
        availableByLower.set(lower, trimmed);
      }
      addDisabled(trimmed);
    }
  }
  for (const override of overridesByLower.values()) {
    if (!override.enabled) addDisabled(override.name);
  }

  return {
    disabledSkills: [...disabledByLower.values()].toSorted((a, b) => a.localeCompare(b)),
    availableSkillNames: [...availableByLower.values()].toSorted((a, b) => a.localeCompare(b)),
    via: rule.via,
  };
}

export function compileA4HarnessInstructions(input: {
  readonly context: A4CatalogSessionContext;
  readonly baseSections: ReadonlyArray<CompiledInstructionSection>;
  readonly slots?: CompiledInstructionSlots;
  readonly manager?: A4PluginManager;
}):
  | {
      readonly sections: ReadonlyArray<CompiledInstructionSection>;
      readonly catalog: EffectiveMcpCatalog;
    }
  | undefined {
  const catalog = compileA4CatalogForSession({
    context: input.context,
    ...(input.manager === undefined ? {} : { manager: input.manager }),
  });
  if (catalog === undefined || catalog.instructionPatches.length === 0) {
    return undefined;
  }
  const eagerNames = catalog.tools
    .filter((tool) => tool.visibility === "eager")
    .map((tool) => tool.name)
    .join(", ");
  const mergedSlots: CompiledInstructionSlots = {
    ...(eagerNames.length > 0 ? { eagerNames } : {}),
    ...input.slots,
  };
  return {
    sections: catalog.applyInstructionPatches(input.baseSections, mergedSlots),
    catalog,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateValueAgainstSchema(
  value: unknown,
  schema: Record<string, unknown>,
  pathLabel: string,
): string | undefined {
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `${pathLabel} must be one of: ${schema.enum.map(String).join(", ")}`;
  }

  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some(
      (branch) =>
        isPlainRecord(branch) && validateValueAgainstSchema(value, branch, pathLabel) === undefined,
    );
    if (!matched) {
      return `${pathLabel} does not match any allowed schema branch`;
    }
    return undefined;
  }

  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (branch) =>
        isPlainRecord(branch) && validateValueAgainstSchema(value, branch, pathLabel) === undefined,
    ).length;
    if (matches !== 1) {
      return `${pathLabel} must match exactly one allowed schema branch`;
    }
    return undefined;
  }

  const expectedTypes = Array.isArray(schema.type)
    ? schema.type.filter((item): item is string => typeof item === "string")
    : typeof schema.type === "string"
      ? [schema.type]
      : [];

  if (expectedTypes.length > 0) {
    const matchesType = expectedTypes.some((t) => {
      switch (t) {
        case "null":
          return value === null;
        case "boolean":
          return typeof value === "boolean";
        case "string":
          return typeof value === "string";
        case "number":
          return typeof value === "number" && Number.isFinite(value);
        case "integer":
          return typeof value === "number" && Number.isInteger(value);
        case "array":
          return Array.isArray(value);
        case "object":
          return isPlainRecord(value);
        default:
          return true;
      }
    });
    if (!matchesType) {
      return `${pathLabel} must be of type ${expectedTypes.join(" | ")}`;
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      return `${pathLabel} length must be >= ${schema.minLength}`;
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      return `${pathLabel} length must be <= ${schema.maxLength}`;
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      return `${pathLabel} must be >= ${schema.minimum}`;
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      return `${pathLabel} must be <= ${schema.maximum}`;
    }
  }

  if (Array.isArray(value) && isPlainRecord(schema.items)) {
    for (let i = 0; i < value.length; i += 1) {
      const err = validateValueAgainstSchema(value[i], schema.items, `${pathLabel}[${i}]`);
      if (err !== undefined) return err;
    }
  }

  if (isPlainRecord(value)) {
    const props = isPlainRecord(schema.properties) ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (typeof req === "string" && !Object.hasOwn(value, req)) {
          return `${pathLabel}.${req} is required`;
        }
      }
    }
    for (const [key, propVal] of Object.entries(value)) {
      if (propVal === undefined) continue;
      const propSchema = props[key];
      if (propSchema === undefined) {
        if (schema.additionalProperties === false) {
          return `${pathLabel}.${key} is not allowed`;
        }
        if (isPlainRecord(schema.additionalProperties)) {
          const err = validateValueAgainstSchema(
            propVal,
            schema.additionalProperties,
            `${pathLabel}.${key}`,
          );
          if (err !== undefined) return err;
        }
        continue;
      }
      if (isPlainRecord(propSchema)) {
        const err = validateValueAgainstSchema(propVal, propSchema, `${pathLabel}.${key}`);
        if (err !== undefined) return err;
      }
    }
  }

  return undefined;
}

export function validatePluginObjectPayload(
  value: unknown,
  schema: A4ObjectJsonSchema,
  label: string,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  const err = validateValueAgainstSchema(value, schema, label);
  return err === undefined ? { ok: true } : { ok: false, message: err };
}
