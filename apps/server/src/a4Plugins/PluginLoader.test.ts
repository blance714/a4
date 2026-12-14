// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  createA4PluginRuntime,
  hasProviderForkHandler,
  hasProviderRollbackHandler,
  loadDefaultA4Plugins,
  resetDefaultA4PluginsForTests,
  runProviderFork,
  runProviderRollback,
} from "./PluginLoader.ts";
import { definePlugin } from "./PluginTypes.ts";

const tempDirs: Array<string> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env.A4_PLUGINS_DIR;
  delete process.env.T4_PLUGINS_DIR;
  resetDefaultA4PluginsForTests();
  await Promise.all(
    tempDirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

describe("A4 PluginLoader", () => {
  it("loads a plugin importing a4:sdk definePlugin and dispatches rollback & fork hooks", async () => {
    const pluginsDir = await makeTempDir("a4-plugins-valid-");
    const pluginDir = NodePath.join(pluginsDir, "sample-plugin");
    await NodeFSP.mkdir(pluginDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(pluginDir, "manifest.json"),
      JSON.stringify({
        apiVersion: 1,
        id: "sample-plugin",
        name: "Sample Plugin",
        version: "0.1.0",
        entry: "./index.mjs",
        hooks: ["provider.rollback", "provider.fork"],
        permissions: { fs: ["~/.a4"], network: false, secrets: [] },
      }),
    );
    await NodeFSP.writeFile(
      NodePath.join(pluginDir, "index.mjs"),
      `import { definePlugin } from "a4:sdk";
export default definePlugin({
  setup(ctx) {
    ctx.provider.onRollback("antigravity", (input) => {
      ctx.logger.info("rollback called", input.sessionId);
      return { handled: true, rewound: input.beforeMs > 0 };
    });
    ctx.provider.onFork("antigravity", (input) => {
      return { handled: true, forked: input.sourceSessionId !== input.targetSessionId };
    });
  },
});`,
    );

    const infos: Array<string> = [];
    const warnings: Array<string> = [];
    const runtime = createA4PluginRuntime({
      logger: {
        info: (message) => infos.push(message),
        warn: (message) => warnings.push(message),
      },
    });

    const loaded = await runtime.loadFromDirectory(pluginsDir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.manifest.id).toBe("sample-plugin");
    expect(loaded[0]?.manifest.apiVersion).toBe(1);
    expect(warnings).toEqual([]);
    expect(runtime.hasProviderRollbackHandler("antigravity")).toBe(true);
    expect(runtime.hasProviderRollbackHandler("codex")).toBe(false);
    expect(runtime.hasProviderForkHandler("antigravity")).toBe(true);
    expect(runtime.hasProviderForkHandler("codex")).toBe(false);

    expect(
      await runtime.runProviderRollback({
        driver: "antigravity",
        sessionId: "session-1",
        profileDirectory: "/tmp/profile",
        beforeMs: 1234,
      }),
    ).toEqual({ handled: true, rewound: true });
    expect(infos.some((msg) => msg.includes("[sample-plugin] rollback called"))).toBe(true);

    expect(
      await runtime.runProviderRollback({
        driver: "codex",
        sessionId: "session-1",
        profileDirectory: "/tmp/profile",
        beforeMs: 1234,
      }),
    ).toEqual({ handled: false });

    expect(
      await runtime.runProviderFork({
        driver: "antigravity",
        sourceSessionId: "s-1",
        targetSessionId: "s-2",
        profileDirectory: "/tmp/profile",
      }),
    ).toEqual({ handled: true, forked: true });

    const identityCheck = definePlugin({ setup() {} });
    expect(typeof identityCheck.setup).toBe("function");
  });

  it("handles a missing plugins directory without failing", async () => {
    const missingDir = NodePath.join(NodeOS.tmpdir(), "a4-plugins-missing-nonexistent");
    const warnings: Array<string> = [];
    const runtime = createA4PluginRuntime({
      logger: { warn: (message) => warnings.push(message) },
    });

    const loaded = await runtime.loadFromDirectory(missingDir);
    expect(loaded).toEqual([]);
    expect(warnings).toEqual([]);
    expect(runtime.hasProviderRollbackHandler("antigravity")).toBe(false);
    expect(runtime.hasProviderForkHandler("antigravity")).toBe(false);
  });

  it("rejects entry path traversal and symlink escapes", async () => {
    const rootDir = await makeTempDir("a4-plugins-traversal-");
    const pluginsDir = NodePath.join(rootDir, "plugins");
    await NodeFSP.mkdir(pluginsDir, { recursive: true });

    const outsideScript = NodePath.join(rootDir, "outside.mjs");
    await NodeFSP.writeFile(
      outsideScript,
      `import { definePlugin } from "a4:sdk";
export default definePlugin({
  setup(ctx) {
    ctx.provider.onRollback("antigravity", () => ({ handled: true, rewound: true }));
  },
});`,
    );

    const traversalDir = NodePath.join(pluginsDir, "traversal");
    await NodeFSP.mkdir(traversalDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(traversalDir, "manifest.json"),
      JSON.stringify({
        id: "traversal",
        name: "Traversal",
        version: "0.1.0",
        entry: "../../outside.mjs",
        hooks: ["provider.rollback"],
      }),
    );

    const absoluteDir = NodePath.join(pluginsDir, "absolute");
    await NodeFSP.mkdir(absoluteDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(absoluteDir, "manifest.json"),
      JSON.stringify({
        id: "absolute",
        name: "Absolute",
        version: "0.1.0",
        entry: outsideScript,
        hooks: ["provider.rollback"],
      }),
    );

    const symlinkDir = NodePath.join(pluginsDir, "symlink-escape");
    await NodeFSP.mkdir(symlinkDir, { recursive: true });
    await NodeFSP.symlink(outsideScript, NodePath.join(symlinkDir, "escaped.mjs"));
    await NodeFSP.writeFile(
      NodePath.join(symlinkDir, "manifest.json"),
      JSON.stringify({
        id: "symlink-escape",
        name: "Symlink Escape",
        version: "0.1.0",
        entry: "escaped.mjs",
        hooks: ["provider.rollback"],
      }),
    );

    const warnings: Array<string> = [];
    const runtime = createA4PluginRuntime({
      logger: { warn: (message) => warnings.push(message) },
    });

    const loaded = await runtime.loadFromDirectory(pluginsDir);
    expect(loaded).toEqual([]);
    expect(runtime.hasProviderRollbackHandler("antigravity")).toBe(false);
    expect(warnings).toHaveLength(3);
  });

  it("gracefully skips broken manifests, invalid apiVersion, missing setup, and syntax errors", async () => {
    const pluginsDir = await makeTempDir("a4-plugins-broken-");

    const badJsonDir = NodePath.join(pluginsDir, "a-bad-json");
    await NodeFSP.mkdir(badJsonDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(badJsonDir, "manifest.json"), "{not json");

    const badApiDir = NodePath.join(pluginsDir, "b-bad-api-version");
    await NodeFSP.mkdir(badApiDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(badApiDir, "manifest.json"),
      JSON.stringify({
        apiVersion: 2,
        id: "bad-api",
        name: "Bad API",
        version: "0.1.0",
        entry: "index.mjs",
        hooks: ["provider.rollback"],
      }),
    );

    const missingExportDir = NodePath.join(pluginsDir, "c-missing-export");
    await NodeFSP.mkdir(missingExportDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(missingExportDir, "manifest.json"),
      JSON.stringify({
        id: "missing-export",
        name: "Missing Export",
        version: "0.1.0",
        entry: "index.mjs",
        hooks: ["provider.rollback"],
      }),
    );
    await NodeFSP.writeFile(NodePath.join(missingExportDir, "index.mjs"), "export const nope = 1;");

    const syntaxErrDir = NodePath.join(pluginsDir, "d-syntax-error");
    await NodeFSP.mkdir(syntaxErrDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(syntaxErrDir, "manifest.json"),
      JSON.stringify({
        id: "syntax-error",
        name: "Syntax Error",
        version: "0.1.0",
        entry: "index.mjs",
        hooks: ["provider.rollback"],
      }),
    );
    await NodeFSP.writeFile(NodePath.join(syntaxErrDir, "index.mjs"), "export const broken = (;");

    const goodDir = NodePath.join(pluginsDir, "e-good");
    await NodeFSP.mkdir(goodDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(goodDir, "manifest.json"),
      JSON.stringify({
        id: "good-plugin",
        name: "Good",
        version: "0.1.0",
        entry: "index.mjs",
        hooks: ["provider.rollback"],
      }),
    );
    await NodeFSP.writeFile(
      NodePath.join(goodDir, "index.mjs"),
      `import { definePlugin } from "a4:sdk";
export default definePlugin({
  setup(ctx) {
    ctx.provider.onRollback("antigravity", () => ({ handled: true, rewound: false }));
  },
});`,
    );

    const warnings: Array<string> = [];
    const runtime = createA4PluginRuntime({
      logger: { warn: (message) => warnings.push(message) },
    });

    const loaded = await runtime.loadFromDirectory(pluginsDir);
    expect(loaded.map((p) => p.manifest.id)).toEqual(["good-plugin"]);
    expect(warnings.length).toBeGreaterThanOrEqual(4);
  });

  it("enforces hook timeout and trips circuit breaker after maxConsecutiveFailures", async () => {
    const pluginsDir = await makeTempDir("a4-plugins-circuit-");
    const flakyDir = NodePath.join(pluginsDir, "flaky-plugin");
    await NodeFSP.mkdir(flakyDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(flakyDir, "manifest.json"),
      JSON.stringify({
        apiVersion: 1,
        id: "flaky-plugin",
        name: "Flaky Plugin",
        version: "0.1.0",
        entry: "index.mjs",
        hooks: ["provider.rollback"],
      }),
    );
    await NodeFSP.writeFile(
      NodePath.join(flakyDir, "index.mjs"),
      `import { definePlugin } from "a4:sdk";
let calls = 0;
export default definePlugin({
  setup(ctx) {
    ctx.provider.onRollback("antigravity", async (input) => {
      calls += 1;
      if (input.beforeMs === 1) {
        return await new Promise(() => {});
      }
      throw new Error("boom-" + calls);
    });
  },
});`,
    );

    const warnings: Array<string> = [];
    const runtime = createA4PluginRuntime({
      hookTimeoutMs: 25,
      maxConsecutiveFailures: 3,
      logger: { warn: (message) => warnings.push(message) },
    });

    await runtime.loadFromDirectory(pluginsDir);
    expect(runtime.hasProviderRollbackHandler("antigravity")).toBe(true);

    // 1st failure: timeout
    expect(
      await runtime.runProviderRollback({
        driver: "antigravity",
        sessionId: "s-1",
        profileDirectory: "/tmp/p",
        beforeMs: 1,
      }),
    ).toEqual({ handled: false });
    expect(runtime.hasProviderRollbackHandler("antigravity")).toBe(true);

    // 2nd failure: thrown error
    expect(
      await runtime.runProviderRollback({
        driver: "antigravity",
        sessionId: "s-1",
        profileDirectory: "/tmp/p",
        beforeMs: 2,
      }),
    ).toEqual({ handled: false });
    expect(runtime.hasProviderRollbackHandler("antigravity")).toBe(true);

    // 3rd consecutive failure -> trips circuit breaker
    expect(
      await runtime.runProviderRollback({
        driver: "antigravity",
        sessionId: "s-1",
        profileDirectory: "/tmp/p",
        beforeMs: 2,
      }),
    ).toEqual({ handled: false });

    expect(runtime.hasProviderRollbackHandler("antigravity")).toBe(false);
    expect(warnings.some((msg) => msg.includes("Circuit breaker tripped"))).toBe(true);
  });

  it("loads from A4_PLUGINS_DIR (and falls back to T4_PLUGINS_DIR) for default helpers", async () => {
    const pluginsDir = await makeTempDir("a4-plugins-env-");
    const pluginDir = NodePath.join(pluginsDir, "env-plugin");
    await NodeFSP.mkdir(pluginDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(pluginDir, "manifest.json"),
      JSON.stringify({
        apiVersion: 1,
        id: "env-plugin",
        name: "Env Plugin",
        version: "0.1.0",
        entry: "index.mjs",
        hooks: ["provider.rollback", "provider.fork"],
      }),
    );
    await NodeFSP.writeFile(
      NodePath.join(pluginDir, "index.mjs"),
      `import { definePlugin } from "a4:sdk";
export default definePlugin({
  setup(ctx) {
    ctx.provider.onRollback("antigravity", () => ({ handled: true, rewound: true }));
    ctx.provider.onFork("antigravity", () => ({ handled: true, forked: true }));
  },
});`,
    );

    process.env.A4_PLUGINS_DIR = pluginsDir;
    await loadDefaultA4Plugins();
    expect(hasProviderRollbackHandler("antigravity")).toBe(true);
    expect(hasProviderForkHandler("antigravity")).toBe(true);
    expect(
      await runProviderRollback({
        driver: "antigravity",
        sessionId: "s-1",
        profileDirectory: "/tmp/p",
        beforeMs: 10,
      }),
    ).toEqual({ handled: true, rewound: true });
    expect(
      await runProviderFork({
        driver: "antigravity",
        sourceSessionId: "s-1",
        targetSessionId: "s-2",
        profileDirectory: "/tmp/p",
      }),
    ).toEqual({ handled: true, forked: true });

    delete process.env.A4_PLUGINS_DIR;
    resetDefaultA4PluginsForTests();
    process.env.T4_PLUGINS_DIR = pluginsDir;
    await loadDefaultA4Plugins();
    expect(hasProviderRollbackHandler("antigravity")).toBe(true);
  });
});
