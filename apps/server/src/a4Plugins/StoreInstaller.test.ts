// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createA4StoreInstaller,
  DEFAULT_A4_MARKETPLACE_CATALOG,
  MAX_ARCHIVE_ENTRIES,
  MAX_INSPECT_FOLDER_ENTRIES,
  parseTarGzArchive,
} from "./StoreInstaller.ts";

const tempDirs: Array<string> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  }
});

interface TarInputEntry {
  readonly name: string;
  readonly typeflag?: "0" | "2" | "5";
  readonly content?: string | Buffer;
  readonly linkname?: string;
}

function createTarGzBuffer(entries: ReadonlyArray<TarInputEntry>): Buffer {
  const blocks: Array<Buffer> = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const body =
      entry.typeflag === "5" || entry.typeflag === "2"
        ? Buffer.alloc(0)
        : Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content ?? "", "utf8");
    const typeflag = entry.typeflag ?? "0";

    header.write(entry.name, 0, Math.min(entry.name.length, 100), "utf8");
    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${body.byteLength.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write("00000000000\0", 136, "ascii");
    header.write("        ", 148, "ascii");
    header.write(typeflag, 156, "ascii");
    if (entry.linkname) {
      header.write(entry.linkname, 157, Math.min(entry.linkname.length, 100), "utf8");
    }
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");

    let checksum = 0;
    for (let i = 0; i < 512; i += 1) {
      checksum += header[i]!;
    }
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
    blocks.push(header);

    if (body.byteLength > 0) {
      blocks.push(body);
      const remainder = body.byteLength % 512;
      if (remainder !== 0) {
        blocks.push(Buffer.alloc(512 - remainder, 0));
      }
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return NodeZlib.gzipSync(Buffer.concat(blocks));
}

async function writeSamplePlugin(
  dir: string,
  manifest: Record<string, unknown>,
  entryCode = "export default { setup() {} };\n",
): Promise<void> {
  await NodeFSP.mkdir(dir, { recursive: true });
  await NodeFSP.writeFile(
    NodePath.join(dir, "manifest.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  await NodeFSP.writeFile(NodePath.join(dir, "index.mjs"), entryCode, "utf8");
}

describe("A4 StoreInstaller", () => {
  it("exposes starter catalog with local repo sources and caches remote registry.json with ETag", async () => {
    const a4RootDir = await makeTempDir("a4-store-catalog-");
    let fetchCount = 0;
    let lastIfNoneMatch: string | null = null;

    const fakeFetch: typeof globalThis.fetch = async (_input, init) => {
      fetchCount += 1;
      const headers = new Headers(init?.headers);
      lastIfNoneMatch = headers.get("if-none-match");
      if (lastIfNoneMatch === '"etag-v1"') {
        return new Response(null, { status: 304 });
      }
      return new Response(
        JSON.stringify({
          plugins: [
            {
              id: "community-helper",
              name: "Community Helper",
              version: "1.2.3",
              description: "Community plugin from remote registry",
              author: "Community Dev",
              capabilities: { "harness.acp.instructions": "^1.0" },
              permissions: { fs: [], network: ["api.example.com"], subprocess: [], secrets: [] },
              downloadUrl: "https://registry.example.com/community-helper-1.2.3.tar.gz",
            },
          ],
        }),
        {
          status: 200,
          headers: { etag: '"etag-v1"', "content-type": "application/json" },
        },
      );
    };

    const installer = createA4StoreInstaller({
      a4RootDir,
      registryUrl: "https://registry.example.com/registry.json",
      fetchImpl: fakeFetch,
    });

    const firstCatalog = await installer.getMarketplaceCatalog();
    expect(DEFAULT_A4_MARKETPLACE_CATALOG.map((item) => item.id)).toEqual(
      expect.arrayContaining([
        "antigravity-native-rewind",
        "antigravity-native-fork",
        "a4-token-diet",
      ]),
    );
    const rewindEntry = firstCatalog.find((item) => item.id === "antigravity-native-rewind");
    expect(rewindEntry?.localSourcePath).toContain("antigravity-native-rewind");
    const communityEntry = firstCatalog.find((item) => item.id === "community-helper");
    expect(communityEntry?.version).toBe("1.2.3");
    expect(communityEntry?.riskLevel).toBe("L2");

    // Second call uses ETag and succeeds on 304 without losing cached entries.
    const secondCatalog = await installer.getMarketplaceCatalog();
    expect(fetchCount).toBe(2);
    expect(lastIfNoneMatch).toBe('"etag-v1"');
    expect(secondCatalog.some((item) => item.id === "community-helper")).toBe(true);
  });

  it("installs from .tar.gz archive, enforces SHA-256, and rejects traversal/symlinks/limits", async () => {
    const a4RootDir = await makeTempDir("a4-store-archive-");
    const installer = createA4StoreInstaller({ a4RootDir });

    const validArchive = createTarGzBuffer([
      { name: "pkg/", typeflag: "5" },
      {
        name: "pkg/manifest.json",
        content: JSON.stringify({
          schema: 1,
          id: "archive-demo",
          name: "Archive Demo",
          version: "1.0.0",
          entry: "./index.mjs",
          capabilities: { "harness.acp.instructions": "^1.0" },
          permissions: { fs: [], network: [], subprocess: [], secrets: [] },
        }),
      },
      { name: "pkg/index.mjs", content: "export default { setup() {} };\n" },
    ]);
    const validSha = NodeCrypto.createHash("sha256").update(validArchive).digest("hex");

    await expect(
      installer.installFromArchiveBuffer(validArchive, { expectedSha256: "deadbeef" }),
    ).rejects.toThrow(/SHA-256 mismatch/);

    const installed = await installer.installFromArchiveBuffer(validArchive, {
      expectedSha256: validSha,
      approvePermissions: true,
    });
    expect(installed.status).toBe("installed");
    if (installed.status === "installed") {
      expect(installed.pluginId).toBe("archive-demo");
      expect(installed.version).toBe("1.0.0");
      expect(installed.sha256).toBe(validSha);
    }

    const activeJson = JSON.parse(
      await NodeFSP.readFile(
        NodePath.join(a4RootDir, "plugins", "archive-demo", "active.json"),
        "utf8",
      ),
    );
    expect(activeJson).toEqual({
      version: "1.0.0",
      sha256: validSha,
      mode: "managed",
    });

    // Reject path traversal
    const traversalArchive = createTarGzBuffer([{ name: "../escape.txt", content: "bad" }]);
    expect(() => parseTarGzArchive(traversalArchive)).toThrow(/escapes target root/);

    // Reject symlink entries
    const symlinkArchive = createTarGzBuffer([
      { name: "evil-link", typeflag: "2", linkname: "/etc/passwd" },
    ]);
    expect(() => parseTarGzArchive(symlinkArchive)).toThrow(/forbidden link entry/);

    // Reject > MAX_ARCHIVE_ENTRIES
    const tooManyEntries = Array.from({ length: MAX_ARCHIVE_ENTRIES + 1 }, (_, idx) => ({
      name: `file-${idx}.txt`,
      content: "x",
    }));
    expect(() => parseTarGzArchive(createTarGzBuffer(tooManyEntries))).toThrow(
      /maximum entry count/,
    );
  });

  it("gates permission escalation on update until explicitly approved, and supports link & uninstall", async () => {
    const a4RootDir = await makeTempDir("a4-store-update-");
    const homeDir = await makeTempDir("a4-store-home-");
    const v1Dir = await makeTempDir("a4-plugin-v1-");
    const v2Dir = await makeTempDir("a4-plugin-v2-");
    const devLinkDir = await makeTempDir("a4-plugin-link-");

    await writeSamplePlugin(v1Dir, {
      schema: 1,
      id: "gated-plugin",
      name: "Gated Plugin",
      version: "1.0.0",
      entry: "./index.mjs",
      capabilities: { "harness.acp.instructions": "^1.0" },
      permissions: { fs: [], network: [], subprocess: [], secrets: [] },
    });

    await writeSamplePlugin(v2Dir, {
      schema: 1,
      id: "gated-plugin",
      name: "Gated Plugin",
      version: "2.0.0",
      entry: "./index.mjs",
      capabilities: { "harness.acp.instructions": "^1.0" },
      permissions: {
        fs: [],
        network: ["api.openai.com"],
        subprocess: [],
        secrets: [],
      },
    });

    await writeSamplePlugin(devLinkDir, {
      schema: 1,
      id: "linked-dev-plugin",
      name: "Linked Dev Plugin",
      version: "0.0.1",
      entry: "./index.mjs",
      capabilities: { "harness.acp.instructions": "^1.0" },
      permissions: { fs: [], network: [], subprocess: [], secrets: [] },
    });

    const installer = createA4StoreInstaller({ a4RootDir, homeDir });

    const r1 = await installer.installFromLocalCopy(v1Dir, { approvePermissions: true });
    expect(r1.status).toBe("installed");

    // Update with escalated network permission should stage and suspend activation.
    const r2 = await installer.updatePlugin("gated-plugin", { sourceDir: v2Dir });
    expect(r2.status).toBe("pending_escalation");

    const activeBeforeApproval = JSON.parse(
      await NodeFSP.readFile(
        NodePath.join(a4RootDir, "plugins", "gated-plugin", "active.json"),
        "utf8",
      ),
    );
    expect(activeBeforeApproval.version).toBe("1.0.0");

    const slotsBefore = await installer.listInstalledSlots();
    const gatedSlot = slotsBefore.find((slot) => slot.id === "gated-plugin");
    expect(gatedSlot?.version).toBe("1.0.0");
    expect(gatedSlot?.pendingUpdate?.version).toBe("2.0.0");

    // Approve pending update activates v2.0.0 and clears pendingUpdates.
    const approved = await installer.updatePlugin("gated-plugin", { approveEscalation: true });
    expect(approved.status).toBe("installed");
    if (approved.status === "installed") {
      expect(approved.version).toBe("2.0.0");
    }

    const slotsAfter = await installer.listInstalledSlots();
    const gatedAfter = slotsAfter.find((slot) => slot.id === "gated-plugin");
    expect(gatedAfter?.version).toBe("2.0.0");
    expect(gatedAfter?.pendingUpdate).toBeUndefined();

    // Link local plugin sets mode=link & trustTier=local-dev.
    const linked = await installer.linkLocalPlugin(devLinkDir);
    expect(linked.status).toBe("installed");
    const linkedSlots = await installer.listInstalledSlots();
    const linkedSlot = linkedSlots.find((slot) => slot.id === "linked-dev-plugin");
    expect(linkedSlot?.mode).toBe("link");
    expect(linkedSlot?.trustTier).toBe("local-dev");

    // Create plugin data then uninstall with deleteData: false vs true.
    const dataFile = NodePath.join(a4RootDir, "plugin-data", "gated-plugin", "storage.json");
    await NodeFSP.mkdir(NodePath.dirname(dataFile), { recursive: true });
    await NodeFSP.writeFile(dataFile, '{"ok":true}', "utf8");

    await installer.uninstallPlugin("gated-plugin", { deleteData: false });
    expect(
      await NodeFSP.stat(dataFile)
        .then(() => true)
        .catch(() => false),
    ).toBe(true);

    await installer.uninstallPlugin("gated-plugin", { deleteData: true });
    expect(
      await NodeFSP.stat(dataFile)
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
  });

  it("inspects scoped folders safely (rejecting forbidden paths and capping at 50 entries) and opens in OS", async () => {
    const a4RootDir = await makeTempDir("a4-store-inspect-");
    const homeDir = await makeTempDir("a4-store-home-inspect-");
    const targetDir = NodePath.join(homeDir, "my-workspace");
    await NodeFSP.mkdir(NodePath.join(targetDir, "alpha-dir"), { recursive: true });
    for (let i = 0; i < MAX_INSPECT_FOLDER_ENTRIES + 5; i += 1) {
      await NodeFSP.writeFile(
        NodePath.join(targetDir, `file-${String(i).padStart(2, "0")}.txt`),
        "secret-never-read",
        "utf8",
      );
    }

    const openSpy = vi.fn(async (_path: string) => {});
    const installer = createA4StoreInstaller({
      a4RootDir,
      homeDir,
      openOsFolderImpl: openSpy,
    });

    await expect(installer.inspectScopedFolder("~/.ssh")).rejects.toThrow(/Forbidden/);
    await expect(installer.inspectScopedFolder("/etc")).rejects.toThrow(/Forbidden/);
    await expect(installer.inspectScopedFolder("~")).rejects.toThrow(/Forbidden/);

    const missing = await installer.inspectScopedFolder("~/does-not-exist-folder");
    expect(missing.exists).toBe(false);
    expect(missing.entries).toEqual([]);

    const inspection = await installer.inspectScopedFolder("~/my-workspace");
    expect(inspection.exists).toBe(true);
    expect(inspection.truncated).toBe(true);
    expect(inspection.entries).toHaveLength(MAX_INSPECT_FOLDER_ENTRIES);
    expect(inspection.entries[0]).toEqual({ name: "alpha-dir", kind: "dir" });
    expect(inspection.entries[1]?.kind).toBe("file");

    const opened = await installer.openFolderInOs("~/my-workspace");
    expect(openSpy).toHaveBeenCalledWith(opened);
  });
});
