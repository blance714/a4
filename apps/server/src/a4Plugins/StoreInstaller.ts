// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";

import {
  classifyPermissionRisk,
  expandCustomPath,
  hasPermissionEscalation,
  isForbiddenCustomPath,
  parseA4PluginManifest,
  resolveActivePluginDirectory,
} from "./Manifest.ts";
import { canonicalizeTargetPathSync, isPathWithinRootsSync } from "./PermissionGuard.ts";
import type {
  A4ActiveVersionPointer,
  A4NormalizedPluginPermissionsV2,
  A4PermissionRiskLevel,
  A4PluginManifestV2,
  A4PluginTrustTier,
} from "./PluginTypes.ts";

export const MAX_ARCHIVE_ENTRIES = 500;
export const MAX_ARCHIVE_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_INSPECT_FOLDER_ENTRIES = 50;

const SAFE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export interface A4ApprovedPermissionsRecord {
  readonly version: string;
  readonly sha256: string;
  readonly permissions: A4NormalizedPluginPermissionsV2;
  readonly approvedAt?: string;
}

export interface A4PendingUpdateRecord {
  readonly version: string;
  readonly sha256: string;
  readonly permissions: A4NormalizedPluginPermissionsV2;
  readonly downloadUrl?: string;
  readonly sourceDir?: string;
  readonly stagedAt: string;
}

export interface A4StoreState {
  readonly disabledPlugins: ReadonlyArray<string>;
  readonly pluginOrder: ReadonlyArray<string>;
  readonly configs: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly approvedPermissions: Readonly<Record<string, A4ApprovedPermissionsRecord>>;
  readonly pendingUpdates: Readonly<Record<string, A4PendingUpdateRecord>>;
}

export interface A4MarketplaceCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly author: string;
  readonly homepage?: string;
  readonly trustTier: A4PluginTrustTier;
  readonly capabilities: Readonly<Record<string, string>>;
  readonly permissions: A4NormalizedPluginPermissionsV2;
  readonly riskLevel: A4PermissionRiskLevel;
  readonly configSchema?: Readonly<Record<string, unknown>>;
  readonly localSourcePath?: string;
  readonly downloadUrl?: string;
  readonly sha256?: string;
}

export interface A4InspectableFolderRef {
  readonly label: string;
  readonly scope: string;
  readonly access: "read" | "write";
  readonly path: string;
  readonly reason?: string;
}

export interface A4InstalledPluginSlot {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly enabled: boolean;
  readonly mode: "managed" | "link" | "legacy";
  readonly trustTier: A4PluginTrustTier;
  readonly riskLevel: A4PermissionRiskLevel;
  readonly directory: string;
  readonly linkPath?: string;
  readonly sha256?: string;
  readonly capabilities: Readonly<Record<string, string>>;
  readonly permissions: A4NormalizedPluginPermissionsV2;
  readonly configSchema?: Readonly<Record<string, unknown>>;
  readonly config: Readonly<Record<string, unknown>>;
  readonly pendingUpdate?: A4PendingUpdateRecord;
  readonly inspectableFolders: ReadonlyArray<A4InspectableFolderRef>;
}

export type A4InstallResult =
  | {
      readonly status: "installed";
      readonly pluginId: string;
      readonly version: string;
      readonly sha256: string;
      readonly mode: "managed" | "link";
      readonly manifest: A4PluginManifestV2;
      readonly directory: string;
    }
  | {
      readonly status: "pending_escalation";
      readonly pluginId: string;
      readonly version: string;
      readonly sha256: string;
      readonly manifest: A4PluginManifestV2;
      readonly previousPermissions: A4NormalizedPluginPermissionsV2;
      readonly nextPermissions: A4NormalizedPluginPermissionsV2;
    };

export interface A4FolderInspectionEntry {
  readonly name: string;
  readonly kind: "file" | "dir" | "other";
}

export interface A4FolderInspectionResult {
  readonly exists: boolean;
  readonly resolvedPath: string;
  readonly entries: ReadonlyArray<A4FolderInspectionEntry>;
  readonly truncated: boolean;
}

export interface A4StoreInstallerOptions {
  readonly a4RootDir?: string;
  readonly homeDir?: string;
  readonly repoRootDir?: string;
  readonly registryUrl?: string;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly platform?: NodeJS.Platform;
  readonly openOsFolderImpl?: (resolvedPath: string) => Promise<void>;
}

interface RegistryCacheFile {
  readonly url: string;
  readonly etag?: string;
  readonly fetchedAt: string;
  readonly entries: ReadonlyArray<A4MarketplaceCatalogEntry>;
}

interface TarEntry {
  readonly path: string;
  readonly type: "file" | "dir";
  readonly content: Buffer;
}

export const DEFAULT_A4_MARKETPLACE_CATALOG: ReadonlyArray<A4MarketplaceCatalogEntry> = [
  {
    id: "antigravity-native-rewind",
    name: "Antigravity Native Rewind",
    version: "0.2.0",
    description:
      "Truncates Antigravity conversation SQLite trajectory and brain artifacts in-place for lossless rollback without summary replay.",
    author: "A4 Official",
    trustTier: "official",
    capabilities: {
      "provider.rewind.byTimestamp": "^1.0",
    },
    permissions: {
      fs: [{ scope: "providerSessions:antigravity", access: "write" }],
      network: [],
      subprocess: [],
      secrets: [],
    },
    riskLevel: "L1",
  },
  {
    id: "antigravity-native-fork",
    name: "Antigravity Native Fork",
    version: "0.2.0",
    description:
      "Clones live Antigravity SQLite trajectories via VACUUM INTO and rewrites session metadata for instant native thread forking.",
    author: "A4 Official",
    trustTier: "official",
    capabilities: {
      "provider.fork.head": "^1.0",
    },
    permissions: {
      fs: [{ scope: "providerSessions:antigravity", access: "write" }],
      network: [],
      subprocess: [],
      secrets: [],
    },
    riskLevel: "L1",
  },
  {
    id: "a4-token-diet",
    name: "A4 Token Diet",
    version: "0.1.0",
    description:
      "Prefix-safe ACP instruction diet: deduplicates across idle/server restarts, trims OS-irrelevant fallback boilerplate, condenses verbose device/browser manuals, and injects a frozen All-or-Count deferred tool catalog.",
    author: "A4 Official",
    trustTier: "official",
    capabilities: {
      "harness.acp.instructions": "^1.0",
    },
    permissions: {
      fs: [],
      network: [],
      subprocess: [],
      secrets: [],
    },
    riskLevel: "L0",
    configSchema: {
      type: "object",
      properties: {
        dedupeAcrossRestarts: {
          type: "boolean",
          title: "Deduplicate Across Restarts",
          description:
            "Skip re-injecting identical <t3_code_instructions> after server restarts or idle session reloads.",
          default: true,
        },
        stripIrrelevantOsFallback: {
          type: "boolean",
          title: "Strip Irrelevant OS Fallback",
          description:
            "Strip Windows PowerShell fallback text on POSIX platforms and condense ACP fallback when native T3 MCP is active.",
          default: true,
        },
        compactDeviceAndBrowserManuals: {
          type: "boolean",
          title: "Compact Device & Browser Manuals",
          description:
            "Condense verbose device and browser manuals while preserving every hard invariant.",
          default: true,
        },
        injectCompactToolCatalog: {
          type: "boolean",
          title: "Inject Compact Tool Catalog",
          description:
            'Append a frozen compact <t3_deferred_tool_catalog> for 1-shot tool_search("select:...") discovery.',
          default: true,
        },
      },
      additionalProperties: false,
    },
  },
  {
    id: "a4-context-inspector",
    name: "A4 Context Inspector",
    version: "0.2.0",
    description:
      "Sandboxed LLM context X-Ray panel: inspects KV-cache hit rates, prefix mutations, duplicate prompt injections, and tool exposure modes across Antigravity, Claude, and Codex sessions.",
    author: "A4 Official",
    trustTier: "official",
    capabilities: {
      "ui.panel": "^1.0",
      "orchestration.thread.read": "^1.0",
    },
    permissions: {
      fs: [
        { scope: "providerSessions:antigravity", access: "read" },
        { scope: "providerSessions:claude", access: "read" },
        { scope: "providerSessions:codex", access: "read" },
      ],
      network: [],
      subprocess: [],
      secrets: [],
    },
    riskLevel: "L1",
  },
];

const OFFICIAL_PLUGIN_IDS: ReadonlySet<string> = new Set(
  DEFAULT_A4_MARKETPLACE_CATALOG.filter((item) => item.trustTier === "official").map(
    (item) => item.id,
  ),
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertSafePluginId(pluginId: string): string {
  const trimmed = pluginId.trim();
  if (
    !SAFE_ID_PATTERN.test(trimmed) ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    throw new Error(`Invalid A4 plugin ID "${pluginId}"`);
  }
  return trimmed;
}

function assertSafeVersion(version: string): string {
  const trimmed = version.trim();
  if (
    trimmed.length === 0 ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    NodePath.basename(trimmed) !== trimmed
  ) {
    throw new Error(`Invalid A4 plugin version "${version}"`);
  }
  return trimmed;
}

function safeDataSegment(pluginId: string): string {
  return pluginId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function detectRepoRootFromModule(): string | undefined {
  let current = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    if (NodeFS.existsSync(NodePath.join(current, "a4-plugins"))) {
      return current;
    }
    const parent = NodePath.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export function resolveA4RootDir(options?: {
  readonly a4RootDir?: string;
  readonly homeDir?: string;
}): string {
  if (options?.a4RootDir?.trim()) {
    return NodePath.resolve(options.a4RootDir.trim());
  }
  const envDir = process.env.A4_PLUGINS_DIR?.trim() || process.env.T4_PLUGINS_DIR?.trim();
  if (envDir) {
    return NodePath.dirname(NodePath.resolve(envDir));
  }
  return NodePath.join(options?.homeDir ?? NodeOS.homedir(), ".a4");
}

function normalizePermissionsV2(raw: unknown, homeDir: string): A4NormalizedPluginPermissionsV2 {
  const probe = parseA4PluginManifest(
    {
      schema: 1,
      id: "probe",
      name: "probe",
      version: "1.0.0",
      entry: "./index.mjs",
      capabilities: {},
      permissions: raw,
    },
    { homeDir },
  );
  if (probe.ok) {
    return probe.manifest.permissions;
  }
  return { fs: [], network: [], subprocess: [], secrets: [] };
}

function parseStoreState(raw: unknown, homeDir: string): A4StoreState {
  if (!isPlainRecord(raw)) {
    return {
      disabledPlugins: [],
      pluginOrder: [],
      configs: {},
      approvedPermissions: {},
      pendingUpdates: {},
    };
  }

  const disabledPlugins = Array.isArray(raw.disabledPlugins)
    ? raw.disabledPlugins.filter((id): id is string => typeof id === "string")
    : [];

  const pluginOrder = Array.isArray(raw.pluginOrder)
    ? raw.pluginOrder.filter((id): id is string => typeof id === "string")
    : [];

  const configs: Record<string, Record<string, unknown>> = {};
  if (isPlainRecord(raw.configs)) {
    for (const [key, value] of Object.entries(raw.configs)) {
      if (isPlainRecord(value)) {
        configs[key] = { ...value };
      }
    }
  }

  const approvedPermissions: Record<string, A4ApprovedPermissionsRecord> = {};
  if (isPlainRecord(raw.approvedPermissions)) {
    for (const [key, value] of Object.entries(raw.approvedPermissions)) {
      if (
        isPlainRecord(value) &&
        typeof value.version === "string" &&
        typeof value.sha256 === "string"
      ) {
        approvedPermissions[key] = {
          version: value.version,
          sha256: value.sha256,
          permissions: normalizePermissionsV2(value.permissions, homeDir),
          ...(typeof value.approvedAt === "string" ? { approvedAt: value.approvedAt } : {}),
        };
      }
    }
  }

  const pendingUpdates: Record<string, A4PendingUpdateRecord> = {};
  if (isPlainRecord(raw.pendingUpdates)) {
    for (const [key, value] of Object.entries(raw.pendingUpdates)) {
      if (
        isPlainRecord(value) &&
        typeof value.version === "string" &&
        typeof value.sha256 === "string"
      ) {
        pendingUpdates[key] = {
          version: value.version,
          sha256: value.sha256,
          permissions: normalizePermissionsV2(value.permissions, homeDir),
          ...(typeof value.downloadUrl === "string" ? { downloadUrl: value.downloadUrl } : {}),
          ...(typeof value.sourceDir === "string" ? { sourceDir: value.sourceDir } : {}),
          stagedAt:
            typeof value.stagedAt === "string"
              ? value.stagedAt
              : DateTime.formatIso(DateTime.makeUnsafe(0)),
        };
      }
    }
  }

  return {
    disabledPlugins,
    pluginOrder,
    configs,
    approvedPermissions,
    pendingUpdates,
  };
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  await NodeFSP.writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await NodeFSP.rename(tmpPath, filePath);
}

function parseOctalNumber(buf: Buffer, offset: number, length: number): number {
  const slice = buf
    .subarray(offset, offset + length)
    .toString("ascii")
    .replace(/\0.*$/, "")
    .trim();
  if (slice.length === 0) return 0;
  if (!/^[0-7]+$/.test(slice)) {
    throw new Error(`Invalid tar octal field "${slice}"`);
  }
  return Number.parseInt(slice, 8);
}

function readNullTerminatedUtf8(buf: Buffer, offset: number, length: number): string {
  const end = buf.indexOf(0, offset);
  const limit = end !== -1 && end < offset + length ? end : offset + length;
  return buf.subarray(offset, limit).toString("utf8");
}

function parsePaxPathOverride(payload: Buffer): string | undefined {
  const text = payload.toString("utf8");
  let cursor = 0;
  while (cursor < text.length) {
    const spaceIdx = text.indexOf(" ", cursor);
    if (spaceIdx === -1) break;
    const len = Number.parseInt(text.slice(cursor, spaceIdx), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(spaceIdx + 1, cursor + len).replace(/\n$/, "");
    const eqIdx = record.indexOf("=");
    if (eqIdx !== -1 && record.slice(0, eqIdx) === "path") {
      return record.slice(eqIdx + 1);
    }
    cursor += len;
  }
  return undefined;
}

function sanitizeArchiveRelativePath(rawName: string): string {
  if (rawName.includes("\0")) {
    throw new Error("Archive entry contains null byte");
  }
  if (rawName.startsWith("/") || rawName.startsWith("\\")) {
    throw new Error(`Archive entry uses absolute path "${rawName}"`);
  }
  const normalizedSlash = rawName.replaceAll("\\", "/");
  const segments = normalizedSlash.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  for (const segment of segments) {
    if (segment === "..") {
      throw new Error(`Archive entry escapes target root: "${rawName}"`);
    }
    if (/^[a-zA-Z]:/.test(segment)) {
      throw new Error(`Archive entry uses drive path "${rawName}"`);
    }
  }
  return segments.join("/");
}

export function parseTarGzArchive(tarGzBuffer: Buffer): ReadonlyArray<TarEntry> {
  if (tarGzBuffer.byteLength > MAX_ARCHIVE_TOTAL_BYTES) {
    throw new Error(`Archive exceeds maximum compressed size of ${MAX_ARCHIVE_TOTAL_BYTES} bytes`);
  }

  let tarBuffer: Buffer;
  try {
    tarBuffer = NodeZlib.gunzipSync(tarGzBuffer, {
      maxOutputLength: MAX_ARCHIVE_TOTAL_BYTES + 2 * 1024 * 1024,
    });
  } catch (error) {
    throw new Error(
      `Failed to decompress .tar.gz archive: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const entries: Array<TarEntry> = [];
  let totalBytes = 0;
  let offset = 0;
  let nextPathOverride: string | undefined;

  while (offset + 512 <= tarBuffer.byteLength) {
    const header = tarBuffer.subarray(offset, offset + 512);
    offset += 512;

    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      break;
    }

    const namePart = readNullTerminatedUtf8(header, 0, 100);
    const prefixPart = readNullTerminatedUtf8(header, 345, 155);
    const size = parseOctalNumber(header, 124, 12);
    const typeflag = String.fromCharCode(header[156] ?? 0);

    const paddedSize = Math.ceil(size / 512) * 512;
    if (offset + size > tarBuffer.byteLength) {
      throw new Error("Truncated tar archive entry");
    }
    const content = tarBuffer.subarray(offset, offset + size);
    offset += paddedSize;

    if (typeflag === "x" || typeflag === "g") {
      const override = parsePaxPathOverride(content);
      if (override !== undefined) {
        nextPathOverride = override;
      }
      continue;
    }
    if (typeflag === "L") {
      nextPathOverride = content.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const combinedName =
      nextPathOverride ?? (prefixPart.length > 0 ? `${prefixPart}/${namePart}` : namePart);
    nextPathOverride = undefined;

    if (typeflag === "1" || typeflag === "2") {
      throw new Error(`Archive contains forbidden link entry "${combinedName}"`);
    }
    if (typeflag !== "0" && typeflag !== "\0" && typeflag !== "5") {
      throw new Error(
        `Archive contains unsupported entry type "${typeflag}" for "${combinedName}"`,
      );
    }

    const relPath = sanitizeArchiveRelativePath(combinedName);
    if (relPath.length === 0) {
      continue;
    }

    entries.push({
      path: relPath,
      type: typeflag === "5" ? "dir" : "file",
      content: typeflag === "5" ? Buffer.alloc(0) : Buffer.from(content),
    });

    if (entries.length > MAX_ARCHIVE_ENTRIES) {
      throw new Error(`Archive exceeds maximum entry count (${MAX_ARCHIVE_ENTRIES})`);
    }
    totalBytes += size;
    if (totalBytes > MAX_ARCHIVE_TOTAL_BYTES) {
      throw new Error(`Archive exceeds maximum extracted size (${MAX_ARCHIVE_TOTAL_BYTES} bytes)`);
    }
  }

  const hasRootManifest = entries.some(
    (entry) => entry.type === "file" && entry.path === "manifest.json",
  );
  if (!hasRootManifest && entries.length > 0) {
    const firstSegments = new Set(entries.map((entry) => entry.path.split("/")[0] ?? ""));
    if (firstSegments.size === 1) {
      const [wrapper] = firstSegments;
      const prefix = `${wrapper}/`;
      const hasNestedManifest = entries.some(
        (entry) => entry.type === "file" && entry.path === `${prefix}manifest.json`,
      );
      if (hasNestedManifest) {
        return entries
          .filter((entry) => entry.path.startsWith(prefix) && entry.path.length > prefix.length)
          .map((entry) => ({
            ...entry,
            path: entry.path.slice(prefix.length),
          }));
      }
    }
  }

  return entries;
}

async function copyLocalTreeWithLimits(
  sourceDir: string,
  destDir: string,
): Promise<{ readonly sha256: string; readonly entryCount: number; readonly totalBytes: number }> {
  const resolvedSource = await NodeFSP.realpath(sourceDir);
  const hash = NodeCrypto.createHash("sha256");
  let entryCount = 0;
  let totalBytes = 0;

  const walk = async (relDir: string): Promise<void> => {
    const currentSrc = relDir.length === 0 ? resolvedSource : NodePath.join(resolvedSource, relDir);
    const currentDest = relDir.length === 0 ? destDir : NodePath.join(destDir, relDir);
    await NodeFSP.mkdir(currentDest, { recursive: true });

    const dirents = await NodeFSP.readdir(currentSrc, { withFileTypes: true });
    const sorted = dirents.toSorted((a, b) => a.name.localeCompare(b.name));

    for (const dirent of sorted) {
      if (dirent.name === ".git") continue;
      const nextRel = relDir.length === 0 ? dirent.name : `${relDir}/${dirent.name}`;
      const srcPath = NodePath.join(currentSrc, dirent.name);
      const dstPath = NodePath.join(currentDest, dirent.name);

      if (dirent.isSymbolicLink()) {
        throw new Error(`Plugin source contains forbidden symlink "${nextRel}"`);
      }

      entryCount += 1;
      if (entryCount > MAX_ARCHIVE_ENTRIES) {
        throw new Error(`Plugin exceeds maximum entry count (${MAX_ARCHIVE_ENTRIES})`);
      }

      if (dirent.isDirectory()) {
        hash.update(`dir:${nextRel}\0`);
        await walk(nextRel);
      } else if (dirent.isFile()) {
        const content = await NodeFSP.readFile(srcPath);
        totalBytes += content.byteLength;
        if (totalBytes > MAX_ARCHIVE_TOTAL_BYTES) {
          throw new Error(`Plugin exceeds maximum size (${MAX_ARCHIVE_TOTAL_BYTES} bytes)`);
        }
        hash.update(`file:${nextRel}:${content.byteLength}\0`);
        hash.update(content);
        await NodeFSP.writeFile(dstPath, content);
      }
    }
  };

  await walk("");
  return { sha256: hash.digest("hex"), entryCount, totalBytes };
}

async function readAndValidatePluginDir(dir: string, homeDir: string): Promise<A4PluginManifestV2> {
  const manifestPath = NodePath.join(dir, "manifest.json");
  let rawText: string;
  try {
    rawText = await NodeFSP.readFile(manifestPath, "utf8");
  } catch (error) {
    throw new Error(`Missing manifest.json in "${dir}"`, { cause: error });
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in manifest.json at "${dir}"`, { cause: error });
  }

  const parsed = parseA4PluginManifest(rawJson, { homeDir });
  if (!parsed.ok) {
    throw new Error(`Invalid plugin manifest: ${parsed.reason}`);
  }

  assertSafePluginId(parsed.manifest.id);
  assertSafeVersion(parsed.manifest.version);

  const realDir = await NodeFSP.realpath(dir);
  if (NodePath.isAbsolute(parsed.manifest.entry)) {
    throw new Error(`Plugin entry "${parsed.manifest.entry}" must be a relative path`);
  }
  const candidateEntry = NodePath.resolve(realDir, parsed.manifest.entry);
  if (!isPathWithinRootsSync(candidateEntry, [realDir])) {
    throw new Error(`Plugin entry "${parsed.manifest.entry}" escapes plugin directory`);
  }
  let realEntry: string;
  try {
    realEntry = await NodeFSP.realpath(candidateEntry);
  } catch (error) {
    throw new Error(`Plugin entry "${parsed.manifest.entry}" not found`, { cause: error });
  }
  if (realEntry === realDir || !realEntry.startsWith(`${realDir}${NodePath.sep}`)) {
    throw new Error(`Plugin entry "${parsed.manifest.entry}" resolves outside plugin directory`);
  }

  return parsed.manifest;
}

function buildInspectableFolders(input: {
  readonly pluginId: string;
  readonly permissions: A4NormalizedPluginPermissionsV2;
  readonly a4RootDir: string;
  readonly homeDir: string;
}): ReadonlyArray<A4InspectableFolderRef> {
  const refs: Array<A4InspectableFolderRef> = [];
  const seen = new Set<string>();
  const pushRef = (ref: A4InspectableFolderRef) => {
    const key = `${ref.scope}:${ref.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };

  const pluginDataDir = NodePath.join(
    input.a4RootDir,
    "plugin-data",
    safeDataSegment(input.pluginId),
  );

  for (const grant of input.permissions.fs) {
    if (grant.scope === "pluginData") {
      pushRef({
        label: "Plugin Data",
        scope: grant.scope,
        access: grant.access ?? "write",
        path: pluginDataDir,
      });
    } else if (grant.scope === "customPath") {
      pushRef({
        label: grant.path,
        scope: grant.scope,
        access: grant.access,
        path: expandCustomPath(grant.path, input.homeDir),
        reason: grant.reason,
      });
    } else if (grant.scope.startsWith("providerSessions:")) {
      const driver = grant.scope.slice("providerSessions:".length);
      const baseDir = NodePath.join(input.homeDir, ".t3", "userdata", "providers", driver);
      pushRef({
        label: `${driver} Sessions`,
        scope: grant.scope,
        access: grant.access,
        path: baseDir,
      });
    } else if (grant.scope.startsWith("providerConfig:")) {
      const driver = grant.scope.slice("providerConfig:".length);
      const baseDir = NodePath.join(input.homeDir, ".t3", "userdata", "providers", driver);
      pushRef({
        label: `${driver} Config`,
        scope: grant.scope,
        access: grant.access,
        path: baseDir,
      });
    }
  }

  return refs;
}

function parseRemoteCatalogEntries(
  raw: unknown,
  homeDir: string,
): ReadonlyArray<A4MarketplaceCatalogEntry> {
  const list = Array.isArray(raw)
    ? raw
    : isPlainRecord(raw) && Array.isArray(raw.plugins)
      ? raw.plugins
      : [];
  const entries: Array<A4MarketplaceCatalogEntry> = [];
  for (const item of list) {
    if (
      !isPlainRecord(item) ||
      typeof item.id !== "string" ||
      typeof item.name !== "string" ||
      typeof item.version !== "string"
    ) {
      continue;
    }
    try {
      assertSafePluginId(item.id);
      assertSafeVersion(item.version);
    } catch {
      continue;
    }
    const permissions = normalizePermissionsV2(item.permissions, homeDir);
    const capabilities: Record<string, string> = {};
    if (isPlainRecord(item.capabilities)) {
      for (const [cap, range] of Object.entries(item.capabilities)) {
        if (typeof range === "string") {
          capabilities[cap] = range;
        }
      }
    }
    const trustTier: A4PluginTrustTier =
      item.trustTier === "official" && OFFICIAL_PLUGIN_IDS.has(item.id) ? "official" : "community";
    entries.push({
      id: item.id.trim(),
      name: item.name.trim(),
      version: item.version.trim(),
      description: typeof item.description === "string" ? item.description : "",
      author: typeof item.author === "string" ? item.author : "Community",
      ...(typeof item.homepage === "string" ? { homepage: item.homepage } : {}),
      trustTier,
      capabilities,
      permissions,
      riskLevel: classifyPermissionRisk(permissions),
      ...(isPlainRecord(item.configSchema) ? { configSchema: item.configSchema } : {}),
      ...(typeof item.downloadUrl === "string" ? { downloadUrl: item.downloadUrl } : {}),
      ...(typeof item.sha256 === "string" ? { sha256: item.sha256 } : {}),
    });
  }
  return entries;
}

async function defaultOpenFolderInOs(
  resolvedPath: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const command = platform === "darwin" ? "open" : platform === "win32" ? "explorer" : "xdg-open";
  await new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, [resolvedPath], {
      stdio: "ignore",
      detached: false,
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0 || (platform === "win32" && code === 1)) {
        resolve();
      } else {
        reject(new Error(`${command} exited with code ${String(code)}`));
      }
    });
  });
}

export interface A4StoreInstaller {
  readonly a4RootDir: string;
  readonly pluginsDir: string;
  readonly readState: () => Promise<A4StoreState>;
  readonly writeState: (updater: (prev: A4StoreState) => A4StoreState) => Promise<A4StoreState>;
  readonly getMarketplaceCatalog: (options?: {
    readonly registryUrl?: string;
    readonly forceRefresh?: boolean;
  }) => Promise<ReadonlyArray<A4MarketplaceCatalogEntry>>;
  readonly listInstalledSlots: () => Promise<ReadonlyArray<A4InstalledPluginSlot>>;
  readonly installFromLocalCopy: (
    sourceDir: string,
    options?: {
      readonly approvePermissions?: boolean;
      readonly approveEscalation?: boolean;
    },
  ) => Promise<A4InstallResult>;
  readonly installFromArchiveBuffer: (
    tarGzBuffer: Buffer,
    options?: {
      readonly expectedSha256?: string;
      readonly downloadUrl?: string;
      readonly approvePermissions?: boolean;
      readonly approveEscalation?: boolean;
    },
  ) => Promise<A4InstallResult>;
  readonly installFromArchiveUrl: (
    downloadUrl: string,
    options?: {
      readonly expectedSha256?: string;
      readonly approvePermissions?: boolean;
      readonly approveEscalation?: boolean;
    },
  ) => Promise<A4InstallResult>;
  readonly installFromCatalog: (
    pluginId: string,
    options?: {
      readonly registryUrl?: string;
      readonly approvePermissions?: boolean;
      readonly approveEscalation?: boolean;
    },
  ) => Promise<A4InstallResult>;
  readonly linkLocalPlugin: (
    sourceDir: string,
    options?: { readonly approvePermissions?: boolean },
  ) => Promise<A4InstallResult>;
  readonly updatePlugin: (
    pluginId: string,
    options?: {
      readonly approveEscalation?: boolean;
      readonly sourceDir?: string;
      readonly archiveBuffer?: Buffer;
      readonly downloadUrl?: string;
      readonly expectedSha256?: string;
      readonly registryUrl?: string;
    },
  ) => Promise<A4InstallResult>;
  readonly approvePendingUpdate: (pluginId: string) => Promise<A4InstallResult>;
  readonly dismissPendingUpdate: (pluginId: string) => Promise<boolean>;
  readonly uninstallPlugin: (
    pluginId: string,
    options?: { readonly deleteData?: boolean },
  ) => Promise<void>;
  readonly inspectScopedFolder: (rawPath: string) => Promise<A4FolderInspectionResult>;
  readonly openFolderInOs: (rawPath: string) => Promise<string>;
}

export function createA4StoreInstaller(options?: A4StoreInstallerOptions): A4StoreInstaller {
  const homeDir = NodePath.resolve(options?.homeDir ?? NodeOS.homedir());
  const a4RootDir = resolveA4RootDir({
    ...(options?.a4RootDir === undefined ? {} : { a4RootDir: options.a4RootDir }),
    homeDir,
  });
  const pluginsDir = NodePath.join(a4RootDir, "plugins");
  const pluginDataRootDir = NodePath.join(a4RootDir, "plugin-data");
  const statePath = NodePath.join(a4RootDir, "state.json");
  const registryCachePath = NodePath.join(a4RootDir, "registry-cache.json");
  const repoRootDir =
    options?.repoRootDir !== undefined
      ? NodePath.resolve(options.repoRootDir)
      : detectRepoRootFromModule();
  const fetchFn = options?.fetchImpl ?? globalThis.fetch;
  const hostPlatform = options?.platform ?? HostProcess.Platform.defaultValue();
  const openOsFolderFn =
    options?.openOsFolderImpl ??
    ((resolvedPath: string) => defaultOpenFolderInOs(resolvedPath, hostPlatform));

  const readRawStateObject = async (): Promise<Record<string, unknown>> => {
    try {
      const rawText = await NodeFSP.readFile(statePath, "utf8");
      const parsed: unknown = JSON.parse(rawText);
      return isPlainRecord(parsed) ? { ...parsed } : {};
    } catch {
      return {};
    }
  };

  const readState = async (): Promise<A4StoreState> => {
    const raw = await readRawStateObject();
    return parseStoreState(raw, homeDir);
  };

  const writeState = async (
    updater: (prev: A4StoreState) => A4StoreState,
  ): Promise<A4StoreState> => {
    const raw = await readRawStateObject();
    const prev = parseStoreState(raw, homeDir);
    const next = updater(prev);
    await writeJsonAtomic(statePath, {
      ...raw,
      disabledPlugins: [...next.disabledPlugins],
      pluginOrder: [...next.pluginOrder],
      configs: next.configs,
      approvedPermissions: next.approvedPermissions,
      pendingUpdates: next.pendingUpdates,
    });
    return next;
  };

  const commitStagedManagedVersion = async (input: {
    readonly stagingDir: string;
    readonly manifest: A4PluginManifestV2;
    readonly sha256: string;
    readonly downloadUrl?: string;
    readonly sourceDir?: string;
    readonly approvePermissions?: boolean;
    readonly approveEscalation?: boolean;
  }): Promise<A4InstallResult> => {
    const pluginId = assertSafePluginId(input.manifest.id);
    const version = assertSafeVersion(input.manifest.version);
    const slotDir = NodePath.join(pluginsDir, pluginId);
    const versionsDir = NodePath.join(slotDir, "versions");
    const targetVersionDir = NodePath.join(versionsDir, version);

    await NodeFSP.mkdir(versionsDir, { recursive: true });
    await NodeFSP.rm(targetVersionDir, { recursive: true, force: true });
    await NodeFSP.rename(input.stagingDir, targetVersionDir);

    const state = await readState();
    const previousApproval = state.approvedPermissions[pluginId];

    if (
      previousApproval !== undefined &&
      hasPermissionEscalation(previousApproval.permissions, input.manifest.permissions) &&
      input.approveEscalation !== true
    ) {
      await writeState((prev) => ({
        ...prev,
        pendingUpdates: {
          ...prev.pendingUpdates,
          [pluginId]: {
            version,
            sha256: input.sha256,
            permissions: input.manifest.permissions,
            ...(input.downloadUrl === undefined ? {} : { downloadUrl: input.downloadUrl }),
            ...(input.sourceDir === undefined ? {} : { sourceDir: input.sourceDir }),
            stagedAt: DateTime.formatIso(DateTime.nowUnsafe()),
          },
        },
      }));
      return {
        status: "pending_escalation",
        pluginId,
        version,
        sha256: input.sha256,
        manifest: input.manifest,
        previousPermissions: previousApproval.permissions,
        nextPermissions: input.manifest.permissions,
      };
    }

    const pointer: A4ActiveVersionPointer = {
      version,
      sha256: input.sha256,
      mode: "managed",
    };
    await writeJsonAtomic(NodePath.join(slotDir, "active.json"), pointer);

    await writeState((prev) => {
      const nextPending = { ...prev.pendingUpdates };
      delete nextPending[pluginId];
      const shouldRecordApproval =
        input.approvePermissions !== false ||
        input.approveEscalation === true ||
        previousApproval !== undefined;
      return {
        ...prev,
        pendingUpdates: nextPending,
        approvedPermissions: shouldRecordApproval
          ? {
              ...prev.approvedPermissions,
              [pluginId]: {
                version,
                sha256: input.sha256,
                permissions: input.manifest.permissions,
                approvedAt: DateTime.formatIso(DateTime.nowUnsafe()),
              },
            }
          : prev.approvedPermissions,
      };
    });

    return {
      status: "installed",
      pluginId,
      version,
      sha256: input.sha256,
      mode: "managed",
      manifest: input.manifest,
      directory: targetVersionDir,
    };
  };

  const buildStarterCatalog = async (): Promise<Array<A4MarketplaceCatalogEntry>> => {
    const entries: Array<A4MarketplaceCatalogEntry> = [];
    for (const base of DEFAULT_A4_MARKETPLACE_CATALOG) {
      const candidateLocalDir =
        repoRootDir !== undefined ? NodePath.join(repoRootDir, "a4-plugins", base.id) : undefined;
      if (
        candidateLocalDir !== undefined &&
        NodeFS.existsSync(NodePath.join(candidateLocalDir, "manifest.json"))
      ) {
        try {
          const manifest = await readAndValidatePluginDir(candidateLocalDir, homeDir);
          entries.push({
            ...base,
            name: manifest.name,
            version: manifest.version,
            description: manifest.description ?? base.description,
            author: manifest.author ?? base.author,
            ...(manifest.homepage === undefined ? {} : { homepage: manifest.homepage }),
            capabilities: manifest.capabilities,
            permissions: manifest.permissions,
            riskLevel: classifyPermissionRisk(manifest.permissions),
            ...(manifest.configSchema === undefined
              ? base.configSchema === undefined
                ? {}
                : { configSchema: base.configSchema }
              : { configSchema: manifest.configSchema }),
            localSourcePath: candidateLocalDir,
          });
          continue;
        } catch {
          // Fall back to static starter metadata if local repo copy is temporarily invalid.
        }
      }
      entries.push(base);
    }
    return entries;
  };

  const readRegistryCache = async (): Promise<RegistryCacheFile | undefined> => {
    try {
      const rawText = await NodeFSP.readFile(registryCachePath, "utf8");
      const parsed: unknown = JSON.parse(rawText);
      if (
        !isPlainRecord(parsed) ||
        typeof parsed.url !== "string" ||
        !Array.isArray(parsed.entries)
      ) {
        return undefined;
      }
      return {
        url: parsed.url,
        ...(typeof parsed.etag === "string" ? { etag: parsed.etag } : {}),
        fetchedAt:
          typeof parsed.fetchedAt === "string"
            ? parsed.fetchedAt
            : DateTime.formatIso(DateTime.makeUnsafe(0)),
        entries: parseRemoteCatalogEntries(parsed.entries, homeDir),
      };
    } catch {
      return undefined;
    }
  };

  const getMarketplaceCatalog = async (catalogOptions?: {
    readonly registryUrl?: string;
    readonly forceRefresh?: boolean;
  }): Promise<ReadonlyArray<A4MarketplaceCatalogEntry>> => {
    const starter = await buildStarterCatalog();
    const byId = new Map<string, A4MarketplaceCatalogEntry>(
      starter.map((entry) => [entry.id, entry]),
    );

    const effectiveRegistryUrl =
      catalogOptions?.registryUrl?.trim() ||
      options?.registryUrl?.trim() ||
      process.env.A4_REGISTRY_URL?.trim();

    if (effectiveRegistryUrl) {
      const cached = await readRegistryCache();
      let remoteEntries: ReadonlyArray<A4MarketplaceCatalogEntry> =
        cached?.url === effectiveRegistryUrl ? cached.entries : [];

      try {
        const headers: Record<string, string> = { accept: "application/json" };
        if (
          !catalogOptions?.forceRefresh &&
          cached?.url === effectiveRegistryUrl &&
          cached.etag !== undefined
        ) {
          headers["if-none-match"] = cached.etag;
        }
        const response = await fetchFn(effectiveRegistryUrl, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(8000),
        });
        if (response.status === 200) {
          const payload: unknown = await response.json();
          remoteEntries = parseRemoteCatalogEntries(payload, homeDir);
          const etag = response.headers.get("etag") ?? undefined;
          await writeJsonAtomic(registryCachePath, {
            url: effectiveRegistryUrl,
            ...(etag === undefined ? {} : { etag }),
            fetchedAt: DateTime.formatIso(DateTime.nowUnsafe()),
            entries: remoteEntries,
          } satisfies RegistryCacheFile);
        } else if (response.status === 304 && cached?.url === effectiveRegistryUrl) {
          remoteEntries = cached.entries;
        }
      } catch {
        // Offline or unreachable registry gracefully falls back to cache + starter catalog.
      }

      for (const remote of remoteEntries) {
        const existing = byId.get(remote.id);
        byId.set(remote.id, {
          ...existing,
          ...remote,
          ...(existing?.localSourcePath === undefined
            ? {}
            : { localSourcePath: existing.localSourcePath }),
        });
      }
    }

    return [...byId.values()];
  };

  const installFromLocalCopy = async (
    rawSourceDir: string,
    installOptions?: {
      readonly approvePermissions?: boolean;
      readonly approveEscalation?: boolean;
    },
  ): Promise<A4InstallResult> => {
    const resolvedSourceDir = expandCustomPath(rawSourceDir, homeDir);
    const stat = await NodeFSP.stat(resolvedSourceDir).catch(() => undefined);
    if (!stat?.isDirectory()) {
      throw new Error(`Plugin source directory not found: "${resolvedSourceDir}"`);
    }

    await readAndValidatePluginDir(resolvedSourceDir, homeDir);

    const stagingRoot = NodePath.join(a4RootDir, ".staging");
    await NodeFSP.mkdir(stagingRoot, { recursive: true });
    const stagingDir = await NodeFSP.mkdtemp(NodePath.join(stagingRoot, "local-"));
    try {
      const copied = await copyLocalTreeWithLimits(resolvedSourceDir, stagingDir);
      const manifest = await readAndValidatePluginDir(stagingDir, homeDir);
      return await commitStagedManagedVersion({
        stagingDir,
        manifest,
        sha256: copied.sha256,
        sourceDir: resolvedSourceDir,
        ...(installOptions?.approvePermissions === undefined
          ? {}
          : { approvePermissions: installOptions.approvePermissions }),
        ...(installOptions?.approveEscalation === undefined
          ? {}
          : { approveEscalation: installOptions.approveEscalation }),
      });
    } catch (error) {
      await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  };

  const installFromArchiveBuffer = async (
    tarGzBuffer: Buffer,
    installOptions?: {
      readonly expectedSha256?: string;
      readonly downloadUrl?: string;
      readonly approvePermissions?: boolean;
      readonly approveEscalation?: boolean;
    },
  ): Promise<A4InstallResult> => {
    const actualSha256 = NodeCrypto.createHash("sha256").update(tarGzBuffer).digest("hex");
    if (
      installOptions?.expectedSha256 !== undefined &&
      installOptions.expectedSha256.trim().toLowerCase() !== actualSha256
    ) {
      throw new Error(
        `Archive SHA-256 mismatch: expected ${installOptions.expectedSha256}, got ${actualSha256}`,
      );
    }

    const entries = parseTarGzArchive(tarGzBuffer);
    const stagingRoot = NodePath.join(a4RootDir, ".staging");
    await NodeFSP.mkdir(stagingRoot, { recursive: true });
    const stagingDir = await NodeFSP.mkdtemp(NodePath.join(stagingRoot, "archive-"));

    try {
      const realStagingDir = await NodeFSP.realpath(stagingDir);
      for (const entry of entries) {
        const destPath = NodePath.resolve(realStagingDir, entry.path);
        if (!isPathWithinRootsSync(destPath, [realStagingDir])) {
          throw new Error(`Archive entry escapes extraction root: "${entry.path}"`);
        }
        if (entry.type === "dir") {
          await NodeFSP.mkdir(destPath, { recursive: true });
        } else {
          await NodeFSP.mkdir(NodePath.dirname(destPath), { recursive: true });
          await NodeFSP.writeFile(destPath, entry.content);
        }
      }

      const manifest = await readAndValidatePluginDir(realStagingDir, homeDir);
      return await commitStagedManagedVersion({
        stagingDir: realStagingDir,
        manifest,
        sha256: actualSha256,
        ...(installOptions?.downloadUrl === undefined
          ? {}
          : { downloadUrl: installOptions.downloadUrl }),
        ...(installOptions?.approvePermissions === undefined
          ? {}
          : { approvePermissions: installOptions.approvePermissions }),
        ...(installOptions?.approveEscalation === undefined
          ? {}
          : { approveEscalation: installOptions.approveEscalation }),
      });
    } catch (error) {
      await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  };

  const installFromArchiveUrl = async (
    downloadUrl: string,
    installOptions?: {
      readonly expectedSha256?: string;
      readonly approvePermissions?: boolean;
      readonly approveEscalation?: boolean;
    },
  ): Promise<A4InstallResult> => {
    const parsedUrl = new URL(downloadUrl);
    if (
      parsedUrl.protocol !== "https:" &&
      !(
        parsedUrl.protocol === "http:" &&
        (parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost")
      )
    ) {
      throw new Error(`Unsupported plugin archive URL protocol "${parsedUrl.protocol}"`);
    }
    const response = await fetchFn(downloadUrl, {
      method: "GET",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`Failed to download plugin archive (${response.status})`);
    }
    const arrayBuffer = await response.arrayBuffer();
    return await installFromArchiveBuffer(Buffer.from(arrayBuffer), {
      downloadUrl,
      ...(installOptions?.expectedSha256 === undefined
        ? {}
        : { expectedSha256: installOptions.expectedSha256 }),
      ...(installOptions?.approvePermissions === undefined
        ? {}
        : { approvePermissions: installOptions.approvePermissions }),
      ...(installOptions?.approveEscalation === undefined
        ? {}
        : { approveEscalation: installOptions.approveEscalation }),
    });
  };

  const installFromCatalog = async (
    pluginId: string,
    installOptions?: {
      readonly registryUrl?: string;
      readonly approvePermissions?: boolean;
      readonly approveEscalation?: boolean;
    },
  ): Promise<A4InstallResult> => {
    const safeId = assertSafePluginId(pluginId);
    const catalog = await getMarketplaceCatalog(
      installOptions?.registryUrl === undefined
        ? undefined
        : { registryUrl: installOptions.registryUrl },
    );
    const entry = catalog.find((item) => item.id === safeId);
    if (!entry) {
      throw new Error(`Plugin "${safeId}" not found in marketplace catalog`);
    }
    if (entry.localSourcePath !== undefined) {
      return await installFromLocalCopy(entry.localSourcePath, {
        ...(installOptions?.approvePermissions === undefined
          ? {}
          : { approvePermissions: installOptions.approvePermissions }),
        ...(installOptions?.approveEscalation === undefined
          ? {}
          : { approveEscalation: installOptions.approveEscalation }),
      });
    }
    if (entry.downloadUrl !== undefined) {
      return await installFromArchiveUrl(entry.downloadUrl, {
        ...(entry.sha256 === undefined ? {} : { expectedSha256: entry.sha256 }),
        ...(installOptions?.approvePermissions === undefined
          ? {}
          : { approvePermissions: installOptions.approvePermissions }),
        ...(installOptions?.approveEscalation === undefined
          ? {}
          : { approveEscalation: installOptions.approveEscalation }),
      });
    }
    throw new Error(
      `Plugin "${safeId}" has no local source or downloadUrl available in this environment`,
    );
  };

  const linkLocalPlugin = async (
    rawSourceDir: string,
    linkOptions?: { readonly approvePermissions?: boolean },
  ): Promise<A4InstallResult> => {
    const expanded = expandCustomPath(rawSourceDir, homeDir);
    const stat = await NodeFSP.stat(expanded).catch(() => undefined);
    if (!stat?.isDirectory()) {
      throw new Error(`Local plugin directory not found: "${expanded}"`);
    }
    const realSourceDir = await NodeFSP.realpath(expanded);
    const manifest = await readAndValidatePluginDir(realSourceDir, homeDir);
    const pluginId = assertSafePluginId(manifest.id);
    const slotDir = NodePath.join(pluginsDir, pluginId);
    const pointer: A4ActiveVersionPointer = {
      version: manifest.version,
      mode: "link",
      linkPath: realSourceDir,
    };
    await writeJsonAtomic(NodePath.join(slotDir, "active.json"), pointer);

    await writeState((prev) => {
      const nextPending = { ...prev.pendingUpdates };
      delete nextPending[pluginId];
      return {
        ...prev,
        pendingUpdates: nextPending,
        approvedPermissions:
          linkOptions?.approvePermissions !== false
            ? {
                ...prev.approvedPermissions,
                [pluginId]: {
                  version: manifest.version,
                  sha256: "link",
                  permissions: manifest.permissions,
                  approvedAt: DateTime.formatIso(DateTime.nowUnsafe()),
                },
              }
            : prev.approvedPermissions,
      };
    });

    return {
      status: "installed",
      pluginId,
      version: manifest.version,
      sha256: "link",
      mode: "link",
      manifest,
      directory: realSourceDir,
    };
  };

  const approvePendingUpdate = async (pluginId: string): Promise<A4InstallResult> => {
    const safeId = assertSafePluginId(pluginId);
    const state = await readState();
    const pending = state.pendingUpdates[safeId];
    if (!pending) {
      throw new Error(`No pending update found for plugin "${safeId}"`);
    }
    const safeVersion = assertSafeVersion(pending.version);
    const slotDir = NodePath.join(pluginsDir, safeId);
    const stagedVersionDir = NodePath.join(slotDir, "versions", safeVersion);
    const manifest = await readAndValidatePluginDir(stagedVersionDir, homeDir);
    const pointer: A4ActiveVersionPointer = {
      version: safeVersion,
      sha256: pending.sha256,
      mode: "managed",
    };
    await writeJsonAtomic(NodePath.join(slotDir, "active.json"), pointer);

    await writeState((prev) => {
      const nextPending = { ...prev.pendingUpdates };
      delete nextPending[safeId];
      return {
        ...prev,
        pendingUpdates: nextPending,
        approvedPermissions: {
          ...prev.approvedPermissions,
          [safeId]: {
            version: safeVersion,
            sha256: pending.sha256,
            permissions: manifest.permissions,
            approvedAt: DateTime.formatIso(DateTime.nowUnsafe()),
          },
        },
      };
    });

    return {
      status: "installed",
      pluginId: safeId,
      version: safeVersion,
      sha256: pending.sha256,
      mode: "managed",
      manifest,
      directory: stagedVersionDir,
    };
  };

  const dismissPendingUpdate = async (pluginId: string): Promise<boolean> => {
    const safeId = assertSafePluginId(pluginId);
    const state = await readState();
    if (!state.pendingUpdates[safeId]) {
      return false;
    }
    await writeState((prev) => {
      const nextPending = { ...prev.pendingUpdates };
      delete nextPending[safeId];
      return {
        ...prev,
        pendingUpdates: nextPending,
      };
    });
    return true;
  };

  const updatePlugin = async (
    pluginId: string,
    updateOptions?: {
      readonly approveEscalation?: boolean;
      readonly sourceDir?: string;
      readonly archiveBuffer?: Buffer;
      readonly downloadUrl?: string;
      readonly expectedSha256?: string;
      readonly registryUrl?: string;
    },
  ): Promise<A4InstallResult> => {
    const safeId = assertSafePluginId(pluginId);
    const state = await readState();

    if (
      updateOptions?.approveEscalation === true &&
      state.pendingUpdates[safeId] !== undefined &&
      updateOptions.sourceDir === undefined &&
      updateOptions.archiveBuffer === undefined &&
      updateOptions.downloadUrl === undefined
    ) {
      return await approvePendingUpdate(safeId);
    }

    if (updateOptions?.archiveBuffer !== undefined) {
      return await installFromArchiveBuffer(updateOptions.archiveBuffer, {
        ...(updateOptions.expectedSha256 === undefined
          ? {}
          : { expectedSha256: updateOptions.expectedSha256 }),
        ...(updateOptions.downloadUrl === undefined
          ? {}
          : { downloadUrl: updateOptions.downloadUrl }),
        ...(updateOptions.approveEscalation === undefined
          ? {}
          : { approveEscalation: updateOptions.approveEscalation }),
      });
    }

    if (updateOptions?.sourceDir !== undefined) {
      return await installFromLocalCopy(
        updateOptions.sourceDir,
        updateOptions.approveEscalation === undefined
          ? undefined
          : { approveEscalation: updateOptions.approveEscalation },
      );
    }

    if (updateOptions?.downloadUrl !== undefined) {
      return await installFromArchiveUrl(updateOptions.downloadUrl, {
        ...(updateOptions.expectedSha256 === undefined
          ? {}
          : { expectedSha256: updateOptions.expectedSha256 }),
        ...(updateOptions.approveEscalation === undefined
          ? {}
          : { approveEscalation: updateOptions.approveEscalation }),
      });
    }

    return await installFromCatalog(safeId, {
      ...(updateOptions?.registryUrl === undefined
        ? {}
        : { registryUrl: updateOptions.registryUrl }),
      ...(updateOptions?.approveEscalation === undefined
        ? {}
        : { approveEscalation: updateOptions.approveEscalation }),
    });
  };

  const uninstallPlugin = async (
    pluginId: string,
    uninstallOptions?: { readonly deleteData?: boolean },
  ): Promise<void> => {
    const safeId = assertSafePluginId(pluginId);
    const slotDir = NodePath.join(pluginsDir, safeId);
    await NodeFSP.rm(slotDir, { recursive: true, force: true });

    if (uninstallOptions?.deleteData === true) {
      const dataDir = NodePath.join(pluginDataRootDir, safeDataSegment(safeId));
      await NodeFSP.rm(dataDir, { recursive: true, force: true });
    }

    await writeState((prev) => {
      const nextConfigs = { ...prev.configs };
      delete nextConfigs[safeId];
      const nextApproved = { ...prev.approvedPermissions };
      delete nextApproved[safeId];
      const nextPending = { ...prev.pendingUpdates };
      delete nextPending[safeId];
      return {
        disabledPlugins: prev.disabledPlugins.filter((id) => id !== safeId),
        pluginOrder: prev.pluginOrder.filter((id) => id !== safeId),
        configs: nextConfigs,
        approvedPermissions: nextApproved,
        pendingUpdates: nextPending,
      };
    });
  };

  const listInstalledSlots = async (): Promise<ReadonlyArray<A4InstalledPluginSlot>> => {
    const state = await readState();
    const disabledSet = new Set(state.disabledPlugins);

    let dirents: Array<NodeFS.Dirent>;
    try {
      dirents = await NodeFSP.readdir(pluginsDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
        return [];
      }
      throw error;
    }

    const slots: Array<A4InstalledPluginSlot> = [];
    for (const dirent of dirents.toSorted((a, b) => a.name.localeCompare(b.name))) {
      if (dirent.name.startsWith(".")) continue;
      const slotDir = NodePath.join(pluginsDir, dirent.name);
      if (!dirent.isDirectory()) {
        if (!dirent.isSymbolicLink()) continue;
        const stat = await NodeFSP.stat(slotDir).catch(() => undefined);
        if (!stat?.isDirectory()) continue;
      }

      const active = await resolveActivePluginDirectory(slotDir);
      if (!active) continue;

      let manifest: A4PluginManifestV2;
      try {
        manifest = await readAndValidatePluginDir(active.directory, homeDir);
      } catch {
        continue;
      }

      const isSymlinkSlot = dirent.isSymbolicLink();
      const mode: "managed" | "link" | "legacy" =
        active.pointer?.mode === "link" || isSymlinkSlot
          ? "link"
          : active.pointer?.mode === "managed"
            ? "managed"
            : "legacy";
      const trustTier: A4PluginTrustTier =
        mode === "link"
          ? "local-dev"
          : OFFICIAL_PLUGIN_IDS.has(manifest.id)
            ? "official"
            : "community";
      const pendingUpdate = state.pendingUpdates[manifest.id];

      slots.push({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        ...(manifest.description === undefined ? {} : { description: manifest.description }),
        ...(manifest.author === undefined ? {} : { author: manifest.author }),
        ...(manifest.homepage === undefined ? {} : { homepage: manifest.homepage }),
        enabled: !disabledSet.has(manifest.id),
        mode,
        trustTier,
        riskLevel: classifyPermissionRisk(manifest.permissions),
        directory: canonicalizeTargetPathSync(active.directory),
        ...(active.pointer?.linkPath === undefined ? {} : { linkPath: active.pointer.linkPath }),
        ...(active.pointer?.sha256 === undefined ? {} : { sha256: active.pointer.sha256 }),
        capabilities: manifest.capabilities,
        permissions: manifest.permissions,
        ...(manifest.configSchema === undefined ? {} : { configSchema: manifest.configSchema }),
        config: { ...state.configs[manifest.id] },
        ...(pendingUpdate === undefined ? {} : { pendingUpdate }),
        inspectableFolders: buildInspectableFolders({
          pluginId: manifest.id,
          permissions: manifest.permissions,
          a4RootDir,
          homeDir,
        }),
      });
    }

    return slots;
  };

  const resolveSafeInspectionPath = (rawPath: string): string => {
    const trimmed = rawPath.trim();
    if (trimmed.length === 0 || isForbiddenCustomPath(trimmed, homeDir)) {
      throw new Error(`Forbidden folder path "${rawPath}"`);
    }
    const expanded = expandCustomPath(trimmed, homeDir);
    if (isForbiddenCustomPath(expanded, homeDir)) {
      throw new Error(`Forbidden folder path "${rawPath}"`);
    }
    const canonical = canonicalizeTargetPathSync(expanded);
    if (isForbiddenCustomPath(canonical, homeDir)) {
      throw new Error(`Forbidden folder path "${rawPath}"`);
    }
    return canonical;
  };

  const inspectScopedFolder = async (rawPath: string): Promise<A4FolderInspectionResult> => {
    const resolvedPath = resolveSafeInspectionPath(rawPath);
    const stat = await NodeFSP.stat(resolvedPath).catch(() => undefined);
    if (!stat?.isDirectory()) {
      return {
        exists: false,
        resolvedPath,
        entries: [],
        truncated: false,
      };
    }

    const dirents = await NodeFSP.readdir(resolvedPath, { withFileTypes: true });
    const sorted = dirents.toSorted((a, b) => {
      const aDir = a.isDirectory() ? 0 : 1;
      const bDir = b.isDirectory() ? 0 : 1;
      if (aDir !== bDir) return aDir - bDir;
      return a.name.localeCompare(b.name);
    });
    const truncated = sorted.length > MAX_INSPECT_FOLDER_ENTRIES;
    const entries: Array<A4FolderInspectionEntry> = sorted
      .slice(0, MAX_INSPECT_FOLDER_ENTRIES)
      .map((entry) => ({
        name: entry.name,
        kind: entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other",
      }));

    return {
      exists: true,
      resolvedPath,
      entries,
      truncated,
    };
  };

  const openFolderInOs = async (rawPath: string): Promise<string> => {
    const resolvedPath = resolveSafeInspectionPath(rawPath);
    const stat = await NodeFSP.stat(resolvedPath).catch(() => undefined);
    if (!stat?.isDirectory()) {
      throw new Error(`Target folder does not exist: "${resolvedPath}"`);
    }
    await openOsFolderFn(resolvedPath);
    return resolvedPath;
  };

  return {
    a4RootDir,
    pluginsDir,
    readState,
    writeState,
    getMarketplaceCatalog,
    listInstalledSlots,
    installFromLocalCopy,
    installFromArchiveBuffer,
    installFromArchiveUrl,
    installFromCatalog,
    linkLocalPlugin,
    updatePlugin,
    approvePendingUpdate,
    dismissPendingUpdate,
    uninstallPlugin,
    inspectScopedFolder,
    openFolderInOs,
  };
}
