// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expandCustomPath, isForbiddenCustomPath } from "./Manifest.ts";
import type { A4FetchInit, A4FetchResponse, A4PluginPermissionsV2 } from "./PluginTypes.ts";

function createAccessDeniedError(message: string): Error & { readonly code: "ERR_ACCESS_DENIED" } {
  return Object.assign(new Error(message), {
    code: "ERR_ACCESS_DENIED" as const,
    name: "A4AccessDeniedError",
  });
}

function isAccessDeniedError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ERR_ACCESS_DENIED";
}

function canonicalizeWithDepthSync(targetPath: string, depth: number): string {
  if (depth <= 0) {
    throw createAccessDeniedError(`Symlink resolution depth exceeded for "${targetPath}"`);
  }
  let current = NodePath.resolve(targetPath);
  const remainder: Array<string> = [];
  while (true) {
    try {
      const realAncestor = NodeFS.realpathSync(current);
      return remainder.length === 0
        ? realAncestor
        : NodePath.join(realAncestor, ...remainder.toReversed());
    } catch (error) {
      const errCode =
        error !== null && typeof error === "object" && "code" in error ? error.code : undefined;
      if (errCode === "ELOOP") {
        throw createAccessDeniedError(`Symlink loop detected for "${targetPath}"`);
      }
      // Dangling symlinks throw ENOENT on realpathSync; resolve readlinkSync so writes cannot escape via a dangling link.
      try {
        const linkStat = NodeFS.lstatSync(current);
        if (linkStat.isSymbolicLink()) {
          const linkTarget = NodeFS.readlinkSync(current);
          const resolvedTarget = NodePath.resolve(NodePath.dirname(current), linkTarget);
          const nextPath =
            remainder.length === 0
              ? resolvedTarget
              : NodePath.join(resolvedTarget, ...remainder.toReversed());
          return canonicalizeWithDepthSync(nextPath, depth - 1);
        }
      } catch (innerError) {
        if (isAccessDeniedError(innerError)) {
          throw innerError;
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

export function canonicalizeTargetPathSync(targetPath: string): string {
  return canonicalizeWithDepthSync(targetPath, 32);
}

export function isPathWithinRootsSync(
  targetPath: string,
  allowedRoots: ReadonlyArray<string>,
): boolean {
  if (allowedRoots.length === 0) {
    return false;
  }
  let canonicalTarget: string;
  try {
    canonicalTarget = canonicalizeTargetPathSync(targetPath);
  } catch {
    return false;
  }
  for (const rawRoot of allowedRoots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = canonicalizeTargetPathSync(rawRoot);
    } catch {
      continue;
    }
    if (canonicalTarget === canonicalRoot) {
      return true;
    }
    const prefix = canonicalRoot.endsWith(NodePath.sep)
      ? canonicalRoot
      : `${canonicalRoot}${NodePath.sep}`;
    if (canonicalTarget.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function driverMatchesGrant(targetDriver: string, activeDriver: string | undefined): boolean {
  return targetDriver === "*" || activeDriver === undefined || activeDriver === targetDriver;
}

export function resolveAllowedFsRoots(input: {
  readonly pluginDirectory: string;
  readonly pluginDataDir: string;
  readonly permissions: A4PluginPermissionsV2;
  readonly driver?: string;
  readonly profileDirectory?: string;
  readonly stateDir?: string;
  readonly homeDir?: string;
}): {
  readonly readRoots: ReadonlyArray<string>;
  readonly writeRoots: ReadonlyArray<string>;
} {
  const readSet = new Set<string>();
  const writeSet = new Set<string>();

  const addGrantPath = (rawPath: string, write: boolean) => {
    const canonical = canonicalizeTargetPathSync(rawPath);
    readSet.add(canonical);
    if (write) {
      writeSet.add(canonical);
    }
  };

  addGrantPath(input.pluginDirectory, false);
  addGrantPath(input.pluginDataDir, true);

  const profileDirectory =
    input.profileDirectory !== undefined && input.profileDirectory.trim().length > 0
      ? input.profileDirectory.trim()
      : undefined;
  const effectiveHome = input.homeDir ?? NodeOS.homedir();

  for (const grant of input.permissions.fs ?? []) {
    if (grant.scope === "pluginData" || grant.scope === "activeWorkspace") {
      continue;
    }
    if (grant.scope.startsWith("providerSessions:")) {
      const targetDriver = grant.scope.slice("providerSessions:".length);
      if (!driverMatchesGrant(targetDriver, input.driver)) {
        continue;
      }
      const isWrite = grant.access === "write";
      if (profileDirectory !== undefined) {
        if (targetDriver === "antigravity" || input.driver === "antigravity") {
          // Isolate Antigravity sessions strictly to conversations/ and brain/ so sibling credentials & pbtxt files stay unreachable.
          addGrantPath(
            NodePath.join(profileDirectory, "antigravity-acp", "conversations"),
            isWrite,
          );
          addGrantPath(NodePath.join(profileDirectory, "antigravity-acp", "brain"), isWrite);
        } else {
          addGrantPath(NodePath.join(profileDirectory, "conversations"), isWrite);
          addGrantPath(NodePath.join(profileDirectory, "sessions"), isWrite);
        }
      }
      if (
        (targetDriver === "antigravity" || targetDriver === "*") &&
        input.stateDir !== undefined &&
        input.stateDir.trim().length > 0
      ) {
        const agyProvidersRoot = NodePath.join(input.stateDir.trim(), "providers", "antigravity");
        try {
          for (const entry of NodeFS.readdirSync(agyProvidersRoot, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            addGrantPath(
              NodePath.join(agyProvidersRoot, entry.name, "antigravity-acp", "conversations"),
              isWrite,
            );
            addGrantPath(
              NodePath.join(agyProvidersRoot, entry.name, "antigravity-acp", "brain"),
              isWrite,
            );
          }
        } catch {
          // Directory may not exist yet on fresh stateDir.
        }
      }
      if (targetDriver === "claude" || targetDriver === "*") {
        const claudeProjects = NodePath.join(effectiveHome, ".claude", "projects");
        if (NodeFS.existsSync(claudeProjects)) {
          addGrantPath(claudeProjects, isWrite);
        }
      }
      if (targetDriver === "codex" || targetDriver === "*") {
        const codexSessions = NodePath.join(effectiveHome, ".codex", "sessions");
        if (NodeFS.existsSync(codexSessions)) {
          addGrantPath(codexSessions, isWrite);
        }
      }
    } else if (grant.scope.startsWith("providerConfig:")) {
      const targetDriver = grant.scope.slice("providerConfig:".length);
      if (profileDirectory === undefined || !driverMatchesGrant(targetDriver, input.driver)) {
        continue;
      }
      addGrantPath(profileDirectory, grant.access === "write");
    } else if (grant.scope === "customPath") {
      if (isForbiddenCustomPath(grant.path, effectiveHome)) {
        continue;
      }
      const expanded = expandCustomPath(grant.path, effectiveHome);
      const canonical = canonicalizeTargetPathSync(expanded);
      if (isForbiddenCustomPath(canonical, effectiveHome)) {
        continue;
      }
      readSet.add(canonical);
      if (grant.access === "write") {
        writeSet.add(canonical);
      }
    }
  }

  return {
    readRoots: [...readSet],
    writeRoots: [...writeSet],
  };
}

export function isSensitiveWorkspacePath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/").toLowerCase();
  const segments = normalized.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (segments.length === 0) {
    return false;
  }

  for (let index = 0; index < segments.length; index += 1) {
    const seg = segments[index]!;
    if (seg.includes("credentials")) {
      return true;
    }
    if (
      seg === ".git" &&
      index + 1 < segments.length &&
      (segments[index + 1] === "config" || segments[index + 1] === "credentials")
    ) {
      return true;
    }
  }

  const basename = segments[segments.length - 1]!;
  if (basename === ".env" || basename.startsWith(".env.")) {
    return true;
  }
  if (basename.endsWith(".pem") || basename.endsWith(".key") || basename.endsWith(".p12")) {
    return true;
  }
  if (basename === ".npmrc" || basename === ".pypirc") {
    return true;
  }

  return false;
}

function hasActiveWorkspacePermission(
  permissions: A4PluginPermissionsV2,
  requiredAccess: "read" | "write",
): boolean {
  for (const grant of permissions.fs ?? []) {
    if (grant.scope !== "activeWorkspace") {
      continue;
    }
    if (requiredAccess === "read" && (grant.access === "read" || grant.access === "write")) {
      return true;
    }
    if (requiredAccess === "write" && grant.access === "write") {
      return true;
    }
  }
  return false;
}

function resolveGuardedWorkspaceTargetSync(input: {
  readonly permissions: A4PluginPermissionsV2;
  readonly workspaceRoot: string | undefined;
  readonly relativePath: string;
  readonly requiredAccess: "read" | "write";
}): string {
  if (!hasActiveWorkspacePermission(input.permissions, input.requiredAccess)) {
    throw createAccessDeniedError(`Missing activeWorkspace "${input.requiredAccess}" permission`);
  }
  if (input.workspaceRoot === undefined || input.workspaceRoot.trim().length === 0) {
    throw createAccessDeniedError("Missing active workspaceRoot");
  }
  const trimmedRel = input.relativePath.trim();
  if (trimmedRel.length === 0 || input.relativePath.includes("\0")) {
    throw createAccessDeniedError("Invalid workspace relativePath");
  }
  if (
    NodePath.isAbsolute(input.relativePath) ||
    input.relativePath.startsWith("/") ||
    input.relativePath.startsWith("\\")
  ) {
    throw createAccessDeniedError(`Workspace path must be relative: "${input.relativePath}"`);
  }

  const rawSegments = input.relativePath.replaceAll("\\", "/").split("/");
  if (rawSegments.includes("..")) {
    throw createAccessDeniedError(`Workspace path traversal denied: "${input.relativePath}"`);
  }

  let rootStat: NodeFS.Stats;
  try {
    rootStat = NodeFS.statSync(input.workspaceRoot);
  } catch {
    throw createAccessDeniedError("Workspace root does not exist");
  }
  if (!rootStat.isDirectory()) {
    throw createAccessDeniedError("Workspace root is not a directory");
  }

  const resolvedRoot = NodePath.resolve(input.workspaceRoot);
  const candidatePath = NodePath.resolve(resolvedRoot, input.relativePath);
  const syntacticRel = NodePath.relative(resolvedRoot, candidatePath);
  if (
    syntacticRel.length === 0 ||
    syntacticRel === "." ||
    syntacticRel.startsWith("..") ||
    NodePath.isAbsolute(syntacticRel)
  ) {
    throw createAccessDeniedError(`Workspace path escapes root: "${input.relativePath}"`);
  }

  if (isSensitiveWorkspacePath(input.relativePath) || isSensitiveWorkspacePath(syntacticRel)) {
    throw createAccessDeniedError(
      `Access to sensitive workspace path denied: "${input.relativePath}"`,
    );
  }

  const canonicalRoot = canonicalizeTargetPathSync(resolvedRoot);
  const canonicalTarget = canonicalizeTargetPathSync(candidatePath);
  if (
    canonicalTarget === canonicalRoot ||
    !isPathWithinRootsSync(canonicalTarget, [canonicalRoot])
  ) {
    throw createAccessDeniedError(`Workspace symlink escape denied: "${input.relativePath}"`);
  }

  const canonicalRel = NodePath.relative(canonicalRoot, canonicalTarget);
  if (isSensitiveWorkspacePath(canonicalRel)) {
    throw createAccessDeniedError(
      `Access to sensitive workspace target denied: "${input.relativePath}"`,
    );
  }

  return canonicalTarget;
}

export async function executeGuardedWorkspaceRead(input: {
  readonly permissions: A4PluginPermissionsV2;
  readonly workspaceRoot: string | undefined;
  readonly relativePath: string;
}): Promise<string> {
  const targetPath = resolveGuardedWorkspaceTargetSync({
    permissions: input.permissions,
    workspaceRoot: input.workspaceRoot,
    relativePath: input.relativePath,
    requiredAccess: "read",
  });
  return await NodeFSP.readFile(targetPath, "utf8");
}

export async function executeGuardedWorkspaceWrite(input: {
  readonly permissions: A4PluginPermissionsV2;
  readonly workspaceRoot: string | undefined;
  readonly relativePath: string;
  readonly content: string;
}): Promise<void> {
  const targetPath = resolveGuardedWorkspaceTargetSync({
    permissions: input.permissions,
    workspaceRoot: input.workspaceRoot,
    relativePath: input.relativePath,
    requiredAccess: "write",
  });
  await NodeFSP.mkdir(NodePath.dirname(targetPath), { recursive: true });
  await NodeFSP.writeFile(targetPath, input.content, "utf8");
}

export function isHostnameAllowed(hostname: string, allowlist: ReadonlyArray<string>): boolean {
  const normalizedHost = hostname.trim().toLowerCase();
  if (normalizedHost.length === 0 || normalizedHost.endsWith(".")) {
    return false;
  }
  for (const rawPattern of allowlist) {
    const pattern = rawPattern.trim().toLowerCase();
    if (pattern.length === 0) {
      continue;
    }
    if (pattern.startsWith("*.")) {
      const baseDomain = pattern.slice(2);
      if (
        baseDomain.length > 0 &&
        normalizedHost.length > baseDomain.length + 1 &&
        normalizedHost.endsWith(`.${baseDomain}`)
      ) {
        return true;
      }
    } else if (normalizedHost === pattern) {
      return true;
    }
  }
  return false;
}

function assertUrlAllowed(rawUrl: string, allowlist: ReadonlyArray<string>): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw createAccessDeniedError(`Invalid fetch URL: "${rawUrl}"`);
  }

  const protocol = parsed.protocol.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();

  if (protocol === "https:") {
    if (!isHostnameAllowed(hostname, allowlist)) {
      throw createAccessDeniedError(`Fetch to hostname "${hostname}" is not in network allowlist`);
    }
    return parsed;
  }

  if (protocol === "http:") {
    const isExplicitLoopback =
      (hostname === "localhost" || hostname === "127.0.0.1") &&
      allowlist.some((entry) => entry.trim().toLowerCase() === hostname);
    if (!isExplicitLoopback) {
      throw createAccessDeniedError(
        `Insecure HTTP fetch denied for "${hostname}"; only https: or explicitly allowlisted localhost/127.0.0.1 is permitted`,
      );
    }
    return parsed;
  }

  throw createAccessDeniedError(`Unsupported fetch protocol "${protocol}"`);
}

const REDIRECT_STATUS_CODES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const MAX_FETCH_REDIRECTS = 5;

export async function executeGuardedFetch(input: {
  readonly permissions: A4PluginPermissionsV2;
  readonly url: string;
  readonly init?: A4FetchInit;
  readonly fetchImpl?: typeof globalThis.fetch;
}): Promise<A4FetchResponse> {
  const allowlist = input.permissions.network ?? [];
  const fetchFn = input.fetchImpl ?? globalThis.fetch;

  let currentUrl = input.url;
  let currentMethod = input.init?.method ?? "GET";
  let currentBody = input.init?.body;

  for (let hop = 0; hop <= MAX_FETCH_REDIRECTS; hop += 1) {
    const parsedUrl = assertUrlAllowed(currentUrl, allowlist);
    const requestInit: RequestInit = {
      method: currentMethod,
      redirect: "manual",
      ...(input.init?.headers === undefined ? {} : { headers: input.init.headers }),
      ...(currentBody === undefined ? {} : { body: currentBody }),
      ...(input.init?.timeoutMs !== undefined && input.init.timeoutMs > 0
        ? { signal: AbortSignal.timeout(input.init.timeoutMs) }
        : {}),
    };

    const response = await fetchFn(currentUrl, requestInit);
    const locationHeader = response.headers.get("location");
    if (REDIRECT_STATUS_CODES.has(response.status) && locationHeader !== null) {
      if (hop === MAX_FETCH_REDIRECTS) {
        throw createAccessDeniedError("Fetch exceeded maximum redirect hops");
      }
      const nextUrl = new URL(locationHeader, parsedUrl).toString();
      assertUrlAllowed(nextUrl, allowlist);
      currentUrl = nextUrl;
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === "POST")
      ) {
        currentMethod = "GET";
        currentBody = undefined;
      }
      continue;
    }

    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const text = await response.text();
    return {
      status: response.status,
      ok: response.ok,
      headers,
      text,
    };
  }

  throw createAccessDeniedError("Fetch redirect loop terminated");
}
