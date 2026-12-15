// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  A4ActiveVersionPointer,
  A4CapabilityId,
  A4FsAccessMode,
  A4FsScopeGrant,
  A4HarnessPermissions,
  A4HarnessSection,
  A4LegacyHookName,
  A4McpMatch,
  A4McpOperationName,
  A4McpPermissions,
  A4McpRole,
  A4McpToolPermissionEntry,
  A4NormalizedPluginPermissionsV2,
  A4PermissionRiskLevel,
  A4PluginManifestV2,
  A4PluginPanelManifestEntry,
  A4PluginPermissionsV2,
} from "./PluginTypes.ts";

export const SUPPORTED_A4_CAPABILITIES: Readonly<Record<A4CapabilityId, string>> = {
  "provider.rewind.byTimestamp": "1.0.0",
  "provider.fork.head": "1.0.0",
  "provider.beforeSpawn": "1.0.0",
  "harness.acp.instructions": "1.0.0",
  "harness.mcp.exposure": "1.0.0",
  "harness.session.defaults": "1.0.0",
  "harness.instructions": "1.0.0",
  "mcp.tools.deferred": "1.0.0",
  "mcp.catalog.visibility": "1.0.0",
  "mcp.catalog.presentation": "1.0.0",
  "mcp.results.transform": "1.0.0",
  "mcp.results.observe": "1.0.0",
  "mcp.tools.register": "1.0.0",
  "mcp.operations.invoke": "1.0.0",
  "events.orchestration": "1.0.0",
  "ui.panel": "1.0.0",
  "orchestration.thread.read": "1.0.0",
};

const VALID_MCP_ROLES: ReadonlySet<string> = new Set(["main", "subagent"]);
const VALID_HARNESS_SECTIONS: ReadonlySet<string> = new Set([
  "orchestration",
  "subagent",
  "browser",
  "devices",
  "deferred_proxy",
  "acp_fallback",
]);
const VALID_MCP_OPERATIONS: ReadonlySet<string> = new Set([
  "orchestration.capabilities",
  "orchestration.delegate",
  "orchestration.resolve",
  "orchestration.send",
  "orchestration.awaitTask",
  "orchestration.taskStatus",
  "orchestration.cancel",
  "skills.list",
  "skills.read",
]);
const DESTRUCTIVE_MCP_OPERATIONS: ReadonlySet<string> = new Set([
  "orchestration.delegate",
  "orchestration.send",
  "orchestration.cancel",
]);
const MAX_PLUGIN_TOOL_DEADLINE_MS = 300_000;
const MCP_TOOL_NAME_PATTERN = /^[a-z][a-z0-9_.:-]{0,63}$/i;

export const FORBIDDEN_CUSTOM_PATHS: ReadonlyArray<string> = [
  "/",
  "~",
  "~/.ssh",
  "~/.aws",
  "~/.gnupg",
  "~/.config/gcloud",
  "~/.kube",
  "/etc",
  "/System",
  "/private/etc",
];

const LEGACY_HOOK_TO_CAPABILITY: Readonly<Record<A4LegacyHookName, A4CapabilityId>> = {
  "provider.rollback": "provider.rewind.byTimestamp",
  "provider.fork": "provider.fork.head",
  "process.beforeSpawn": "provider.beforeSpawn",
  "mcp.tools": "mcp.tools.deferred",
  "events.subscribe": "events.orchestration",
};

const FORBIDDEN_CREDENTIAL_SEGMENTS: ReadonlySet<string> = new Set([".ssh", ".aws", ".gnupg"]);

const HOSTNAME_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const SEMVER_PART_PATTERN = /^(?:0|[1-9]\d*)$/;

interface ParsedSemVer {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFsAccessMode(value: unknown): value is A4FsAccessMode {
  return value === "read" || value === "write";
}

function parseSemVerParts(
  raw: string,
  minParts: 1 | 2 | 3,
  maxParts: 1 | 2 | 3,
): { readonly parts: ReadonlyArray<number>; readonly parsed: ParsedSemVer } | undefined {
  const split = raw.split(".");
  if (split.length < minParts || split.length > maxParts) {
    return undefined;
  }
  const nums: Array<number> = [];
  for (const token of split) {
    if (!SEMVER_PART_PATTERN.test(token)) {
      return undefined;
    }
    const num = Number(token);
    if (!Number.isSafeInteger(num)) {
      return undefined;
    }
    nums.push(num);
  }
  return {
    parts: nums,
    parsed: {
      major: nums[0] ?? 0,
      minor: nums[1] ?? 0,
      patch: nums[2] ?? 0,
    },
  };
}

function compareSemVer(left: ParsedSemVer, right: ParsedSemVer): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

export function satisfiesCapabilityRange(hostVersion: string, range: string): boolean {
  const host = parseSemVerParts(hostVersion.trim(), 3, 3);
  if (host === undefined) {
    return false;
  }
  const trimmedRange = range.trim();
  if (trimmedRange.length === 0) {
    return false;
  }
  if (trimmedRange === "*") {
    return true;
  }
  if (trimmedRange.startsWith("^")) {
    const target = parseSemVerParts(trimmedRange.slice(1), 1, 3);
    if (target === undefined) return false;
    if (target.parsed.major >= 1) {
      return (
        host.parsed.major === target.parsed.major && compareSemVer(host.parsed, target.parsed) >= 0
      );
    }
    if (target.parts.length === 1) {
      return host.parsed.major === 0;
    }
    return (
      host.parsed.major === 0 &&
      host.parsed.minor === target.parsed.minor &&
      host.parsed.patch >= target.parsed.patch
    );
  }
  if (trimmedRange.startsWith("~")) {
    const target = parseSemVerParts(trimmedRange.slice(1), 2, 3);
    if (target === undefined) return false;
    return (
      host.parsed.major === target.parsed.major &&
      host.parsed.minor === target.parsed.minor &&
      host.parsed.patch >= target.parsed.patch
    );
  }
  if (trimmedRange.startsWith(">=")) {
    const target = parseSemVerParts(trimmedRange.slice(2), 2, 3);
    if (target === undefined) return false;
    return compareSemVer(host.parsed, target.parsed) >= 0;
  }
  const exact = parseSemVerParts(trimmedRange, 3, 3);
  if (exact === undefined) {
    return false;
  }
  return compareSemVer(host.parsed, exact.parsed) === 0;
}

function tryLstatSync(targetPath: string): NodeFS.Stats | undefined {
  try {
    return NodeFS.lstatSync(targetPath);
  } catch {
    return undefined;
  }
}

function canonicalizePathForPolicySync(targetPath: string, depth = 32): string {
  if (depth <= 0) {
    return NodePath.resolve(targetPath);
  }
  let current = NodePath.resolve(targetPath);
  const remainder: Array<string> = [];
  while (true) {
    try {
      const realAncestor = NodeFS.realpathSync(current);
      return remainder.length === 0
        ? realAncestor
        : NodePath.join(realAncestor, ...remainder.toReversed());
    } catch {
      const linkStat = tryLstatSync(current);
      if (linkStat?.isSymbolicLink()) {
        try {
          const linkTarget = NodeFS.readlinkSync(current);
          const resolvedLink = NodePath.resolve(NodePath.dirname(current), linkTarget);
          const nextTarget =
            remainder.length === 0
              ? resolvedLink
              : NodePath.join(resolvedLink, ...remainder.toReversed());
          return canonicalizePathForPolicySync(nextTarget, depth - 1);
        } catch {
          return NodePath.resolve(targetPath);
        }
      }
      const parent = NodePath.dirname(current);
      if (parent === current) {
        return remainder.length === 0 ? current : NodePath.join(current, ...remainder.toReversed());
      }
      remainder.push(NodePath.basename(current));
      current = parent;
    }
  }
}

function isSameOrSubpathCaseInsensitive(candidate: string, forbiddenPrefix: string): boolean {
  const candLower = candidate.toLowerCase();
  const prefLower = forbiddenPrefix.toLowerCase();
  if (candLower === prefLower) {
    return true;
  }
  const prefixWithSep = prefLower.endsWith(NodePath.sep)
    ? prefLower
    : `${prefLower}${NodePath.sep}`;
  return candLower.startsWith(prefixWithSep);
}

function matchesForbiddenResolvedPath(candidatePath: string, homePath: string): boolean {
  if (candidatePath === "/" || candidatePath.toLowerCase() === homePath.toLowerCase()) {
    return true;
  }
  const forbiddenPrefixes = [
    "/etc",
    "/private/etc",
    "/System",
    NodePath.join(homePath, ".ssh"),
    NodePath.join(homePath, ".aws"),
    NodePath.join(homePath, ".gnupg"),
    NodePath.join(homePath, ".config", "gcloud"),
    NodePath.join(homePath, ".kube"),
  ];
  for (const prefix of forbiddenPrefixes) {
    if (isSameOrSubpathCaseInsensitive(candidatePath, prefix)) {
      return true;
    }
  }
  const segments = candidatePath.split(NodePath.sep);
  for (const segment of segments) {
    if (FORBIDDEN_CREDENTIAL_SEGMENTS.has(segment.toLowerCase())) {
      return true;
    }
  }
  return false;
}

export function expandCustomPath(rawPath: string, homeDir = NodeOS.homedir()): string {
  const trimmed = rawPath.trim();
  const resolvedHome = NodePath.resolve(homeDir);
  if (trimmed === "~" || trimmed === "~/") {
    return resolvedHome;
  }
  if (trimmed.startsWith("~/")) {
    return NodePath.resolve(resolvedHome, trimmed.slice(2));
  }
  return NodePath.resolve(trimmed);
}

export function isForbiddenCustomPath(rawPath: string, homeDir = NodeOS.homedir()): boolean {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) {
    return true;
  }
  if (trimmed === "~" || trimmed === "~/") {
    return true;
  }
  if (!trimmed.startsWith("/") && !trimmed.startsWith("~/")) {
    return true;
  }
  const resolvedHome = NodePath.resolve(homeDir);
  const expanded = expandCustomPath(trimmed, resolvedHome);
  if (matchesForbiddenResolvedPath(expanded, resolvedHome)) {
    return true;
  }
  const canonicalHome = canonicalizePathForPolicySync(resolvedHome);
  const canonicalExpanded = canonicalizePathForPolicySync(expanded);
  return matchesForbiddenResolvedPath(canonicalExpanded, canonicalHome);
}

function isValidNetworkAllowlistEntry(value: string): boolean {
  if (value.length === 0 || value !== value.trim() || value !== value.toLowerCase()) {
    return false;
  }
  if (value.startsWith("*.")) {
    const domain = value.slice(2);
    const labels = domain.split(".");
    return labels.length >= 2 && labels.every((label) => HOSTNAME_LABEL_PATTERN.test(label));
  }
  const labels = value.split(".");
  return labels.length >= 1 && labels.every((label) => HOSTNAME_LABEL_PATTERN.test(label));
}

function parseV2Permissions(
  raw: unknown,
  homeDir: string,
):
  | { readonly ok: true; readonly permissions: A4NormalizedPluginPermissionsV2 }
  | { readonly ok: false; readonly reason: string } {
  if (raw === undefined) {
    return {
      ok: true,
      permissions: { fs: [], network: [], subprocess: [], secrets: [] },
    };
  }
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "permissions must be an object" };
  }

  const fsGrants: Array<A4FsScopeGrant> = [];
  if (raw.fs !== undefined) {
    if (!Array.isArray(raw.fs)) {
      return { ok: false, reason: "permissions.fs must be an array" };
    }
    for (const item of raw.fs) {
      if (!isPlainRecord(item) || typeof item.scope !== "string") {
        return { ok: false, reason: "Each permissions.fs entry must be an object with a scope" };
      }
      if (item.scope === "pluginData") {
        if (item.access !== undefined && !isFsAccessMode(item.access)) {
          return { ok: false, reason: "pluginData access must be 'read' or 'write'" };
        }
        fsGrants.push({
          scope: "pluginData",
          ...(item.access === undefined ? {} : { access: item.access }),
        });
      } else if (item.scope === "activeWorkspace") {
        if (!isFsAccessMode(item.access)) {
          return { ok: false, reason: "activeWorkspace grant requires access 'read' or 'write'" };
        }
        fsGrants.push({ scope: "activeWorkspace", access: item.access });
      } else if (item.scope.startsWith("providerSessions:")) {
        const driver = item.scope.slice("providerSessions:".length);
        if (driver.length === 0 || driver.trim() !== driver || !isFsAccessMode(item.access)) {
          return { ok: false, reason: `Invalid providerSessions grant "${item.scope}"` };
        }
        fsGrants.push({ scope: `providerSessions:${driver}`, access: item.access });
      } else if (item.scope.startsWith("providerConfig:")) {
        const driver = item.scope.slice("providerConfig:".length);
        if (driver.length === 0 || driver.trim() !== driver || !isFsAccessMode(item.access)) {
          return { ok: false, reason: `Invalid providerConfig grant "${item.scope}"` };
        }
        fsGrants.push({ scope: `providerConfig:${driver}`, access: item.access });
      } else if (item.scope === "customPath") {
        if (
          !isFsAccessMode(item.access) ||
          !isNonEmptyString(item.path) ||
          !isNonEmptyString(item.reason)
        ) {
          return {
            ok: false,
            reason: "customPath grant requires non-empty path, reason, and valid access",
          };
        }
        if (isForbiddenCustomPath(item.path, homeDir)) {
          return {
            ok: false,
            reason: `Forbidden customPath "${item.path}"`,
          };
        }
        fsGrants.push({
          scope: "customPath",
          path: item.path.trim(),
          access: item.access,
          reason: item.reason.trim(),
        });
      } else {
        return { ok: false, reason: `Unknown fs permission scope "${item.scope}"` };
      }
    }
  }

  const network: Array<string> = [];
  if (raw.network !== undefined) {
    if (!Array.isArray(raw.network)) {
      return { ok: false, reason: "permissions.network must be an array of hostnames" };
    }
    for (const host of raw.network) {
      if (typeof host !== "string" || !isValidNetworkAllowlistEntry(host)) {
        return {
          ok: false,
          reason: `Invalid network hostname "${String(host)}"`,
        };
      }
      network.push(host);
    }
  }

  const subprocess: Array<string> = [];
  if (raw.subprocess !== undefined) {
    if (!Array.isArray(raw.subprocess)) {
      return { ok: false, reason: "permissions.subprocess must be an array of strings" };
    }
    for (const bin of raw.subprocess) {
      if (!isNonEmptyString(bin)) {
        return { ok: false, reason: "permissions.subprocess entries must be non-empty strings" };
      }
      subprocess.push(bin.trim());
    }
  }

  const secrets: Array<string> = [];
  if (raw.secrets !== undefined) {
    if (!Array.isArray(raw.secrets)) {
      return { ok: false, reason: "permissions.secrets must be an array of strings" };
    }
    for (const key of raw.secrets) {
      if (!isNonEmptyString(key)) {
        return { ok: false, reason: "permissions.secrets entries must be non-empty strings" };
      }
      secrets.push(key.trim());
    }
  }

  let harness: A4HarnessPermissions | undefined;
  if (raw.harness !== undefined) {
    const parsedHarness = parseHarnessPermissions(raw.harness);
    if (!parsedHarness.ok) return parsedHarness;
    harness = parsedHarness.value;
  }

  let mcp: A4McpPermissions | undefined;
  if (raw.mcp !== undefined) {
    const parsedMcp = parseMcpPermissions(raw.mcp);
    if (!parsedMcp.ok) return parsedMcp;
    mcp = parsedMcp.value;
  }

  return {
    ok: true,
    permissions: {
      fs: fsGrants,
      network,
      subprocess,
      secrets,
      ...(harness === undefined ? {} : { harness }),
      ...(mcp === undefined ? {} : { mcp }),
    },
  };
}

function parseRolesArray(
  raw: unknown,
  label: string,
):
  | { readonly ok: true; readonly roles: ReadonlyArray<A4McpRole> }
  | { readonly ok: false; readonly reason: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: `${label} must be a non-empty array of roles` };
  }
  const seen = new Set<A4McpRole>();
  for (const item of raw) {
    if (typeof item !== "string" || !VALID_MCP_ROLES.has(item)) {
      return { ok: false, reason: `Invalid role "${String(item)}" in ${label}` };
    }
    seen.add(item as A4McpRole);
  }
  return { ok: true, roles: [...seen] };
}

function parseMcpMatchEntry(
  raw: unknown,
  label: string,
):
  | { readonly ok: true; readonly match: A4McpMatch }
  | { readonly ok: false; readonly reason: string } {
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      return { ok: false, reason: `${label} array match must be non-empty` };
    }
    const names: Array<string> = [];
    for (const item of raw) {
      if (!isNonEmptyString(item) || !MCP_TOOL_NAME_PATTERN.test(item.trim())) {
        return { ok: false, reason: `Invalid tool name "${String(item)}" in ${label}` };
      }
      names.push(item.trim());
    }
    return { ok: true, match: [...new Set(names)] };
  }
  if (isPlainRecord(raw)) {
    const keys = Object.keys(raw);
    if (keys.length !== 1 || keys[0] !== "prefix" || !isNonEmptyString(raw.prefix)) {
      return { ok: false, reason: `${label} object match must contain only a non-empty prefix` };
    }
    return { ok: true, match: { prefix: raw.prefix.trim() } };
  }
  return { ok: false, reason: `${label} entries must be a non-empty string array or { prefix }` };
}

function parseHarnessPermissions(
  raw: unknown,
):
  | { readonly ok: true; readonly value: A4HarnessPermissions }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "permissions.harness must be an object" };
  }
  for (const key of Object.keys(raw)) {
    if (key !== "roles" && key !== "sections" && key !== "deferSkills") {
      return { ok: false, reason: `Unknown key "${key}" in permissions.harness` };
    }
  }
  const rolesResult = parseRolesArray(raw.roles, "permissions.harness.roles");
  if (!rolesResult.ok) return rolesResult;

  let sections: Array<A4HarnessSection> | undefined;
  if (raw.sections !== undefined) {
    if (!Array.isArray(raw.sections)) {
      return { ok: false, reason: "permissions.harness.sections must be an array" };
    }
    sections = [];
    for (const sec of raw.sections) {
      if (typeof sec !== "string" || !VALID_HARNESS_SECTIONS.has(sec)) {
        return { ok: false, reason: `Invalid harness section "${String(sec)}"` };
      }
      if (!sections.includes(sec as A4HarnessSection)) {
        sections.push(sec as A4HarnessSection);
      }
    }
  }

  let deferSkills: boolean | undefined;
  if (raw.deferSkills !== undefined) {
    if (typeof raw.deferSkills !== "boolean") {
      return { ok: false, reason: "permissions.harness.deferSkills must be a boolean" };
    }
    deferSkills = raw.deferSkills;
  }

  return {
    ok: true,
    value: {
      roles: rolesResult.roles,
      ...(sections === undefined ? {} : { sections }),
      ...(deferSkills === undefined ? {} : { deferSkills }),
    },
  };
}

function parseMcpPermissions(
  raw: unknown,
):
  | { readonly ok: true; readonly value: A4McpPermissions }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "permissions.mcp must be an object" };
  }
  const allowedKeys = new Set([
    "roles",
    "visibility",
    "presentation",
    "transform",
    "observe",
    "tools",
    "remoteDelegation",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, reason: `Unknown key "${key}" in permissions.mcp` };
    }
  }
  const rolesResult = parseRolesArray(raw.roles, "permissions.mcp.roles");
  if (!rolesResult.ok) return rolesResult;
  const roleSet = new Set(rolesResult.roles);

  const parseMatchList = (
    input: unknown,
    label: string,
  ):
    | { readonly ok: true; readonly list: ReadonlyArray<A4McpMatch> }
    | { readonly ok: false; readonly reason: string } => {
    if (!Array.isArray(input)) {
      return { ok: false, reason: `${label} must be an array` };
    }
    const list: Array<A4McpMatch> = [];
    for (const entry of input) {
      const parsed = parseMcpMatchEntry(entry, label);
      if (!parsed.ok) return parsed;
      list.push(parsed.match);
    }
    return { ok: true, list };
  };

  let visibility: ReadonlyArray<A4McpMatch> | undefined;
  if (raw.visibility !== undefined) {
    const parsed = parseMatchList(raw.visibility, "permissions.mcp.visibility");
    if (!parsed.ok) return parsed;
    visibility = parsed.list;
  }

  let presentation: ReadonlyArray<A4McpMatch> | undefined;
  if (raw.presentation !== undefined) {
    const parsed = parseMatchList(raw.presentation, "permissions.mcp.presentation");
    if (!parsed.ok) return parsed;
    presentation = parsed.list;
  }

  const parseExactList = (
    input: unknown,
    label: string,
  ):
    | { readonly ok: true; readonly names: ReadonlyArray<string> }
    | { readonly ok: false; readonly reason: string } => {
    if (!Array.isArray(input)) {
      return { ok: false, reason: `${label} must be an array of tool names` };
    }
    const names = new Set<string>();
    for (const item of input) {
      if (!isNonEmptyString(item) || !MCP_TOOL_NAME_PATTERN.test(item.trim())) {
        return { ok: false, reason: `Invalid tool name "${String(item)}" in ${label}` };
      }
      names.add(item.trim());
    }
    return { ok: true, names: [...names] };
  };

  let transform: ReadonlyArray<string> | undefined;
  if (raw.transform !== undefined) {
    const parsed = parseExactList(raw.transform, "permissions.mcp.transform");
    if (!parsed.ok) return parsed;
    transform = parsed.names;
  }

  let observe: ReadonlyArray<string> | undefined;
  if (raw.observe !== undefined) {
    const parsed = parseExactList(raw.observe, "permissions.mcp.observe");
    if (!parsed.ok) return parsed;
    observe = parsed.names;
  }

  let tools: Record<string, A4McpToolPermissionEntry> | undefined;
  if (raw.tools !== undefined) {
    if (!isPlainRecord(raw.tools)) {
      return { ok: false, reason: "permissions.mcp.tools must be an object" };
    }
    tools = {};
    for (const [toolName, entry] of Object.entries(raw.tools)) {
      if (!MCP_TOOL_NAME_PATTERN.test(toolName)) {
        return { ok: false, reason: `Invalid tool key "${toolName}" in permissions.mcp.tools` };
      }
      if (!isPlainRecord(entry)) {
        return { ok: false, reason: `permissions.mcp.tools.${toolName} must be an object` };
      }
      for (const k of Object.keys(entry)) {
        if (k !== "roles" && k !== "operations" && k !== "maxDeadlineMs") {
          return { ok: false, reason: `Unknown key "${k}" in permissions.mcp.tools.${toolName}` };
        }
      }
      const toolRoles = parseRolesArray(entry.roles, `permissions.mcp.tools.${toolName}.roles`);
      if (!toolRoles.ok) return toolRoles;
      for (const r of toolRoles.roles) {
        if (!roleSet.has(r)) {
          return {
            ok: false,
            reason: `permissions.mcp.tools.${toolName}.roles must be a subset of permissions.mcp.roles`,
          };
        }
      }
      if (!Array.isArray(entry.operations)) {
        return {
          ok: false,
          reason: `permissions.mcp.tools.${toolName}.operations must be an array`,
        };
      }
      const ops: Array<A4McpOperationName> = [];
      for (const op of entry.operations) {
        if (typeof op !== "string" || !VALID_MCP_OPERATIONS.has(op)) {
          return {
            ok: false,
            reason: `Invalid operation "${String(op)}" in permissions.mcp.tools.${toolName}.operations`,
          };
        }
        if (!ops.includes(op as A4McpOperationName)) {
          ops.push(op as A4McpOperationName);
        }
      }
      if (
        typeof entry.maxDeadlineMs !== "number" ||
        !Number.isInteger(entry.maxDeadlineMs) ||
        entry.maxDeadlineMs < 1_000 ||
        entry.maxDeadlineMs > MAX_PLUGIN_TOOL_DEADLINE_MS
      ) {
        return {
          ok: false,
          reason: `permissions.mcp.tools.${toolName}.maxDeadlineMs must be an integer between 1000 and ${MAX_PLUGIN_TOOL_DEADLINE_MS}`,
        };
      }
      tools[toolName] = {
        roles: toolRoles.roles,
        operations: ops,
        maxDeadlineMs: entry.maxDeadlineMs,
      };
    }
  }

  let remoteDelegation: boolean | undefined;
  if (raw.remoteDelegation !== undefined) {
    if (typeof raw.remoteDelegation !== "boolean") {
      return { ok: false, reason: "permissions.mcp.remoteDelegation must be a boolean" };
    }
    remoteDelegation = raw.remoteDelegation;
  }

  return {
    ok: true,
    value: {
      roles: rolesResult.roles,
      ...(visibility === undefined ? {} : { visibility }),
      ...(presentation === undefined ? {} : { presentation }),
      ...(transform === undefined ? {} : { transform }),
      ...(observe === undefined ? {} : { observe }),
      ...(tools === undefined ? {} : { tools }),
      ...(remoteDelegation === undefined ? {} : { remoteDelegation }),
    },
  };
}

function validateCapabilitiesRecord(
  rawCapabilities: unknown,
):
  | { readonly ok: true; readonly capabilities: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(rawCapabilities)) {
    return {
      ok: false,
      reason: "capabilities must be an object mapping capability IDs to SemVer ranges",
    };
  }
  const validated: Record<string, string> = {};
  for (const [capabilityId, range] of Object.entries(rawCapabilities)) {
    if (typeof range !== "string") {
      return { ok: false, reason: `Capability "${capabilityId}" range must be a string` };
    }
    if (!Object.hasOwn(SUPPORTED_A4_CAPABILITIES, capabilityId)) {
      return { ok: false, reason: `Unsupported capability "${capabilityId}"` };
    }
    const hostVersion = SUPPORTED_A4_CAPABILITIES[capabilityId as A4CapabilityId];
    if (!satisfiesCapabilityRange(hostVersion, range)) {
      return {
        ok: false,
        reason: `Capability "${capabilityId}" range "${range}" is incompatible with host version ${hostVersion}`,
      };
    }
    validated[capabilityId] = range.trim();
  }
  return { ok: true, capabilities: validated };
}

function parseLegacyV1Manifest(
  raw: Record<string, unknown>,
):
  | { readonly ok: true; readonly manifest: A4PluginManifestV2 }
  | { readonly ok: false; readonly reason: string } {
  if (raw.apiVersion !== undefined && raw.apiVersion !== 1) {
    return { ok: false, reason: `Unsupported legacy apiVersion "${String(raw.apiVersion)}"` };
  }
  if (
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.name) ||
    !isNonEmptyString(raw.version) ||
    !isNonEmptyString(raw.entry)
  ) {
    return { ok: false, reason: "Manifest requires non-empty id, name, version, and entry" };
  }
  if (!Array.isArray(raw.hooks)) {
    return { ok: false, reason: "Legacy v1 manifest requires a hooks array" };
  }

  const bridgedCapabilities: Record<string, string> = {};
  for (const hook of raw.hooks) {
    if (typeof hook !== "string" || !Object.hasOwn(LEGACY_HOOK_TO_CAPABILITY, hook)) {
      return { ok: false, reason: `Unknown legacy hook "${String(hook)}"` };
    }
    const capabilityId = LEGACY_HOOK_TO_CAPABILITY[hook as A4LegacyHookName];
    bridgedCapabilities[capabilityId] = "^1.0";
  }

  const capValidation = validateCapabilitiesRecord(bridgedCapabilities);
  if (!capValidation.ok) {
    return capValidation;
  }

  const fsGrants: Array<A4FsScopeGrant> = [];
  const secrets: Array<string> = [];
  if (raw.permissions !== undefined) {
    if (!isPlainRecord(raw.permissions)) {
      return { ok: false, reason: "Legacy permissions must be an object" };
    }
    if (raw.permissions.fs !== undefined) {
      if (
        !Array.isArray(raw.permissions.fs) ||
        !raw.permissions.fs.every((entry) => typeof entry === "string")
      ) {
        return { ok: false, reason: "Legacy permissions.fs must be an array of strings" };
      }
      const needsAntigravitySessions = raw.permissions.fs.some(
        (entry) =>
          entry.includes("~/.t3/userdata/providers/antigravity") || entry.includes("antigravity"),
      );
      if (needsAntigravitySessions) {
        fsGrants.push({ scope: "providerSessions:antigravity", access: "write" });
      }
    }
    if (raw.permissions.network !== undefined) {
      if (typeof raw.permissions.network !== "boolean") {
        return { ok: false, reason: "Legacy permissions.network must be a boolean" };
      }
      if (raw.permissions.network) {
        return {
          ok: false,
          reason: "Legacy network: true requires schema 1 with explicit hostname allowlist",
        };
      }
    }
    if (raw.permissions.secrets !== undefined) {
      if (
        !Array.isArray(raw.permissions.secrets) ||
        !raw.permissions.secrets.every((entry) => isNonEmptyString(entry))
      ) {
        return { ok: false, reason: "Legacy permissions.secrets must be non-empty strings" };
      }
      for (const secret of raw.permissions.secrets) {
        secrets.push(secret.trim());
      }
    }
  }

  return {
    ok: true,
    manifest: {
      schema: 1,
      id: raw.id.trim(),
      name: raw.name.trim(),
      version: raw.version.trim(),
      entry: raw.entry.trim(),
      ...(typeof raw.description === "string" ? { description: raw.description } : {}),
      ...(typeof raw.author === "string" ? { author: raw.author } : {}),
      ...(typeof raw.homepage === "string" ? { homepage: raw.homepage } : {}),
      capabilities: capValidation.capabilities,
      permissions: {
        fs: fsGrants,
        network: [],
        subprocess: [],
        secrets,
      },
      legacyApiVersion: 1,
    },
  };
}

export function parseA4PluginManifest(
  raw: unknown,
  options?: { readonly homeDir?: string },
):
  | { readonly ok: true; readonly manifest: A4PluginManifestV2 }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "Manifest must be a JSON object" };
  }

  if (raw.schema === undefined) {
    if (raw.apiVersion !== undefined || Array.isArray(raw.hooks)) {
      return parseLegacyV1Manifest(raw);
    }
    return { ok: false, reason: "Manifest must declare schema: 1" };
  }

  if (raw.schema !== 1) {
    return { ok: false, reason: `Unsupported manifest schema "${String(raw.schema)}"` };
  }

  if (
    !isNonEmptyString(raw.id) ||
    !isNonEmptyString(raw.name) ||
    !isNonEmptyString(raw.version) ||
    !isNonEmptyString(raw.entry)
  ) {
    return { ok: false, reason: "Manifest requires non-empty id, name, version, and entry" };
  }

  if (raw.description !== undefined && typeof raw.description !== "string") {
    return { ok: false, reason: "description must be a string" };
  }
  if (raw.author !== undefined && typeof raw.author !== "string") {
    return { ok: false, reason: "author must be a string" };
  }
  if (raw.homepage !== undefined && typeof raw.homepage !== "string") {
    return { ok: false, reason: "homepage must be a string" };
  }
  if (raw.configSchema !== undefined && !isPlainRecord(raw.configSchema)) {
    return { ok: false, reason: "configSchema must be an object" };
  }

  const capValidation = validateCapabilitiesRecord(raw.capabilities);
  if (!capValidation.ok) {
    return capValidation;
  }

  const permValidation = parseV2Permissions(raw.permissions, options?.homeDir ?? NodeOS.homedir());
  if (!permValidation.ok) {
    return permValidation;
  }

  let parsedPanels: ReadonlyArray<A4PluginPanelManifestEntry> | undefined;
  if (raw.panels !== undefined) {
    if (!Array.isArray(raw.panels)) {
      return { ok: false, reason: "panels must be an array" };
    }
    if (raw.panels.length > 0 && capValidation.capabilities["ui.panel"] === undefined) {
      return {
        ok: false,
        reason: 'Declaring panels requires capability "ui.panel" in manifest.capabilities',
      };
    }
    const panelEntries: A4PluginPanelManifestEntry[] = [];
    const seenPanelIds = new Set<string>();
    for (const item of raw.panels) {
      if (!isPlainRecord(item)) {
        return { ok: false, reason: "Each entry in panels must be an object" };
      }
      if (!isNonEmptyString(item.id) || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(item.id.trim())) {
        return {
          ok: false,
          reason: "panel.id must match /^[a-z0-9][a-z0-9-]{0,47}$/",
        };
      }
      const panelId = item.id.trim();
      if (seenPanelIds.has(panelId)) {
        return { ok: false, reason: `Duplicate panel id "${panelId}"` };
      }
      seenPanelIds.add(panelId);

      if (!isNonEmptyString(item.title)) {
        return { ok: false, reason: `panel "${panelId}" requires a non-empty title` };
      }
      if (!isNonEmptyString(item.uiEntry)) {
        return { ok: false, reason: `panel "${panelId}" requires a non-empty uiEntry` };
      }
      const uiEntry = item.uiEntry.trim();
      if (NodePath.isAbsolute(uiEntry) || uiEntry.split(/[\\/]+/).some((seg) => seg === "..")) {
        return {
          ok: false,
          reason: `panel "${panelId}" uiEntry must be a relative path inside the plugin directory`,
        };
      }
      if (item.icon !== undefined && typeof item.icon !== "string") {
        return { ok: false, reason: `panel "${panelId}" icon must be a string` };
      }
      if (item.shortcut !== undefined && typeof item.shortcut !== "string") {
        return { ok: false, reason: `panel "${panelId}" shortcut must be a string` };
      }
      if (item.commandTitle !== undefined && typeof item.commandTitle !== "string") {
        return { ok: false, reason: `panel "${panelId}" commandTitle must be a string` };
      }
      if (
        item.searchTerms !== undefined &&
        (!Array.isArray(item.searchTerms) ||
          !item.searchTerms.every((term) => typeof term === "string"))
      ) {
        return { ok: false, reason: `panel "${panelId}" searchTerms must be an array of strings` };
      }
      panelEntries.push({
        id: panelId,
        title: item.title.trim(),
        uiEntry,
        ...(item.icon === undefined ? {} : { icon: item.icon.trim() }),
        ...(item.shortcut === undefined ? {} : { shortcut: item.shortcut.trim() }),
        ...(item.commandTitle === undefined ? {} : { commandTitle: item.commandTitle.trim() }),
        ...(item.searchTerms === undefined
          ? {}
          : { searchTerms: item.searchTerms.map((term) => term.trim()).filter(Boolean) }),
      });
    }
    parsedPanels = panelEntries;
  }

  return {
    ok: true,
    manifest: {
      schema: 1,
      id: raw.id.trim(),
      name: raw.name.trim(),
      version: raw.version.trim(),
      entry: raw.entry.trim(),
      ...(raw.description === undefined ? {} : { description: raw.description }),
      ...(raw.author === undefined ? {} : { author: raw.author }),
      ...(raw.homepage === undefined ? {} : { homepage: raw.homepage }),
      capabilities: capValidation.capabilities,
      permissions: permValidation.permissions,
      ...(parsedPanels === undefined ? {} : { panels: parsedPanels }),
      ...(raw.configSchema === undefined ? {} : { configSchema: raw.configSchema }),
    },
  };
}

export function classifyPermissionRisk(permissions: A4PluginPermissionsV2): A4PermissionRiskLevel {
  const fsGrants = permissions.fs ?? [];
  const network = permissions.network ?? [];
  const subprocess = permissions.subprocess ?? [];
  const secrets = permissions.secrets ?? [];
  const mcp = permissions.mcp;
  const harness = permissions.harness;

  if (
    subprocess.length > 0 ||
    secrets.length > 0 ||
    fsGrants.some(
      (grant) => grant.scope === "customPath" || grant.scope.startsWith("providerConfig:"),
    )
  ) {
    return "L3";
  }
  const hasDestructiveMcpOp =
    mcp?.remoteDelegation === true ||
    Object.values(mcp?.tools ?? {}).some((entry) =>
      entry.operations.some((op) => DESTRUCTIVE_MCP_OPERATIONS.has(op)),
    );
  if (
    network.length > 0 ||
    fsGrants.some((grant) => grant.scope === "activeWorkspace") ||
    hasDestructiveMcpOp
  ) {
    return "L2";
  }
  const hasSensitiveMcpOrHarness =
    (mcp?.transform?.length ?? 0) > 0 ||
    (mcp?.observe?.length ?? 0) > 0 ||
    (mcp?.presentation?.length ?? 0) > 0 ||
    Object.keys(mcp?.tools ?? {}).length > 0 ||
    (harness?.sections?.length ?? 0) > 0 ||
    harness?.deferSkills === true;
  if (
    fsGrants.some((grant) => grant.scope.startsWith("providerSessions:")) ||
    hasSensitiveMcpOrHarness
  ) {
    return "L1";
  }
  return "L0";
}

function fsGrantKey(grant: A4FsScopeGrant): string {
  if (grant.scope === "customPath") {
    const normalized = grant.path.trim().replace(/\/+$/, "") || "/";
    return `customPath:${normalized}`;
  }
  return grant.scope;
}

function fsAccessRank(grant: A4FsScopeGrant): number {
  const access = grant.scope === "pluginData" ? (grant.access ?? "write") : grant.access;
  return access === "write" ? 2 : 1;
}

function isNetworkDomainCovered(
  candidateDomain: string,
  approvedDomains: ReadonlyArray<string>,
): boolean {
  const normalizedCandidate = candidateDomain.trim().toLowerCase();
  for (const rawApproved of approvedDomains) {
    const approved = rawApproved.trim().toLowerCase();
    if (normalizedCandidate === approved) {
      return true;
    }
    if (!normalizedCandidate.startsWith("*.") && approved.startsWith("*.")) {
      const baseDomain = approved.slice(2);
      if (
        normalizedCandidate.length > baseDomain.length + 1 &&
        normalizedCandidate.endsWith(`.${baseDomain}`)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function hasPermissionEscalation(
  approved: A4PluginPermissionsV2,
  candidate: A4PluginPermissionsV2,
): boolean {
  const approvedFsRanks = new Map<string, number>();
  for (const grant of approved.fs ?? []) {
    const key = fsGrantKey(grant);
    const rank = fsAccessRank(grant);
    const prev = approvedFsRanks.get(key) ?? 0;
    if (rank > prev) {
      approvedFsRanks.set(key, rank);
    }
  }

  for (const grant of candidate.fs ?? []) {
    const key = fsGrantKey(grant);
    let approvedRank = approvedFsRanks.get(key) ?? 0;
    if (grant.scope.startsWith("providerSessions:") && grant.scope !== "providerSessions:*") {
      approvedRank = Math.max(approvedRank, approvedFsRanks.get("providerSessions:*") ?? 0);
    } else if (grant.scope.startsWith("providerConfig:") && grant.scope !== "providerConfig:*") {
      approvedRank = Math.max(approvedRank, approvedFsRanks.get("providerConfig:*") ?? 0);
    }
    if (approvedRank === 0 || fsAccessRank(grant) > approvedRank) {
      return true;
    }
  }

  const approvedNetwork = approved.network ?? [];
  for (const domain of candidate.network ?? []) {
    if (!isNetworkDomainCovered(domain, approvedNetwork)) {
      return true;
    }
  }

  const approvedSubprocess = new Set(approved.subprocess ?? []);
  for (const binary of candidate.subprocess ?? []) {
    if (!approvedSubprocess.has(binary)) {
      return true;
    }
  }

  const approvedSecrets = new Set(approved.secrets ?? []);
  for (const secretKey of candidate.secrets ?? []) {
    if (!approvedSecrets.has(secretKey)) {
      return true;
    }
  }

  if (hasHarnessPermissionEscalation(approved.harness, candidate.harness)) {
    return true;
  }
  if (hasMcpPermissionEscalation(approved.mcp, candidate.mcp)) {
    return true;
  }

  return false;
}

function isPrefixMatch(match: A4McpMatch): match is { readonly prefix: string } {
  return !Array.isArray(match);
}

function isMatchCovered(candidate: A4McpMatch, approved: ReadonlyArray<A4McpMatch>): boolean {
  if (!isPrefixMatch(candidate)) {
    const approvedExact = new Set<string>();
    const approvedPrefixes: Array<string> = [];
    for (const item of approved) {
      if (isPrefixMatch(item)) {
        approvedPrefixes.push(item.prefix);
      } else {
        for (const name of item) approvedExact.add(name);
      }
    }
    return candidate.every(
      (name) => approvedExact.has(name) || approvedPrefixes.some((p) => name.startsWith(p)),
    );
  }
  const candidatePrefix = candidate.prefix;
  return approved.some((item) => isPrefixMatch(item) && candidatePrefix.startsWith(item.prefix));
}

function hasHarnessPermissionEscalation(
  approved: A4HarnessPermissions | undefined,
  candidate: A4HarnessPermissions | undefined,
): boolean {
  if (candidate === undefined) return false;
  if (approved === undefined) return true;
  const approvedRoles = new Set(approved.roles);
  if (candidate.roles.some((r) => !approvedRoles.has(r))) return true;
  const approvedSections = new Set(approved.sections ?? []);
  if ((candidate.sections ?? []).some((s) => !approvedSections.has(s))) return true;
  if (candidate.deferSkills === true && approved.deferSkills !== true) return true;
  return false;
}

function hasMcpPermissionEscalation(
  approved: A4McpPermissions | undefined,
  candidate: A4McpPermissions | undefined,
): boolean {
  if (candidate === undefined) return false;
  if (approved === undefined) return true;
  const approvedRoles = new Set(approved.roles);
  if (candidate.roles.some((r) => !approvedRoles.has(r))) return true;
  if (candidate.remoteDelegation === true && approved.remoteDelegation !== true) return true;

  for (const m of candidate.visibility ?? []) {
    if (!isMatchCovered(m, approved.visibility ?? [])) return true;
  }
  for (const m of candidate.presentation ?? []) {
    if (!isMatchCovered(m, approved.presentation ?? [])) return true;
  }
  const approvedTransform = new Set(approved.transform ?? []);
  if ((candidate.transform ?? []).some((t) => !approvedTransform.has(t))) return true;
  const approvedObserve = new Set(approved.observe ?? []);
  if ((candidate.observe ?? []).some((t) => !approvedObserve.has(t))) return true;

  const approvedTools = approved.tools ?? {};
  for (const [toolName, candEntry] of Object.entries(candidate.tools ?? {})) {
    const prevEntry = approvedTools[toolName];
    if (prevEntry === undefined) return true;
    const prevToolRoles = new Set(prevEntry.roles);
    if (candEntry.roles.some((r) => !prevToolRoles.has(r))) return true;
    const prevOps = new Set(prevEntry.operations);
    if (candEntry.operations.some((op) => !prevOps.has(op))) return true;
    if (candEntry.maxDeadlineMs > prevEntry.maxDeadlineMs) return true;
  }
  return false;
}

function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const relative = NodePath.relative(rootDir, candidatePath);
  return (
    relative.length > 0 &&
    relative !== "." &&
    !relative.startsWith("..") &&
    !NodePath.isAbsolute(relative)
  );
}

export async function resolveActivePluginDirectory(
  pluginSlotDir: string,
): Promise<{ readonly directory: string; readonly pointer?: A4ActiveVersionPointer } | undefined> {
  const resolvedSlotDir = NodePath.resolve(pluginSlotDir);
  const activeJsonPath = NodePath.join(resolvedSlotDir, "active.json");

  let activeRawText: string | undefined;
  try {
    activeRawText = await NodeFSP.readFile(activeJsonPath, "utf8");
  } catch (error) {
    const code = isPlainRecord(error) && typeof error.code === "string" ? error.code : undefined;
    if (code !== "ENOENT") {
      return undefined;
    }
  }

  if (activeRawText !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(activeRawText);
    } catch {
      return undefined;
    }
    if (!isPlainRecord(parsed)) {
      return undefined;
    }
    if (parsed.mode !== undefined && parsed.mode !== "managed" && parsed.mode !== "link") {
      return undefined;
    }
    if (parsed.sha256 !== undefined && typeof parsed.sha256 !== "string") {
      return undefined;
    }

    if (parsed.mode === "link") {
      if (!isNonEmptyString(parsed.linkPath)) {
        return undefined;
      }
      if (parsed.version !== undefined && !isNonEmptyString(parsed.version)) {
        return undefined;
      }
      const resolvedLinkPath = NodePath.resolve(resolvedSlotDir, parsed.linkPath.trim());
      try {
        const stat = await NodeFSP.stat(resolvedLinkPath);
        if (!stat.isDirectory()) {
          return undefined;
        }
      } catch {
        return undefined;
      }
      const pointer: A4ActiveVersionPointer = {
        version: typeof parsed.version === "string" ? parsed.version.trim() : "link",
        mode: "link",
        linkPath: parsed.linkPath.trim(),
        ...(typeof parsed.sha256 === "string" ? { sha256: parsed.sha256 } : {}),
      };
      return { directory: resolvedLinkPath, pointer };
    }

    if (!isNonEmptyString(parsed.version)) {
      return undefined;
    }
    const version = parsed.version.trim();
    if (
      version === "." ||
      version === ".." ||
      version.includes("/") ||
      version.includes("\\") ||
      version.includes("..") ||
      NodePath.basename(version) !== version
    ) {
      return undefined;
    }
    const versionsRoot = NodePath.join(resolvedSlotDir, "versions");
    const candidateVersionDir = NodePath.resolve(versionsRoot, version);
    if (!isWithinDirectory(versionsRoot, candidateVersionDir)) {
      return undefined;
    }
    try {
      const stat = await NodeFSP.stat(candidateVersionDir);
      if (!stat.isDirectory()) {
        return undefined;
      }
      const [realVersionsRoot, realCandidateDir] = await Promise.all([
        NodeFSP.realpath(versionsRoot),
        NodeFSP.realpath(candidateVersionDir),
      ]);
      if (!isWithinDirectory(realVersionsRoot, realCandidateDir)) {
        return undefined;
      }
    } catch {
      return undefined;
    }

    const pointer: A4ActiveVersionPointer = {
      version,
      ...(parsed.mode === undefined ? {} : { mode: parsed.mode }),
      ...(typeof parsed.sha256 === "string" ? { sha256: parsed.sha256 } : {}),
    };
    return { directory: candidateVersionDir, pointer };
  }

  const fallbackManifestPath = NodePath.join(pluginSlotDir, "manifest.json");
  try {
    const stat = await NodeFSP.stat(fallbackManifestPath);
    if (stat.isFile()) {
      return { directory: pluginSlotDir };
    }
  } catch {
    return undefined;
  }
  return undefined;
}
