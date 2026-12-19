import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { expect } from "vite-plus/test";

import {
  cliReleaseDownloadBaseUrl,
  cliReleasesPageUrl,
  isA4ReleaseVersion,
} from "@t3tools/shared/cliRelease";
import {
  A4_PLUGINS_EXTRA_RESOURCE,
  createBuildConfig,
  resolveDesktopBuildIconAssets,
  resolveDesktopProductName,
  resolveDesktopWebAssetBrand,
} from "./build-desktop-artifact.ts";
import {
  computeNextA4Version,
  extractUpstreamBaseVersion,
  highestReleasedBaseVersion,
  shouldAutoReleaseForUpstreamTag,
} from "./resolve-a4-release-version.ts";

it.layer(NodeServices.layer)("resolve-a4-release-version", (it) => {
  it("extracts X.Y.Z upstream base version from plain or suffixed versions", () => {
    expect(extractUpstreamBaseVersion("0.1.15")).toBe("0.1.15");
    expect(extractUpstreamBaseVersion("v0.1.15-a4.3")).toBe("0.1.15");
    expect(extractUpstreamBaseVersion("0.1.16-nightly.20261214.12")).toBe("0.1.16");
  });

  it("increments -a4.N per T3 base version and starts at a4.0 on a new T3 base", () => {
    const tags = ["v0.1.14-a4.1", "v0.1.14-a4.2", "v0.1.14-a4.10"];
    expect(computeNextA4Version("0.1.14", tags)).toBe("0.1.14-a4.11");
    expect(computeNextA4Version("0.1.15", tags)).toBe("0.1.15-a4.0");
    expect(computeNextA4Version("0.1.15", [...tags, "v0.1.15-a4.0"])).toBe("0.1.15-a4.1");
  });

  it("triggers auto-release only when upstream publishes a newer stable release than A4 has shipped", () => {
    expect(highestReleasedBaseVersion(["v0.1.14-a4.2", "v0.1.15-a4.0"])).toBe("0.1.15");

    expect(
      shouldAutoReleaseForUpstreamTag("v0.1.15", ["v0.1.14-a4.1", "v0.1.14-a4.2"], "0.1.15"),
    ).toMatchObject({
      shouldRelease: true,
      upstreamBaseVersion: "0.1.15",
      nextVersion: "0.1.15-a4.0",
    });

    expect(shouldAutoReleaseForUpstreamTag("v0.1.15", ["v0.1.15-a4.0"], "0.1.15")).toMatchObject({
      shouldRelease: false,
    });

    expect(
      shouldAutoReleaseForUpstreamTag("v0.1.16-nightly.20261214.1", ["v0.1.15-a4.0"], "0.1.16"),
    ).toMatchObject({
      shouldRelease: false,
    });
  });

  it.effect(
    "switches app identity, icons, bundled plugins, and GitHub update feed for -a4.N builds",
    () =>
      Effect.gen(function* () {
        const version = "0.1.15-a4.1";
        expect(isA4ReleaseVersion(version)).toBe(true);
        expect(resolveDesktopProductName(version)).toBe("A4");
        expect(resolveDesktopWebAssetBrand(version)).toBe("a4");
        expect(resolveDesktopBuildIconAssets(version)).toEqual({
          macIconPng: "assets/a4/a4-macos-1024.png",
          linuxIconPng: "assets/a4/a4-universal-1024.png",
          windowsIconIco: "assets/a4/a4-windows.ico",
        });
        expect(cliReleasesPageUrl(version)).toBe("https://github.com/blance714/a4/releases");
        expect(cliReleaseDownloadBaseUrl(version)).toBe(
          "https://github.com/blance714/a4/releases/download/v0.1.15-a4.1",
        );

        const buildConfig = yield* createBuildConfig(
          "mac",
          "dmg",
          version,
          false,
          false,
          undefined,
          undefined,
        ).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: { T3CODE_DESKTOP_UPDATE_REPOSITORY: "blance714/a4" },
              }),
            ),
          ),
        );

        expect(buildConfig.appId).toBe("com.blance714.a4");
        expect(buildConfig.productName).toBe("A4");
        expect(buildConfig.artifactName).toBe("A4-${version}-${arch}.${ext}");
        expect(buildConfig.publish).toEqual([
          {
            provider: "github",
            owner: "blance714",
            repo: "a4",
            releaseType: "release",
            channel: "latest",
          },
        ]);
        expect(buildConfig.extraResources).toContainEqual(A4_PLUGINS_EXTRA_RESOURCE);
      }),
  );
});
