#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Exports A4 brand icons & macOS Liquid Glass Assets.car from assets/a4/app-icon.icon.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { encodePngIco, readPngDimensions, WINDOWS_ICON_SIZES } from "./lib/icon-export.ts";

const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const outDir = NodePath.join(repoRoot, "assets", "a4");
const defaultIconProject = NodePath.join(outDir, "app-icon.icon");
const DESIGN_GENERATION = 26;

function parseFlag(argv: ReadonlyArray<string>, flag: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1]) {
      return NodePath.resolve(argv[i + 1]!);
    }
  }
  return undefined;
}

function resolveIconComposerTool(): string {
  const configured = process.env.ICON_COMPOSER_TOOL?.trim();
  if (configured && NodeFS.existsSync(configured)) {
    return configured;
  }

  const candidates: string[] = [
    "/Applications/Icon Composer.app/Contents/Executables/ictool",
    NodePath.join(NodeOS.homedir(), "Applications/Icon Composer.app/Contents/Executables/ictool"),
  ];

  try {
    const devDir = NodeChildProcess.execFileSync("xcode-select", ["-p"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (devDir) {
      candidates.push(
        NodePath.resolve(devDir, "../Applications/Icon Composer.app/Contents/Executables/ictool"),
      );
    }
  } catch {
    // Fall back to /Applications scan below.
  }

  if (NodeFS.existsSync("/Applications")) {
    for (const entry of NodeFS.readdirSync("/Applications")) {
      if (/^Xcode.*\.app$/.test(entry)) {
        candidates.push(
          NodePath.join(
            "/Applications",
            entry,
            "Contents/Applications/Icon Composer.app/Contents/Executables/ictool",
          ),
        );
      }
    }
  }

  for (const candidate of candidates) {
    if (!NodeFS.existsSync(candidate)) continue;
    try {
      const raw = NodeChildProcess.execFileSync(candidate, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const parsed = JSON.parse(raw) as { "short-bundle-version"?: string };
      if (Number.parseInt(parsed["short-bundle-version"] ?? "0", 10) >= 2) {
        return candidate;
      }
    } catch {
      continue;
    }
  }

  throw new Error(
    "Could not find Icon Composer 2+ ictool. Install Xcode 26+/Icon Composer or set ICON_COMPOSER_TOOL.",
  );
}

function renderWithIcTool(
  ictool: string,
  iconProject: string,
  outputPath: string,
  platform: "macOS" | "iOS",
  size: number,
): Buffer {
  NodeFS.mkdirSync(NodePath.dirname(outputPath), { recursive: true });
  NodeChildProcess.execFileSync(
    ictool,
    [
      iconProject,
      "--export-image",
      "--output-file",
      outputPath,
      "--platform",
      platform,
      "--rendition",
      "Default",
      "--width",
      String(size),
      "--height",
      String(size),
      "--scale",
      "1",
      "--design-generation",
      String(DESIGN_GENERATION),
    ],
    { stdio: "pipe" },
  );
  const bytes = NodeFS.readFileSync(outputPath);
  const dims = readPngDimensions(bytes);
  if (dims.width !== size || dims.height !== size) {
    throw new Error(`Expected ${size}x${size} from ictool, got ${dims.width}x${dims.height}`);
  }
  return bytes;
}

function compileMacAssetsCar(iconProject: string, tempDir: string, targetCarPath: string): void {
  const stagedIcon = NodePath.join(tempDir, "icon.icon");
  const compileOut = NodePath.join(tempDir, "actool-out");
  NodeFS.cpSync(iconProject, stagedIcon, { recursive: true });
  NodeFS.mkdirSync(compileOut, { recursive: true });
  NodeChildProcess.execFileSync(
    "xcrun",
    [
      "actool",
      stagedIcon,
      "--compile",
      compileOut,
      "--app-icon",
      "icon",
      "--minimum-deployment-target",
      "15.0",
      "--platform",
      "macosx",
      "--output-partial-info-plist",
      NodePath.join(tempDir, "partial.plist"),
    ],
    { stdio: "pipe" },
  );
  const compiledCar = NodePath.join(compileOut, "Assets.car");
  if (!NodeFS.existsSync(compiledCar)) {
    throw new Error("actool did not produce Assets.car");
  }
  NodeFS.copyFileSync(compiledCar, targetCarPath);
}

function resizePngWithSips(sourcePng: string, targetPng: string, size: number): Buffer {
  NodeFS.mkdirSync(NodePath.dirname(targetPng), { recursive: true });
  NodeChildProcess.execFileSync(
    "/usr/bin/sips",
    ["-z", String(size), String(size), sourcePng, "--out", targetPng],
    { stdio: "pipe" },
  );
  return NodeFS.readFileSync(targetPng);
}

function main() {
  const sourcePng = parseFlag(process.argv.slice(2), "--source");
  const iconProject = parseFlag(process.argv.slice(2), "--icon") ?? defaultIconProject;
  NodeFS.mkdirSync(outDir, { recursive: true });
  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "a4-brand-icons-"));

  try {
    if (sourcePng !== undefined) {
      const raw = NodeFS.readFileSync(sourcePng);
      const dims = readPngDimensions(raw);
      if (dims.width !== 1024 || dims.height !== 1024) {
        throw new Error(`--source PNG must be 1024x1024, got ${dims.width}x${dims.height}`);
      }
      NodeFS.copyFileSync(sourcePng, NodePath.join(outDir, "a4-macos-1024.png"));
      NodeFS.copyFileSync(sourcePng, NodePath.join(outDir, "a4-universal-1024.png"));
      resizePngWithSips(sourcePng, NodePath.join(outDir, "a4-web-favicon-16x16.png"), 16);
      resizePngWithSips(sourcePng, NodePath.join(outDir, "a4-web-favicon-32x32.png"), 32);
      resizePngWithSips(sourcePng, NodePath.join(outDir, "a4-web-apple-touch-180.png"), 180);
      resizePngWithSips(sourcePng, NodePath.join(outDir, "a4-web-icon-192x192.png"), 192);
      resizePngWithSips(sourcePng, NodePath.join(outDir, "a4-web-icon-512x512.png"), 512);
      const icoImages = WINDOWS_ICON_SIZES.map((size) => ({
        size,
        contents: resizePngWithSips(sourcePng, NodePath.join(tempDir, `ico-${size}.png`), size),
      }));
      const ico = encodePngIco(icoImages);
      NodeFS.writeFileSync(NodePath.join(outDir, "a4-windows.ico"), ico);
      NodeFS.writeFileSync(NodePath.join(outDir, "a4-web-favicon.ico"), ico);
      console.log(`[a4-icons] Exported icon suite from PNG ${sourcePng}`);
      return;
    }

    if (!NodeFS.existsSync(iconProject)) {
      throw new Error(`Missing Icon Composer project at ${iconProject}`);
    }

    const ictool = resolveIconComposerTool();
    renderWithIcTool(
      ictool,
      iconProject,
      NodePath.join(outDir, "a4-macos-1024.png"),
      "macOS",
      1024,
    );
    renderWithIcTool(
      ictool,
      iconProject,
      NodePath.join(outDir, "a4-universal-1024.png"),
      "iOS",
      1024,
    );
    renderWithIcTool(
      ictool,
      iconProject,
      NodePath.join(outDir, "a4-web-apple-touch-180.png"),
      "iOS",
      180,
    );
    renderWithIcTool(
      ictool,
      iconProject,
      NodePath.join(outDir, "a4-web-icon-192x192.png"),
      "iOS",
      192,
    );
    renderWithIcTool(
      ictool,
      iconProject,
      NodePath.join(outDir, "a4-web-icon-512x512.png"),
      "iOS",
      512,
    );
    renderWithIcTool(
      ictool,
      iconProject,
      NodePath.join(outDir, "a4-web-favicon-16x16.png"),
      "iOS",
      16,
    );
    renderWithIcTool(
      ictool,
      iconProject,
      NodePath.join(outDir, "a4-web-favicon-32x32.png"),
      "iOS",
      32,
    );

    const icoImages = WINDOWS_ICON_SIZES.map((size) => ({
      size,
      contents: renderWithIcTool(
        ictool,
        iconProject,
        NodePath.join(tempDir, `ios-${size}.png`),
        "iOS",
        size,
      ),
    }));
    const ico = encodePngIco(icoImages);
    NodeFS.writeFileSync(NodePath.join(outDir, "a4-windows.ico"), ico);
    NodeFS.writeFileSync(NodePath.join(outDir, "a4-web-favicon.ico"), ico);

    compileMacAssetsCar(iconProject, tempDir, NodePath.join(outDir, "Assets.car"));
    console.log(
      `[a4-icons] Exported full icon suite + Liquid Glass Assets.car from ${iconProject}`,
    );
  } finally {
    NodeFS.rmSync(tempDir, { recursive: true, force: true });
  }
}

main();
