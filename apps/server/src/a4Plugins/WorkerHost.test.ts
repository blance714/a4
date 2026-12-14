// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, describe, expect, it } from "vite-plus/test";

import type { A4AcpInstructionsInput } from "./PluginTypes.ts";
import { createA4PluginWorkerHost, type A4PluginWorkerHost } from "./WorkerHost.ts";

const tempDirs: Array<string> = [];
const activeHosts: Array<A4PluginWorkerHost> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackHost(host: A4PluginWorkerHost): A4PluginWorkerHost {
  activeHosts.push(host);
  return host;
}

const SAMPLE_ACP_INPUT: A4AcpInstructionsInput = {
  driver: "antigravity",
  interactionMode: "default",
  platform: "darwin",
  hasT3Mcp: true,
  hasDeviceTools: false,
  sections: [{ id: "base", content: "Base instruction" }],
};

afterEach(async () => {
  delete process.env.SECRET_TEST_TOKEN;
  await Promise.all(activeHosts.splice(0).map((host) => host.dispose()));
  await Promise.all(
    tempDirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

describe("A4 WorkerHost sandbox and lifecycle", () => {
  it("isolates host process.env secrets from the plugin Worker", async () => {
    process.env.SECRET_TEST_TOKEN = "super-secret-host-token";
    const pluginDir = await makeTempDir("a4-worker-env-");
    const entryPath = NodePath.join(pluginDir, "index.mjs");
    await NodeFSP.writeFile(
      entryPath,
      `import { definePlugin } from "@a4/sdk";
export default definePlugin({
  setup(ctx) {
    ctx.provider.beforeSpawn("antigravity", () => ({
      env: {
        LEAKED_TOKEN: String(process.env.SECRET_TEST_TOKEN),
        HAS_TOKEN_KEY: String("SECRET_TEST_TOKEN" in process.env),
      },
    }));
  },
});
`,
    );

    const host = trackHost(
      createA4PluginWorkerHost({
        pluginId: "env-isolation-plugin",
        entryPath,
        grantedCapabilities: ["provider.beforeSpawn"],
        initialReadRoots: [],
        initialWriteRoots: [],
      }),
    );

    await host.start();
    const patch = await host.runBeforeSpawn({
      driver: "antigravity",
      cwd: pluginDir,
      args: [],
      env: {},
    });

    expect(patch).toEqual({
      env: {
        LEAKED_TOKEN: "undefined",
        HAS_TOKEN_KEY: "false",
      },
    });
  });

  it("enforces C++ --permission filesystem boundaries and supports on-demand root expansion", async () => {
    const pluginDir = await makeTempDir("a4-worker-fs-plugin-");
    const profileOne = await makeTempDir("a4-worker-profile-1-");
    const profileTwo = await makeTempDir("a4-worker-profile-2-");

    const convOne = NodePath.join(profileOne, "antigravity-acp", "conversations");
    const brainOne = NodePath.join(profileOne, "antigravity-acp", "brain");
    const oauthOne = NodePath.join(profileOne, "antigravity-acp", "mcp_oauth_tokens.json");

    const brainTwo = NodePath.join(profileTwo, "antigravity-acp", "brain");
    const oauthTwo = NodePath.join(profileTwo, "antigravity-acp", "mcp_oauth_tokens.json");

    await NodeFSP.mkdir(convOne, { recursive: true });
    await NodeFSP.mkdir(brainOne, { recursive: true });
    await NodeFSP.mkdir(brainTwo, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(convOne, "s1.json"), '{"ok":true}');
    await NodeFSP.writeFile(oauthOne, '{"access_token":"secret-1"}');
    await NodeFSP.writeFile(NodePath.join(brainTwo, "s2.json"), '{"expanded":true}');
    await NodeFSP.writeFile(oauthTwo, '{"access_token":"secret-2"}');

    const entryPath = NodePath.join(pluginDir, "index.mjs");
    await NodeFSP.writeFile(
      entryPath,
      `import * as fs from "node:fs";
import * as path from "node:path";
import { definePlugin } from "@a4/sdk";

function tryReadCode(filePath) {
  try {
    return { ok: true, text: fs.readFileSync(filePath, "utf8") };
  } catch (err) {
    return { ok: false, code: err?.code ?? "UNKNOWN" };
  }
}

export default definePlugin({
  setup(ctx) {
    ctx.provider.beforeSpawn("antigravity", (input) => {
      const targetDir = input.env.TARGET_BRAIN_DIR;
      const siblingOauth = input.env.SIBLING_OAUTH_FILE;
      const allowedCheck = tryReadCode(path.join(targetDir, input.env.TARGET_FILE));
      const siblingCheck = tryReadCode(siblingOauth);
      const etcHostsCheck = tryReadCode("/etc/hosts");
      return {
        env: {
          ALLOWED_OK: String(allowedCheck.ok),
          SIBLING_CODE: String(siblingCheck.code),
          ETC_CODE: String(etcHostsCheck.code),
        },
      };
    });
  },
});
`,
    );

    const host = trackHost(
      createA4PluginWorkerHost({
        pluginId: "fs-boundary-plugin",
        entryPath,
        grantedCapabilities: ["provider.beforeSpawn"],
        initialReadRoots: [convOne],
        initialWriteRoots: [brainOne],
      }),
    );

    const firstResult = await host.runBeforeSpawn({
      driver: "antigravity",
      cwd: pluginDir,
      args: [],
      env: {
        TARGET_BRAIN_DIR: convOne,
        TARGET_FILE: "s1.json",
        SIBLING_OAUTH_FILE: oauthOne,
      },
    });

    expect(firstResult?.env).toEqual({
      ALLOWED_OK: "true",
      SIBLING_CODE: "ERR_ACCESS_DENIED",
      ETC_CODE: "ERR_ACCESS_DENIED",
    });

    const expandedResult = await host.runBeforeSpawn(
      {
        driver: "antigravity",
        cwd: pluginDir,
        args: [],
        env: {
          TARGET_BRAIN_DIR: brainTwo,
          TARGET_FILE: "s2.json",
          SIBLING_OAUTH_FILE: oauthTwo,
        },
      },
      {
        callWriteRoots: [brainTwo],
      },
    );

    expect(expandedResult?.env).toEqual({
      ALLOWED_OK: "true",
      SIBLING_CODE: "ERR_ACCESS_DENIED",
      ETC_CODE: "ERR_ACCESS_DENIED",
    });
  });

  it("removes ambient fetch/WebSocket, blocks dangerous Node modules, and proxies host RPCs", async () => {
    const pluginDir = await makeTempDir("a4-worker-net-");
    const entryPath = NodePath.join(pluginDir, "index.mjs");
    await NodeFSP.writeFile(
      entryPath,
      `import { createRequire } from "node:module";
import { definePlugin } from "@a4/sdk";

const cjsRequire = createRequire(import.meta.url);

async function probeImportCode(specifier) {
  try {
    await import(specifier);
    return "ALLOWED";
  } catch (err) {
    return err?.code ?? "ERR_NO_CODE";
  }
}

function probeRequireCode(specifier) {
  try {
    cjsRequire(specifier);
    return "ALLOWED";
  } catch (err) {
    return err?.code ?? "ERR_NO_CODE";
  }
}

export default definePlugin({
  setup(ctx) {
    ctx.harness.transformAcpInstructions(async (input) => {
      const codes = {
        fetchType: typeof globalThis.fetch,
        wsType: typeof globalThis.WebSocket,
        esmNet: await probeImportCode("node:net"),
        esmHttp: await probeImportCode("node:http"),
        esmChildProcess: await probeImportCode("node:child_process"),
        esmSqlite: await probeImportCode("node:sqlite"),
        cjsNet: probeRequireCode("node:net"),
        cjsSqlite: probeRequireCode("sqlite"),
      };
      const cfg = await ctx.getConfig();
      await ctx.storage.set("greeting", "hello");
      const stored = await ctx.storage.get("greeting");
      const wsContent = await ctx.workspace.readFile("README.md");
      const fetched = await ctx.fetch("https://api.example.test/v1/ping", {
        method: "POST",
        body: JSON.stringify({ plugin: ctx.pluginId }),
      });
      return {
        sections: [
          ...input.sections,
          {
            id: "audit",
            content: JSON.stringify({
              codes,
              cfg,
              stored,
              wsContent,
              fetchedStatus: fetched.status,
              fetchedText: fetched.text,
            }),
          },
        ],
      };
    });
  },
});
`,
    );

    const fetchCalls: Array<{ readonly url: string; readonly method: string | undefined }> = [];
    const host = trackHost(
      createA4PluginWorkerHost({
        pluginId: "net-lockdown-plugin",
        entryPath,
        grantedCapabilities: ["harness.acp.instructions"],
        initialReadRoots: [],
        initialWriteRoots: [],
        callbacks: {
          getConfig: () => ({ mode: "strict" }),
          workspaceRead: (relPath) => `content:${relPath}`,
          guardedFetch: (targetUrl, init) => {
            fetchCalls.push({ url: targetUrl, method: init?.method });
            return {
              status: 200,
              ok: true,
              headers: { "content-type": "application/json" },
              text: '{"pong":true}',
            };
          },
        },
      }),
    );

    const output = await host.runTransformAcpInstructions(SAMPLE_ACP_INPUT);
    expect(fetchCalls).toEqual([{ url: "https://api.example.test/v1/ping", method: "POST" }]);

    const auditSection = output.sections.find((s) => s.id === "audit");
    expect(auditSection).toBeDefined();
    const parsed = JSON.parse(auditSection?.content ?? "{}");
    expect(parsed).toEqual({
      codes: {
        fetchType: "undefined",
        wsType: "undefined",
        esmNet: "ERR_ACCESS_DENIED",
        esmHttp: "ERR_ACCESS_DENIED",
        esmChildProcess: "ERR_ACCESS_DENIED",
        esmSqlite: "ERR_ACCESS_DENIED",
        cjsNet: "ERR_ACCESS_DENIED",
        cjsSqlite: "ERR_ACCESS_DENIED",
      },
      cfg: { mode: "strict" },
      stored: "hello",
      wsContent: "content:README.md",
      fetchedStatus: 200,
      fetchedText: '{"pong":true}',
    });
  });

  it("allows synchronous transactions via ctx.sqlite.open inside writeRoots and blocks outside or symlink-escape paths", async () => {
    const pluginDir = await makeTempDir("a4-worker-sqlite-plugin-");
    const approvedWriteDir = await makeTempDir("a4-worker-sqlite-write-");
    const approvedReadOnlyDir = await makeTempDir("a4-worker-sqlite-ro-");
    const outsideDir = await makeTempDir("a4-worker-sqlite-outside-");

    const symlinkInsideApproved = NodePath.join(approvedWriteDir, "escape-link");
    NodeFS.symlinkSync(outsideDir, symlinkInsideApproved);

    const seedReadOnlyDbPath = NodePath.join(approvedReadOnlyDir, "readonly.sqlite");
    {
      const seedDb = new NodeSqlite.DatabaseSync(seedReadOnlyDbPath);
      seedDb.exec(
        "CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT); INSERT INTO meta VALUES ('ro', 'yes');",
      );
      seedDb.close();
    }

    const entryPath = NodePath.join(pluginDir, "index.mjs");
    await NodeFSP.writeFile(
      entryPath,
      `import { definePlugin } from "@a4/sdk";

function tryOpenErrorCode(ctx, targetPath, options) {
  try {
    const db = ctx.sqlite.open(targetPath, options);
    db.close();
    return "ALLOWED";
  } catch (err) {
    return err?.code ?? "ERR_NO_CODE";
  }
}

export default definePlugin({
  setup(ctx) {
    ctx.provider.beforeSpawn("antigravity", (input) => {
      const db = ctx.sqlite.open(input.env.GOOD_DB_PATH, { busyTimeoutMs: 1500 });
      db.exec("BEGIN IMMEDIATE; CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT); COMMIT;");
      db.exec("BEGIN IMMEDIATE;");
      db.prepare("INSERT INTO items (name) VALUES (?)").run("alpha");
      db.exec("COMMIT;");
      const row = db.prepare("SELECT name FROM items WHERE id = ?").get(1);
      db.close();

      const roDb = ctx.sqlite.open(input.env.RO_DB_PATH, { readOnly: true });
      const roRow = roDb.prepare("SELECT v FROM meta WHERE k = ?").get("ro");
      roDb.close();

      return {
        env: {
          ROW_NAME: String(row?.name),
          RO_VAL: String(roRow?.v),
          OUTSIDE_CODE: tryOpenErrorCode(ctx, input.env.OUTSIDE_DB_PATH),
          SYMLINK_ESCAPE_CODE: tryOpenErrorCode(ctx, input.env.SYMLINK_DB_PATH),
          RO_WRITE_CODE: tryOpenErrorCode(ctx, input.env.RO_DB_PATH, { readOnly: false }),
          MEMORY_CODE: tryOpenErrorCode(ctx, ":memory:"),
          FILE_URI_CODE: tryOpenErrorCode(ctx, "file:" + input.env.GOOD_DB_PATH),
        },
      };
    });
  },
});
`,
    );

    const host = trackHost(
      createA4PluginWorkerHost({
        pluginId: "sqlite-guard-plugin",
        entryPath,
        grantedCapabilities: ["provider.beforeSpawn"],
        initialReadRoots: [approvedReadOnlyDir],
        initialWriteRoots: [approvedWriteDir],
      }),
    );

    const goodDbPath = NodePath.join(approvedWriteDir, "nested", "plugin.sqlite");
    const patch = await host.runBeforeSpawn({
      driver: "antigravity",
      cwd: pluginDir,
      args: [],
      env: {
        GOOD_DB_PATH: goodDbPath,
        RO_DB_PATH: seedReadOnlyDbPath,
        OUTSIDE_DB_PATH: NodePath.join(outsideDir, "unauthorized.sqlite"),
        SYMLINK_DB_PATH: NodePath.join(symlinkInsideApproved, "escaped.sqlite"),
      },
    });

    expect(patch?.env).toEqual({
      ROW_NAME: "alpha",
      RO_VAL: "yes",
      OUTSIDE_CODE: "ERR_ACCESS_DENIED",
      SYMLINK_ESCAPE_CODE: "ERR_ACCESS_DENIED",
      RO_WRITE_CODE: "ERR_ACCESS_DENIED",
      MEMORY_CODE: "ERR_ACCESS_DENIED",
      FILE_URI_CODE: "ERR_ACCESS_DENIED",
    });
  });

  it("kills a synchronous while(true){} loop without freezing the main thread and trips only that hook's circuit breaker", async () => {
    const pluginDir = await makeTempDir("a4-worker-hang-");
    const entryPath = NodePath.join(pluginDir, "index.mjs");
    await NodeFSP.writeFile(
      entryPath,
      `import { definePlugin } from "@a4/sdk";
export default definePlugin({
  setup(ctx) {
    ctx.harness.transformAcpInstructions(() => {
      ctx.logger.info("entering-infinite-loop");
      while (true) {}
    });
    ctx.provider.beforeSpawn("antigravity", () => ({
      appendArgs: ["--healthy-hook"],
    }));
  },
});
`,
    );

    let notifyLoopEntered: (() => void) | undefined;
    const makeLoopEnteredBarrier = () =>
      new Promise<void>((resolve) => {
        notifyLoopEntered = resolve;
      });

    const host = trackHost(
      createA4PluginWorkerHost({
        pluginId: "infinite-loop-plugin",
        entryPath,
        grantedCapabilities: ["harness.acp.instructions", "provider.beforeSpawn"],
        initialReadRoots: [],
        initialWriteRoots: [],
        transformTimeoutMs: 60,
        maxConsecutiveFailures: 2,
        callbacks: {
          logger: {
            info: (msg) => {
              if (msg === "entering-infinite-loop") {
                notifyLoopEntered?.();
              }
            },
            warn: () => {},
            error: () => {},
          },
        },
      }),
    );

    await host.start();

    const firstLoopBarrier = makeLoopEnteredBarrier();
    const firstCallPromise = host.runTransformAcpInstructions(SAMPLE_ACP_INPUT);
    await firstLoopBarrier;

    const mainThreadReadWhileWorkerSpun = await NodeFSP.readFile(entryPath, "utf8");
    expect(mainThreadReadWhileWorkerSpun).toContain("entering-infinite-loop");

    const firstFallback = await firstCallPromise;
    expect(firstFallback).toEqual({ sections: SAMPLE_ACP_INPUT.sections });
    expect(host.getConsecutiveFailures("harness.acp.instructions")).toBe(1);
    expect(host.isHookTripped("harness.acp.instructions")).toBe(false);

    const secondFallback = await host.runTransformAcpInstructions(SAMPLE_ACP_INPUT);
    expect(secondFallback).toEqual({ sections: SAMPLE_ACP_INPUT.sections });
    expect(host.getConsecutiveFailures("harness.acp.instructions")).toBe(2);
    expect(host.isHookTripped("harness.acp.instructions")).toBe(true);
    expect(host.isHookTripped("provider.beforeSpawn")).toBe(false);

    const healthyPatch = await host.runBeforeSpawn({
      driver: "antigravity",
      cwd: pluginDir,
      args: [],
      env: {},
    });
    expect(healthyPatch).toEqual({ appendArgs: ["--healthy-hook"] });
  });

  it("preserves 4-state transactional mutation outcomes across pre-commit, commit-entering, and post-commit hangs", async () => {
    const pluginDir = await makeTempDir("a4-worker-tx-plugin-");
    const brainDir = await makeTempDir("a4-worker-tx-brain-");
    const dbPath = NodePath.join(brainDir, "conversations.sqlite");

    const entryPath = NodePath.join(pluginDir, "index.mjs");
    await NodeFSP.writeFile(
      entryPath,
      `import * as path from "node:path";
import { definePlugin } from "@a4/sdk";

export default definePlugin({
  setup(ctx) {
    ctx.provider.onRewindByTimestamp("antigravity", (input, tx) => {
      if (input.sessionId === "decline-me") {
        return { status: "declined" };
      }
      if (input.sessionId === "hang-before-commit") {
        while (true) {}
      }
      if (input.sessionId === "hang-during-commit") {
        tx.markCommitEntering();
        while (true) {}
      }
      if (input.sessionId === "hang-after-commit") {
        tx.markCommitEntering();
        const db = ctx.sqlite.open(path.join(input.profileDirectory, "conversations.sqlite"));
        db.exec(
          "BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS rewound(session_id TEXT PRIMARY KEY, cutoff INTEGER); INSERT OR REPLACE INTO rewound VALUES ('s-committed', 777); COMMIT;",
        );
        db.close();
        tx.markCommitted();
        while (true) {}
      }
      return { status: "declined" };
    });

    ctx.provider.onFork("antigravity", (input) => {
      if (input.sourceSessionId === "legacy-v1-source") {
        return { handled: true, forked: true };
      }
      return { handled: false };
    });
  },
  teardown() {
    // Clean teardown hook supported on graceful disposal.
  },
});
`,
    );

    const host = trackHost(
      createA4PluginWorkerHost({
        pluginId: "tx-safety-plugin",
        entryPath,
        grantedCapabilities: ["provider.rewind.byTimestamp", "provider.fork.head"],
        initialReadRoots: [],
        initialWriteRoots: [brainDir],
        mutationTimeoutMs: 75,
        maxConsecutiveFailures: 5,
      }),
    );

    const beforeCommitOutcome = await host.runRewindByTimestamp({
      driver: "antigravity",
      sessionId: "hang-before-commit",
      profileDirectory: brainDir,
      beforeMs: 100,
      invocation: { operationId: "op-before" },
    });
    expect(beforeCommitOutcome.status).toBe("failed_before_commit");
    expect(host.getConsecutiveFailures("provider.rewind.byTimestamp")).toBe(1);

    const duringCommitOutcome = await host.runRewindByTimestamp({
      driver: "antigravity",
      sessionId: "hang-during-commit",
      profileDirectory: brainDir,
      beforeMs: 100,
      invocation: { operationId: "op-during" },
    });
    expect(duringCommitOutcome).toEqual({
      status: "recovery_required",
      operationId: "op-during",
      detail: expect.stringContaining("timed out"),
    });
    expect(host.getConsecutiveFailures("provider.rewind.byTimestamp")).toBe(2);

    const postCommitOutcome = await host.runRewindByTimestamp({
      driver: "antigravity",
      sessionId: "hang-after-commit",
      profileDirectory: brainDir,
      beforeMs: 777,
      invocation: { operationId: "op-after" },
    });
    expect(postCommitOutcome).toEqual({
      status: "committed",
      operationId: "op-after",
    });
    expect(host.getConsecutiveFailures("provider.rewind.byTimestamp")).toBe(0);

    const verifyDb = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const row = verifyDb
      .prepare("SELECT session_id, cutoff FROM rewound WHERE session_id = 's-committed'")
      .get();
    verifyDb.close();
    expect(row).toEqual({ session_id: "s-committed", cutoff: 777 });

    const legacyForkOutcome = await host.runForkHead({
      driver: "antigravity",
      sourceSessionId: "legacy-v1-source",
      targetSessionId: "legacy-v1-target",
      profileDirectory: brainDir,
      invocation: { operationId: "op-legacy-fork" },
    });
    expect(legacyForkOutcome).toEqual({
      status: "committed",
      operationId: "op-legacy-fork",
    });
  });
});
