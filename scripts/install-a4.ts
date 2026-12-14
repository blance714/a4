#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone macOS installer wrapper script.

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");

if (HostProcess.Platform.defaultValue() !== "darwin") {
  console.error("install:a4 currently supports macOS only.");
  process.exit(1);
}

const arch = HostProcess.Architecture.defaultValue() === "arm64" ? "arm64" : "x64";
const extraArgs = process.argv.slice(2);

const env: NodeJS.ProcessEnv = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const existingNodeOptions = env.NODE_OPTIONS?.trim() ?? "";
if (!existingNodeOptions.includes("--use-system-ca")) {
  env.NODE_OPTIONS = existingNodeOptions
    ? `${existingNodeOptions} --use-system-ca`
    : "--use-system-ca";
}

NodeChildProcess.execFileSync(
  process.execPath,
  [NodePath.join(repoRoot, "scripts/build-a4-plugins.ts")],
  { cwd: repoRoot, env, stdio: "inherit" },
);

const serverPkgPath = NodePath.join(repoRoot, "apps/server/package.json");
const serverPkg = JSON.parse(NodeFS.readFileSync(serverPkgPath, "utf8")) as { version?: string };
const baseVersion = (serverPkg.version ?? "0.1.14").split("-", 1)[0] ?? "0.1.14";
const hasExplicitBuildVersion = extraArgs.some(
  (arg) => arg === "--build-version" || arg.startsWith("--build-version="),
);
const defaultBuildVersionArgs = hasExplicitBuildVersion
  ? []
  : ["--build-version", `${baseVersion}-a4.0`];

NodeChildProcess.execFileSync(
  process.execPath,
  [
    NodePath.join(repoRoot, "scripts/build-desktop-artifact.ts"),
    "--platform",
    "mac",
    "--target",
    "dir",
    "--arch",
    arch,
    ...defaultBuildVersionArgs,
    ...extraArgs,
  ],
  { cwd: repoRoot, env, stdio: "inherit" },
);

const outDir = NodePath.join(repoRoot, "release", `mac-${arch}`);
const appEntry = NodeFS.readdirSync(outDir).find((entry) => entry.endsWith(".app"));
if (!appEntry) {
  console.error(`No .app bundle found in ${outDir}`);
  process.exit(1);
}

const sourceApp = NodePath.join(outDir, appEntry);
const targetApp = "/Applications/A4.app";

NodeFS.rmSync(targetApp, { recursive: true, force: true });
NodeChildProcess.execFileSync("ditto", [sourceApp, targetApp], { stdio: "inherit" });

const pluginsSourceDir = NodePath.join(repoRoot, "a4-plugins");
const pluginsTargetDir = NodePath.join(NodeOS.homedir(), ".a4", "plugins");
if (NodeFS.existsSync(pluginsSourceDir)) {
  NodeFS.mkdirSync(pluginsTargetDir, { recursive: true });
  for (const entry of NodeFS.readdirSync(pluginsSourceDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pluginSourcePath = NodePath.join(pluginsSourceDir, entry.name);
    const manifestPath = NodePath.join(pluginSourcePath, "manifest.json");
    if (!NodeFS.existsSync(manifestPath)) continue;

    const rawManifest: unknown = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"));
    if (
      typeof rawManifest !== "object" ||
      rawManifest === null ||
      typeof (rawManifest as { version?: unknown }).version !== "string" ||
      (rawManifest as { version: string }).version.trim().length === 0
    ) {
      continue;
    }
    const version = (rawManifest as { version: string }).version.trim();

    const slotPath = NodePath.join(pluginsTargetDir, entry.name);
    const slotStat = NodeFS.lstatSync(slotPath, { throwIfNoEntry: false });
    if (slotStat?.isSymbolicLink()) {
      NodeFS.unlinkSync(slotPath);
    }
    NodeFS.mkdirSync(slotPath, { recursive: true });

    const activePointerPath = NodePath.join(slotPath, "active.json");
    const activePointer = {
      version,
      mode: "link" as const,
      linkPath: pluginSourcePath,
    };
    NodeFS.writeFileSync(activePointerPath, `${JSON.stringify(activePointer, null, 2)}\n`, "utf8");
  }
}

console.log(`Installed ${sourceApp} -> ${targetApp}`);
