#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone A4 release version resolver for CI and local release automation.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const STABLE_UPSTREAM_TAG_RE = /^v?(\d+\.\d+\.\d+)$/;
const A4_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)-a4\.(\d+)$/i;

function parseBaseTriplet(version: string): readonly [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match?.[1] || !match[2] || !match[3]) {
    throw new Error(`Invalid X.Y.Z base version "${version}".`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareBaseVersions(left: string, right: string): number {
  const [lMaj, lMin, lPat] = parseBaseTriplet(left);
  const [rMaj, rMin, rPat] = parseBaseTriplet(right);
  if (lMaj !== rMaj) return lMaj - rMaj;
  if (lMin !== rMin) return lMin - rMin;
  return lPat - rPat;
}

export function extractUpstreamBaseVersion(rawVersion: string): string {
  const cleaned = rawVersion.trim().replace(/^v/i, "");
  const base = cleaned.split("-", 1)[0]?.split("+", 1)[0]?.trim() ?? "";
  if (!/^\d+\.\d+\.\d+$/.test(base)) {
    throw new Error(`Cannot extract X.Y.Z base version from "${rawVersion}".`);
  }
  return base;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function computeNextA4Version(
  baseVersion: string,
  existingTags: ReadonlyArray<string>,
): string {
  const normalizedBase = extractUpstreamBaseVersion(baseVersion);
  const pattern = new RegExp(`^v?${escapeRegExp(normalizedBase)}-a4\\.(\\d+)$`, "i");
  let maxRevision = -1;
  for (const tag of existingTags) {
    const match = pattern.exec(tag.trim());
    if (!match?.[1]) continue;
    const rev = Number.parseInt(match[1], 10);
    if (Number.isInteger(rev) && rev > maxRevision) {
      maxRevision = rev;
    }
  }
  return `${normalizedBase}-a4.${maxRevision + 1}`;
}

export function highestReleasedBaseVersion(existingTags: ReadonlyArray<string>): string | null {
  let highest: string | null = null;
  for (const rawTag of existingTags) {
    const match = /^v?(\d+\.\d+\.\d+)-a4\.\d+$/i.exec(rawTag.trim());
    if (!match?.[1]) continue;
    const candidate = match[1];
    if (highest === null || compareBaseVersions(candidate, highest) > 0) {
      highest = candidate;
    }
  }
  return highest;
}

export function shouldAutoReleaseForUpstreamTag(
  upstreamLatestTag: string,
  existingA4Tags: ReadonlyArray<string>,
  currentRepoBaseVersion?: string,
): {
  readonly shouldRelease: boolean;
  readonly upstreamBaseVersion: string | null;
  readonly nextVersion: string | null;
  readonly reason: string;
} {
  const match = STABLE_UPSTREAM_TAG_RE.exec(upstreamLatestTag.trim());
  if (!match?.[1]) {
    return {
      shouldRelease: false,
      upstreamBaseVersion: null,
      nextVersion: null,
      reason: `Upstream tag "${upstreamLatestTag}" is not a stable X.Y.Z release.`,
    };
  }
  const upstreamBase = match[1];
  const effectiveBase =
    currentRepoBaseVersion !== undefined
      ? extractUpstreamBaseVersion(currentRepoBaseVersion)
      : upstreamBase;

  if (compareBaseVersions(effectiveBase, upstreamBase) < 0) {
    return {
      shouldRelease: false,
      upstreamBaseVersion: upstreamBase,
      nextVersion: null,
      reason: `Rebased branch base (${effectiveBase}) has not yet reached upstream tag (${upstreamBase}).`,
    };
  }

  const targetBase =
    compareBaseVersions(effectiveBase, upstreamBase) >= 0 ? effectiveBase : upstreamBase;
  const highestA4Base = highestReleasedBaseVersion(existingA4Tags);
  if (highestA4Base !== null && compareBaseVersions(highestA4Base, upstreamBase) >= 0) {
    return {
      shouldRelease: false,
      upstreamBaseVersion: upstreamBase,
      nextVersion: null,
      reason: `A4 already released base ${highestA4Base} (>= upstream ${upstreamBase}).`,
    };
  }

  const nextVersion = computeNextA4Version(targetBase, existingA4Tags);
  return {
    shouldRelease: true,
    upstreamBaseVersion: upstreamBase,
    nextVersion,
    reason: `New upstream official release v${upstreamBase} detected; next A4 version is ${nextVersion}.`,
  };
}

function parseCliArgs(argv: ReadonlyArray<string>) {
  let overrideVersion: string | undefined;
  let upstreamTag: string | undefined;
  let existingTagsFile: string | undefined;
  let githubOutput = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--override" && argv[i + 1] !== undefined) {
      overrideVersion = argv[++i]?.trim() || undefined;
    } else if (arg === "--upstream-tag" && argv[i + 1] !== undefined) {
      upstreamTag = argv[++i]?.trim() || undefined;
    } else if (arg === "--existing-tags-file" && argv[i + 1] !== undefined) {
      existingTagsFile = argv[++i]?.trim() || undefined;
    } else if (arg === "--github-output") {
      githubOutput = true;
    }
  }

  return { overrideVersion, upstreamTag, existingTagsFile, githubOutput };
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
  const serverPkg = JSON.parse(
    NodeFS.readFileSync(NodePath.join(repoRoot, "apps/server/package.json"), "utf8"),
  ) as { version?: string };
  const baseVersion = extractUpstreamBaseVersion(serverPkg.version ?? "0.1.14");

  const existingTags =
    args.existingTagsFile && NodeFS.existsSync(args.existingTagsFile)
      ? NodeFS.readFileSync(args.existingTagsFile, "utf8")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
      : [];

  if (args.upstreamTag !== undefined) {
    const decision = shouldAutoReleaseForUpstreamTag(args.upstreamTag, existingTags, baseVersion);
    console.log(decision.reason);
    if (args.githubOutput && process.env.GITHUB_OUTPUT) {
      const lines = [
        `should_release=${decision.shouldRelease}`,
        `base_version=${baseVersion}`,
        `upstream_base_version=${decision.upstreamBaseVersion ?? ""}`,
        `version=${decision.nextVersion ?? ""}`,
        `tag=${decision.nextVersion ? `v${decision.nextVersion}` : ""}`,
      ];
      NodeFS.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`, "utf8");
    }
    return;
  }

  let version: string;
  if (args.overrideVersion) {
    const cleaned = args.overrideVersion.replace(/^v/i, "");
    if (!A4_VERSION_RE.test(cleaned)) {
      throw new Error(
        `Override version "${args.overrideVersion}" must match X.Y.Z-a4.N (for example 0.1.17-a4.0).`,
      );
    }
    version = cleaned;
  } else {
    version = computeNextA4Version(baseVersion, existingTags);
  }

  const tag = `v${version}`;
  console.log(version);
  if (args.githubOutput && process.env.GITHUB_OUTPUT) {
    const lines = [`base_version=${baseVersion}`, `version=${version}`, `tag=${tag}`];
    NodeFS.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`, "utf8");
  }
}

if (import.meta.main) {
  main();
}
