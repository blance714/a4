// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  FORBIDDEN_CUSTOM_PATHS,
  SUPPORTED_A4_CAPABILITIES,
  classifyPermissionRisk,
  hasPermissionEscalation,
  parseA4PluginManifest,
  resolveActivePluginDirectory,
  satisfiesCapabilityRange,
} from "./Manifest.ts";
import {
  canonicalizeTargetPathSync,
  executeGuardedFetch,
  executeGuardedWorkspaceRead,
  executeGuardedWorkspaceWrite,
  isHostnameAllowed,
  isPathWithinRootsSync,
  isSensitiveWorkspacePath,
  resolveAllowedFsRoots,
} from "./PermissionGuard.ts";

const tempDirs: Array<string> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

describe("A4 Manifest v2 & Adapter Bridge", () => {
  it("exposes all 17 supported capabilities at 1.0.0 and evaluates SemVer ranges without dependencies", () => {
    expect(Object.keys(SUPPORTED_A4_CAPABILITIES).toSorted()).toEqual([
      "events.orchestration",
      "harness.acp.instructions",
      "harness.instructions",
      "harness.mcp.exposure",
      "harness.session.defaults",
      "mcp.catalog.presentation",
      "mcp.catalog.visibility",
      "mcp.operations.invoke",
      "mcp.results.observe",
      "mcp.results.transform",
      "mcp.tools.deferred",
      "mcp.tools.register",
      "orchestration.thread.read",
      "provider.beforeSpawn",
      "provider.fork.head",
      "provider.rewind.byTimestamp",
      "ui.panel",
    ]);

    expect(satisfiesCapabilityRange("1.0.0", "*")).toBe(true);
    expect(satisfiesCapabilityRange("1.2.3", "^1")).toBe(true);
    expect(satisfiesCapabilityRange("1.2.3", "^1.2")).toBe(true);
    expect(satisfiesCapabilityRange("1.2.3", "^1.2.3")).toBe(true);
    expect(satisfiesCapabilityRange("1.2.2", "^1.2.3")).toBe(false);
    expect(satisfiesCapabilityRange("2.0.0", "^1.0.0")).toBe(false);

    expect(satisfiesCapabilityRange("0.2.5", "^0.2")).toBe(true);
    expect(satisfiesCapabilityRange("0.2.5", "^0.2.3")).toBe(true);
    expect(satisfiesCapabilityRange("0.3.0", "^0.2.0")).toBe(false);

    expect(satisfiesCapabilityRange("1.2.9", "~1.2")).toBe(true);
    expect(satisfiesCapabilityRange("1.2.9", "~1.2.3")).toBe(true);
    expect(satisfiesCapabilityRange("1.3.0", "~1.2.0")).toBe(false);

    expect(satisfiesCapabilityRange("1.0.0", ">=1.0")).toBe(true);
    expect(satisfiesCapabilityRange("2.1.0", ">=1.2.3")).toBe(true);
    expect(satisfiesCapabilityRange("1.2.2", ">=1.2.3")).toBe(false);

    expect(satisfiesCapabilityRange("1.0.0", "1.0.0")).toBe(true);
    expect(satisfiesCapabilityRange("1.0.1", "1.0.0")).toBe(false);

    for (const malformed of ["", "v1.0.0", "<2.0.0", "1.0", "^1.2.3.4", "^01.0.0", "latest"]) {
      expect(satisfiesCapabilityRange("1.0.0", malformed)).toBe(false);
    }
  });

  it("parses valid v2 manifests and rejects incompatible capability ranges or invalid hostnames", async () => {
    const fakeHome = await makeTempDir("a4-home-");
    const parsed = parseA4PluginManifest(
      {
        schema: 1,
        id: "agy-rewind-v2",
        name: "AGY Rewind",
        version: "2.0.0",
        description: "Native Antigravity rewind",
        author: "T3",
        homepage: "https://t3.codes",
        entry: "./dist/index.mjs",
        capabilities: {
          "provider.rewind.byTimestamp": "^1.0",
          "harness.acp.instructions": "~1.0.0",
        },
        permissions: {
          fs: [
            { scope: "pluginData", access: "write" },
            { scope: "providerSessions:antigravity", access: "write" },
            {
              scope: "customPath",
              path: "~/shared-plugin-cache",
              access: "read",
              reason: "Read shared local cache",
            },
          ],
          network: ["api.github.com", "*.t3.codes", "localhost"],
        },
        configSchema: { type: "object" },
      },
      { homeDir: fakeHome },
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.manifest.schema).toBe(1);
    expect(parsed.manifest.legacyApiVersion).toBeUndefined();
    expect(parsed.manifest.permissions.subprocess).toEqual([]);
    expect(parsed.manifest.permissions.secrets).toEqual([]);
    expect(parsed.manifest.permissions.network).toEqual([
      "api.github.com",
      "*.t3.codes",
      "localhost",
    ]);

    expect(
      parseA4PluginManifest({
        schema: 1,
        id: "too-new",
        name: "Too New",
        version: "1.0.0",
        entry: "./index.mjs",
        capabilities: { "provider.rewind.byTimestamp": "^2.0.0" },
      }).ok,
    ).toBe(false);

    expect(
      parseA4PluginManifest({
        schema: 1,
        id: "unknown-cap",
        name: "Unknown Cap",
        version: "1.0.0",
        entry: "./index.mjs",
        capabilities: { "provider.nonexistent": "^1.0.0" },
      }).ok,
    ).toBe(false);

    for (const badHost of [
      "https://api.github.com",
      "api.github.com/v1",
      "API.github.com",
      "*",
      "*.com",
    ]) {
      expect(
        parseA4PluginManifest({
          schema: 1,
          id: "bad-net",
          name: "Bad Net",
          version: "1.0.0",
          entry: "./index.mjs",
          capabilities: {},
          permissions: { network: [badHost] },
        }).ok,
      ).toBe(false);
    }
  });

  it("bridges legacy v1 manifests (with or without apiVersion: 1) into v2 manifests", () => {
    const bridged = parseA4PluginManifest({
      apiVersion: 1,
      id: "antigravity-native-rewind",
      name: "Antigravity Native Rewind",
      version: "0.1.0",
      entry: "index.mjs",
      hooks: [
        "provider.rollback",
        "provider.fork",
        "process.beforeSpawn",
        "mcp.tools",
        "events.subscribe",
      ],
      permissions: {
        fs: ["~/.t3/userdata/providers/antigravity"],
        network: false,
      },
    });

    expect(bridged.ok).toBe(true);
    if (!bridged.ok) return;
    expect(bridged.manifest).toEqual({
      schema: 1,
      id: "antigravity-native-rewind",
      name: "Antigravity Native Rewind",
      version: "0.1.0",
      entry: "index.mjs",
      capabilities: {
        "provider.rewind.byTimestamp": "^1.0",
        "provider.fork.head": "^1.0",
        "provider.beforeSpawn": "^1.0",
        "mcp.tools.deferred": "^1.0",
        "events.orchestration": "^1.0",
      },
      permissions: {
        fs: [{ scope: "providerSessions:antigravity", access: "write" }],
        network: [],
        subprocess: [],
        secrets: [],
      },
      legacyApiVersion: 1,
    });

    const implicitV1 = parseA4PluginManifest({
      id: "implicit-v1",
      name: "Implicit V1",
      version: "0.1.0",
      entry: "index.mjs",
      hooks: ["provider.fork"],
      permissions: { fs: ["antigravity"] },
    });
    expect(implicitV1.ok).toBe(true);
    if (!implicitV1.ok) return;
    expect(implicitV1.manifest.legacyApiVersion).toBe(1);
    expect(implicitV1.manifest.capabilities).toEqual({ "provider.fork.head": "^1.0" });
    expect(implicitV1.manifest.permissions.fs).toEqual([
      { scope: "providerSessions:antigravity", access: "write" },
    ]);
  });

  it("rejects forbidden custom paths including /, ~, resolved homeDir, and credential directories", async () => {
    const fakeHome = await makeTempDir("a4-forbidden-home-");
    expect(FORBIDDEN_CUSTOM_PATHS).toEqual(
      expect.arrayContaining(["/", "~", "~/.ssh", "~/.aws", "~/.gnupg", "/etc", "/System"]),
    );

    const forbiddenCandidates = [
      "/",
      "~",
      "~/",
      fakeHome,
      "~/.ssh",
      "~/.ssh/id_ed25519",
      NodePath.join(fakeHome, ".ssh", "authorized_keys"),
      "~/.aws",
      "~/.aws/credentials",
      "~/.gnupg",
      "~/.gnupg/private-keys-v1.d",
      "~/.config/gcloud",
      "~/.config/gcloud/credentials.db",
      "~/.kube",
      "~/.kube/config",
      "/etc",
      "/etc/passwd",
      "/private/etc/hosts",
      "/System/Library",
      "/Users/someone/.ssh/config",
    ];

    for (const badPath of forbiddenCandidates) {
      const result = parseA4PluginManifest(
        {
          schema: 1,
          id: "bad-custom-path",
          name: "Bad Custom Path",
          version: "1.0.0",
          entry: "./index.mjs",
          capabilities: {},
          permissions: {
            fs: [
              {
                scope: "customPath",
                path: badPath,
                access: "read",
                reason: "Attempt forbidden access",
              },
            ],
          },
        },
        { homeDir: fakeHome },
      );
      expect(result.ok, `Expected "${badPath}" to be rejected`).toBe(false);
    }
  });

  it("classifies L0..L3 permission risk levels and detects permission escalations on upgrade", () => {
    expect(classifyPermissionRisk({})).toBe("L0");
    expect(classifyPermissionRisk({ fs: [{ scope: "pluginData", access: "write" }] })).toBe("L0");
    expect(
      classifyPermissionRisk({
        fs: [{ scope: "providerSessions:antigravity", access: "write" }],
      }),
    ).toBe("L1");
    expect(
      classifyPermissionRisk({
        fs: [{ scope: "activeWorkspace", access: "read" }],
      }),
    ).toBe("L2");
    expect(classifyPermissionRisk({ network: ["api.github.com"] })).toBe("L2");
    expect(
      classifyPermissionRisk({
        fs: [{ scope: "providerConfig:antigravity", access: "read" }],
      }),
    ).toBe("L3");
    expect(
      classifyPermissionRisk({
        fs: [{ scope: "customPath", path: "/tmp/cache", access: "read", reason: "cache" }],
      }),
    ).toBe("L3");
    expect(classifyPermissionRisk({ subprocess: ["git"] })).toBe("L3");
    expect(classifyPermissionRisk({ secrets: ["GITHUB_TOKEN"] })).toBe("L3");

    const approved = {
      fs: [
        { scope: "providerSessions:antigravity", access: "read" } as const,
        {
          scope: "customPath",
          path: "/tmp/shared",
          access: "write",
          reason: "shared",
        } as const,
      ],
      network: ["*.github.com"],
      subprocess: ["git"],
      secrets: ["TOKEN_A"],
    };

    expect(hasPermissionEscalation(approved, approved)).toBe(false);
    expect(
      hasPermissionEscalation(approved, {
        fs: [
          { scope: "providerSessions:antigravity", access: "read" },
          { scope: "customPath", path: "/tmp/shared", access: "read", reason: "narrowed" },
        ],
        network: ["api.github.com"],
      }),
    ).toBe(false);

    expect(
      hasPermissionEscalation(approved, {
        ...approved,
        fs: [{ scope: "providerSessions:antigravity", access: "write" }],
      }),
    ).toBe(true);
    expect(
      hasPermissionEscalation(approved, {
        ...approved,
        fs: [
          ...approved.fs,
          { scope: "customPath", path: "/tmp/other", access: "read", reason: "new path" },
        ],
      }),
    ).toBe(true);
    expect(
      hasPermissionEscalation(approved, {
        ...approved,
        network: ["github.com"],
      }),
    ).toBe(true);
    expect(
      hasPermissionEscalation(approved, {
        ...approved,
        subprocess: ["git", "curl"],
      }),
    ).toBe(true);
    expect(
      hasPermissionEscalation(approved, {
        ...approved,
        secrets: ["TOKEN_A", "TOKEN_B"],
      }),
    ).toBe(true);
  });

  it("resolves active plugin directories via active.json managed version, link mode, and legacy fallback", async () => {
    const root = await makeTempDir("a4-slots-");

    const managedSlot = NodePath.join(root, "managed-plugin");
    const v120Dir = NodePath.join(managedSlot, "versions", "1.2.0");
    await NodeFSP.mkdir(v120Dir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(managedSlot, "active.json"),
      JSON.stringify({ version: "1.2.0", sha256: "abc123", mode: "managed" }),
    );
    expect(await resolveActivePluginDirectory(managedSlot)).toEqual({
      directory: v120Dir,
      pointer: { version: "1.2.0", sha256: "abc123", mode: "managed" },
    });

    const traversalSlot = NodePath.join(root, "traversal-slot");
    await NodeFSP.mkdir(NodePath.join(traversalSlot, "versions"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(traversalSlot, "active.json"),
      JSON.stringify({ version: "../../managed-plugin" }),
    );
    expect(await resolveActivePluginDirectory(traversalSlot)).toBeUndefined();

    const linkedTarget = NodePath.join(root, "local-dev-source");
    await NodeFSP.mkdir(linkedTarget, { recursive: true });
    const linkSlot = NodePath.join(root, "linked-plugin");
    await NodeFSP.mkdir(linkSlot, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(linkSlot, "active.json"),
      JSON.stringify({ version: "0.0.0-dev", mode: "link", linkPath: linkedTarget }),
    );
    expect(await resolveActivePluginDirectory(linkSlot)).toEqual({
      directory: linkedTarget,
      pointer: { version: "0.0.0-dev", mode: "link", linkPath: linkedTarget },
    });

    const legacySlot = NodePath.join(root, "legacy-plugin");
    await NodeFSP.mkdir(legacySlot, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(legacySlot, "manifest.json"), "{}");
    expect(await resolveActivePluginDirectory(legacySlot)).toEqual({
      directory: legacySlot,
    });
  });
});

describe("A4 PermissionGuard", () => {
  it("isolates Antigravity providerSessions strictly to conversations/ and brain/ away from sibling credentials", async () => {
    const baseDir = await makeTempDir("a4-agy-isolation-");
    const pluginDir = NodePath.join(baseDir, "plugin");
    const pluginDataDir = NodePath.join(baseDir, "plugin-data");
    const profileDir = NodePath.join(baseDir, "agy-profile");
    const acpDir = NodePath.join(profileDir, "antigravity-acp");
    const conversationsDir = NodePath.join(acpDir, "conversations");
    const brainDir = NodePath.join(acpDir, "brain");
    const configDir = NodePath.join(acpDir, "config");

    await Promise.all([
      NodeFSP.mkdir(pluginDir, { recursive: true }),
      NodeFSP.mkdir(pluginDataDir, { recursive: true }),
      NodeFSP.mkdir(conversationsDir, { recursive: true }),
      NodeFSP.mkdir(brainDir, { recursive: true }),
      NodeFSP.mkdir(configDir, { recursive: true }),
    ]);

    const roots = resolveAllowedFsRoots({
      pluginDirectory: pluginDir,
      pluginDataDir,
      driver: "antigravity",
      profileDirectory: profileDir,
      permissions: {
        fs: [
          { scope: "providerSessions:antigravity", access: "write" },
          { scope: "activeWorkspace", access: "write" },
        ],
      },
    });

    expect(
      isPathWithinRootsSync(NodePath.join(conversationsDir, "sess-1.pb"), roots.writeRoots),
    ).toBe(true);
    expect(
      isPathWithinRootsSync(
        NodePath.join(brainDir, "sess-1", ".system_generated", "logs", "transcript.jsonl"),
        roots.writeRoots,
      ),
    ).toBe(true);
    expect(isPathWithinRootsSync(NodePath.join(pluginDir, "index.mjs"), roots.readRoots)).toBe(
      true,
    );
    expect(isPathWithinRootsSync(NodePath.join(pluginDir, "index.mjs"), roots.writeRoots)).toBe(
      false,
    );
    expect(isPathWithinRootsSync(NodePath.join(pluginDataDir, "state.db"), roots.writeRoots)).toBe(
      true,
    );

    for (const forbiddenSibling of [
      profileDir,
      acpDir,
      NodePath.join(acpDir, "jetski_state.pbtxt"),
      NodePath.join(acpDir, "mcp_oauth_tokens.json"),
      NodePath.join(acpDir, "t3-runtime-modes.json"),
      NodePath.join(configDir, "settings.json"),
      NodePath.join(profileDir, "mcp_oauth_tokens.json"),
    ]) {
      expect(isPathWithinRootsSync(forbiddenSibling, roots.readRoots)).toBe(false);
      expect(isPathWithinRootsSync(forbiddenSibling, roots.writeRoots)).toBe(false);
    }
  });

  it("defeats live and dangling symlink escapes and resolves macOS /tmp aliases cleanly", async () => {
    const baseDir = await makeTempDir("a4-symlink-guard-");
    const allowedDir = NodePath.join(baseDir, "allowed");
    const outsideDir = NodePath.join(baseDir, "outside");
    await NodeFSP.mkdir(allowedDir, { recursive: true });
    await NodeFSP.mkdir(outsideDir, { recursive: true });

    const outsideSecret = NodePath.join(outsideDir, "secret.sqlite");
    await NodeFSP.writeFile(outsideSecret, "secret");

    const liveEscapeLink = NodePath.join(allowedDir, "live-escape.sqlite");
    await NodeFSP.symlink(outsideSecret, liveEscapeLink);

    const danglingEscapeLink = NodePath.join(allowedDir, "dangling-escape.sqlite");
    await NodeFSP.symlink(NodePath.join(outsideDir, "not-created-yet.sqlite"), danglingEscapeLink);

    const dirEscapeLink = NodePath.join(allowedDir, "dir-link");
    await NodeFSP.symlink(outsideDir, dirEscapeLink);

    const canonicalAllowed = canonicalizeTargetPathSync(allowedDir);
    expect(isPathWithinRootsSync(NodePath.join(allowedDir, "new-child.db"), [allowedDir])).toBe(
      true,
    );
    expect(
      isPathWithinRootsSync(NodePath.join(canonicalAllowed, "nested", "new.db"), [allowedDir]),
    ).toBe(true);

    expect(isPathWithinRootsSync(liveEscapeLink, [allowedDir])).toBe(false);
    expect(isPathWithinRootsSync(danglingEscapeLink, [allowedDir])).toBe(false);
    expect(isPathWithinRootsSync(NodePath.join(dirEscapeLink, "future.db"), [allowedDir])).toBe(
      false,
    );
  });

  it("enforces activeWorkspace grants, blocks .env and credential files, and rejects traversal/symlink escapes", async () => {
    const baseDir = await makeTempDir("a4-workspace-guard-");
    const workspaceRoot = NodePath.join(baseDir, "workspace");
    const outsideDir = NodePath.join(baseDir, "outside");
    await NodeFSP.mkdir(NodePath.join(workspaceRoot, "src"), { recursive: true });
    await NodeFSP.mkdir(outsideDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(workspaceRoot, "src", "hello.txt"), "hello world");
    await NodeFSP.writeFile(NodePath.join(workspaceRoot, ".env"), "SECRET=1");
    await NodeFSP.writeFile(NodePath.join(outsideDir, "escaped.txt"), "outside");
    await NodeFSP.symlink(
      NodePath.join(outsideDir, "escaped.txt"),
      NodePath.join(workspaceRoot, "src", "outside-link.txt"),
    );
    await NodeFSP.symlink(
      NodePath.join(workspaceRoot, ".env"),
      NodePath.join(workspaceRoot, "src", "env-alias.txt"),
    );

    for (const sensitive of [
      ".env",
      ".env.local",
      "apps/web/.ENV.production",
      "certs/tls.pem",
      "keys/id.key",
      "bundle.p12",
      "config/service-credentials.json",
      ".npmrc",
      ".pypirc",
      ".git/config",
      ".git/credentials",
    ]) {
      expect(isSensitiveWorkspacePath(sensitive)).toBe(true);
    }
    expect(isSensitiveWorkspacePath("src/env.ts")).toBe(false);
    expect(isSensitiveWorkspacePath("src/monkey.ts")).toBe(false);

    const readPerms = { fs: [{ scope: "activeWorkspace", access: "read" } as const] };
    const writePerms = { fs: [{ scope: "activeWorkspace", access: "write" } as const] };

    expect(
      await executeGuardedWorkspaceRead({
        permissions: readPerms,
        workspaceRoot,
        relativePath: "src/hello.txt",
      }),
    ).toBe("hello world");

    await expect(
      executeGuardedWorkspaceWrite({
        permissions: readPerms,
        workspaceRoot,
        relativePath: "src/out.txt",
        content: "nope",
      }),
    ).rejects.toMatchObject({ code: "ERR_ACCESS_DENIED" });

    await executeGuardedWorkspaceWrite({
      permissions: writePerms,
      workspaceRoot,
      relativePath: "src/out.txt",
      content: "written",
    });
    expect(await NodeFSP.readFile(NodePath.join(workspaceRoot, "src", "out.txt"), "utf8")).toBe(
      "written",
    );

    for (const blockedPath of [
      ".env",
      ".env.production",
      "../outside/escaped.txt",
      "/etc/passwd",
      "src/outside-link.txt",
      "src/env-alias.txt",
      ".git/config",
    ]) {
      await expect(
        executeGuardedWorkspaceRead({
          permissions: writePerms,
          workspaceRoot,
          relativePath: blockedPath,
        }),
      ).rejects.toMatchObject({ code: "ERR_ACCESS_DENIED" });
    }

    await expect(
      executeGuardedWorkspaceRead({
        permissions: writePerms,
        workspaceRoot: undefined,
        relativePath: "src/hello.txt",
      }),
    ).rejects.toMatchObject({ code: "ERR_ACCESS_DENIED" });
  });

  it("enforces HTTPS and domain/wildcard allowlists in executeGuardedFetch", async () => {
    expect(isHostnameAllowed("api.github.com", ["api.github.com"])).toBe(true);
    expect(isHostnameAllowed("uploads.github.com", ["*.github.com"])).toBe(true);
    expect(isHostnameAllowed("github.com", ["*.github.com"])).toBe(false);
    expect(isHostnameAllowed("evilgithub.com", ["*.github.com"])).toBe(false);

    const mockFetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      if (urlStr === "https://api.github.com/redirect-evil") {
        return new Response("", {
          status: 302,
          headers: { location: "https://evil.example.com/steal" },
        });
      }
      return new Response(JSON.stringify({ url: urlStr }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const permissions = { network: ["api.github.com", "*.t3.codes", "127.0.0.1"] };

    const okHttps = await executeGuardedFetch({
      permissions,
      url: "https://api.github.com/repos/ping",
      fetchImpl: mockFetch,
    });
    expect(okHttps.status).toBe(200);
    expect(okHttps.ok).toBe(true);
    expect(okHttps.headers["content-type"]).toBe("application/json");
    expect(okHttps.text).toContain("https://api.github.com/repos/ping");

    const okWildcard = await executeGuardedFetch({
      permissions,
      url: "https://telemetry.t3.codes/v1/ping",
      fetchImpl: mockFetch,
    });
    expect(okWildcard.ok).toBe(true);

    const okLoopbackHttp = await executeGuardedFetch({
      permissions,
      url: "http://127.0.0.1:8787/health",
      fetchImpl: mockFetch,
    });
    expect(okLoopbackHttp.ok).toBe(true);

    for (const deniedUrl of [
      "http://api.github.com/repos/ping",
      "http://localhost:3000/not-in-allowlist",
      "https://t3.codes/root-not-wildcard",
      "https://evil.example.com/exfil",
      "file:///etc/passwd",
      "https://api.github.com/redirect-evil",
    ]) {
      await expect(
        executeGuardedFetch({
          permissions,
          url: deniedUrl,
          fetchImpl: mockFetch,
        }),
      ).rejects.toMatchObject({ code: "ERR_ACCESS_DENIED" });
    }
  });
});
