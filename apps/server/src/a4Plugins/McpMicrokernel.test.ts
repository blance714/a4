// oxlint-disable effecttsgo/node-builtin-import -- Test copies official plugins into temp directories to exercise real Node worker_threads sandboxes.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, describe, expect, it } from "@effect/vitest";

import type { A4BaseMcpToolDescriptor } from "./McpCatalogCompiler.ts";
import {
  compileA4CatalogForSession,
  compileA4HarnessInstructions,
  resolveA4SessionSkillDefault,
  setA4BaseMcpToolsProvider,
  setA4McpPluginManagerOverride,
} from "./McpPluginRuntime.ts";
import { createA4PluginManager, type A4PluginManager } from "./PluginManager.ts";
import { make as makeToolExposure } from "../mcp/McpToolExposure.ts";
import * as Effect from "effect/Effect";

const REPO_ROOT = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../../..",
);
const ORCHESTRATION_SRC = NodePath.join(REPO_ROOT, "a4-plugins", "a4-orchestration");
const TOKEN_DIET_SRC = NodePath.join(REPO_ROOT, "a4-plugins", "a4-token-diet");

const BASE_UPSTREAM_TOOLS: ReadonlyArray<A4BaseMcpToolDescriptor> = [
  {
    name: "orchestrator_capabilities",
    description: "Inspect available models and options.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "delegate_task",
    description: "Delegate a task to a child agent.",
    inputSchema: { type: "object", properties: { task: { type: "string" } } },
  },
  {
    name: "task_status",
    description: "Read delegated task status.",
    inputSchema: { type: "object", properties: { taskId: { type: "string" } } },
  },
  {
    name: "task_cancel",
    description: "Cancel a delegated task.",
    inputSchema: { type: "object", properties: { taskId: { type: "string" } } },
  },
  {
    name: "preview_status",
    description: "Inspect shared browser preview tab.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "html_render",
    description: "Very long verbose upstream description for html_render tool.",
    inputSchema: { type: "object", properties: { html: { type: "string" } } },
  },
  {
    name: "t3_thread_read",
    description: "Very long verbose upstream description for t3_thread_read tool.",
    inputSchema: { type: "object", properties: { threadId: { type: "string" } } },
  },
  {
    name: "list_issues",
    description: "Very long verbose upstream description for list_issues tool.",
    inputSchema: { type: "object", properties: {} },
  },
];

const tempDirs: Array<string> = [];
const managers: Array<A4PluginManager> = [];

async function setupPluginDir(pluginSources: ReadonlyArray<readonly [string, string]>) {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "a4-microkernel-test-"));
  tempDirs.push(root);
  const pluginsDir = NodePath.join(root, "plugins");
  await NodeFSP.mkdir(pluginsDir, { recursive: true });
  for (const [slotName, srcDir] of pluginSources) {
    await NodeFSP.cp(srcDir, NodePath.join(pluginsDir, slotName), { recursive: true });
  }
  const manager = createA4PluginManager({
    homeDir: root,
    dataRootDir: NodePath.join(root, "data"),
    enableNodePermissionFlag: true,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  managers.push(manager);
  await manager.loadFromDirectory(pluginsDir);
  return manager;
}

afterEach(async () => {
  setA4McpPluginManagerOverride(undefined);
  setA4BaseMcpToolsProvider(undefined);
  while (managers.length > 0) {
    const m = managers.pop();
    if (m) await m.dispose().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await NodeFSP.rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

describe("A4 microkernel + orthogonal official plugins", () => {
  it("preserves 100% vanilla upstream defaults when no plugins are loaded", async () => {
    const manager = await setupPluginDir([]);
    setA4McpPluginManagerOverride(manager);
    setA4BaseMcpToolsProvider(() => BASE_UPSTREAM_TOOLS);

    const catalog = compileA4CatalogForSession({
      baseTools: BASE_UPSTREAM_TOOLS,
      context: {
        role: "main",
        driver: "antigravity",
        discovery: "deferred-proxy",
        platform: "darwin",
        hasMcp: true,
        hasBrowserTools: true,
        hasDeviceTools: true,
      },
    });
    expect(catalog).toBeUndefined();

    const skillDefault = resolveA4SessionSkillDefault({
      role: "subagent",
      driver: "codex",
      discovery: "full",
      hasMcp: true,
      discoveredSkillNames: ["test-t3-app", "a4-plugin"],
      baseDisabledSkills: [],
    });
    expect(skillDefault).toBeUndefined();

    const exposure = makeToolExposure(
      () => BASE_UPSTREAM_TOOLS,
      () => Effect.void,
    );
    expect(exposure.isListed("s1", "delegate_task", "deferred-proxy", { catalog })).toBe(true);
    expect(exposure.isListed("s1", "agent_run", "deferred-proxy", { catalog })).toBe(false);
  });

  it("runs a4-orchestration alone in isolated tool lane with aliases, follow-up reuse, skill_load, and subagent skill deferral", async () => {
    const manager = await setupPluginDir([["a4-orchestration", ORCHESTRATION_SRC]]);
    setA4McpPluginManagerOverride(manager);
    setA4BaseMcpToolsProvider(() => BASE_UPSTREAM_TOOLS);

    const mainCatalog = compileA4CatalogForSession({
      baseTools: BASE_UPSTREAM_TOOLS,
      context: {
        role: "main",
        driver: "antigravity",
        discovery: "deferred-proxy",
        platform: "darwin",
        hasMcp: true,
        hasBrowserTools: true,
        hasDeviceTools: true,
      },
    });
    expect(mainCatalog).toBeDefined();
    expect(mainCatalog!.pluginToolsByName.has("agent_run")).toBe(true);
    expect(mainCatalog!.pluginToolsByName.has("agent_cancel")).toBe(true);
    expect(mainCatalog!.pluginToolsByName.has("skill_load")).toBe(true);
    expect(mainCatalog!.explain("delegate_task")).toMatchObject({
      visibility: "hidden",
      visibilityOwner: "a4-orchestration",
    });
    expect(mainCatalog!.explain("agent_run")).toMatchObject({
      source: "plugin",
      visibility: "eager",
    });
    expect(mainCatalog!.pluginToolsByName.get("skill_load")?.annotations.readOnlyHint).toBe(true);
    expect(mainCatalog!.pluginToolsByName.get("agent_run")?.annotations.destructiveHint).toBe(true);

    // Subagent sees skill_load eagerly, does NOT receive agent_run, and defers eager skills.
    const subCatalog = compileA4CatalogForSession({
      baseTools: BASE_UPSTREAM_TOOLS,
      context: {
        role: "subagent",
        driver: "codex",
        discovery: "full",
        platform: "darwin",
        hasMcp: true,
        hasBrowserTools: false,
        hasDeviceTools: false,
      },
    });
    expect(subCatalog?.pluginToolsByName.has("agent_run")).toBe(false);
    expect(subCatalog?.pluginToolsByName.has("skill_load")).toBe(true);
    expect(subCatalog?.sessionSkillDefault).toMatchObject({
      delivery: "on-demand",
      via: "skill_load",
    });

    const subSkills = resolveA4SessionSkillDefault({
      role: "subagent",
      driver: "codex",
      discovery: "full",
      hasMcp: true,
      discoveredSkillNames: ["test-t3-app", "a4-plugin"],
      baseDisabledSkills: [],
    });
    expect(subSkills?.disabledSkills).toEqual(["a4-plugin", "test-t3-app"]);
    expect(subSkills?.via).toBe("skill_load");

    // Main thread keeps eager skills untouched.
    expect(
      resolveA4SessionSkillDefault({
        role: "main",
        driver: "codex",
        discovery: "full",
        hasMcp: true,
        discoveredSkillNames: ["test-t3-app"],
        baseDisabledSkills: [],
      }),
    ).toBeUndefined();

    // Execute agent_run (new delegation + follow-up reuse) and agent_cancel in the real tool worker!
    const aliases = new Map<string, { taskId: string; revision: string }>();
    const delegateCalls: Array<Record<string, unknown>> = [];
    const sendCalls: Array<Record<string, unknown>> = [];
    const cancelCalls: Array<Record<string, unknown>> = [];

    const mockOnOperation = async (operation: string, payload: Record<string, unknown>) => {
      if (operation === "orchestration.capabilities") {
        return {
          items: [
            {
              providerInstanceId: "codex",
              driver: "codex",
              model: "gpt-5.6-sol",
              label: "GPT-5.6 Sol",
              canRunChildTask: true,
              options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh"] }],
            },
          ],
        };
      }
      if (operation === "orchestration.resolve") {
        const entry = aliases.get(String(payload.alias));
        if (!entry) {
          throw Object.assign(new Error("Unknown alias"), { code: "task_not_found" });
        }
        return { ...entry, alias: String(payload.alias) };
      }
      if (operation === "orchestration.delegate") {
        delegateCalls.push(payload);
        const alias = String(payload.alias);
        aliases.set(alias, { taskId: "node:task-1", revision: "rev-1" });
        return {
          reason: "terminal",
          task: {
            taskId: "node:task-1",
            revision: "rev-1",
            alias,
            status: "completed",
            canFollowUp: true,
            model: "gpt-5.6-sol",
            summary: "First run complete",
          },
        };
      }
      if (operation === "orchestration.send") {
        sendCalls.push(payload);
        return {
          reason: "terminal",
          task: {
            taskId: "node:task-2",
            revision: "rev-2",
            alias: "sol-1",
            status: "completed",
            canFollowUp: true,
            model: "gpt-5.6-sol",
            summary: "Follow-up reused context",
          },
        };
      }
      if (operation === "orchestration.cancel") {
        cancelCalls.push(payload);
        return { taskId: "node:task-1", status: "cancelled", cancelled: true };
      }
      if (operation === "skills.list") {
        return {
          items: [
            { skillId: "sk_1", name: "a4-plugin", description: "Build A4 plugins", hasFile: true },
            {
              skillId: "sk_2",
              name: "lark-doc",
              description: "飞书云文档内容读写",
              hasFile: true,
            },
          ],
        };
      }
      if (operation === "skills.read") {
        return { name: "lark-doc", content: "# Lark Doc Guide", truncated: false };
      }
      throw new Error(`Unexpected op: ${operation}`);
    };

    const firstRun = await manager.runMcpTool({
      pluginId: "a4-orchestration",
      name: "agent_run",
      input: { model: "codex/gpt-5.6-sol", effort: "max", task: "Inspect kernel" },
      deadlineMs: 30_000,
      allowedOperations: [
        "orchestration.capabilities",
        "orchestration.delegate",
        "orchestration.resolve",
        "orchestration.send",
      ],
      onOperation: mockOnOperation,
    });
    expect(firstRun).toEqual({
      ok: true,
      data: {
        id: "sol-1",
        status: "completed",
        model: "gpt-5.6-sol",
        summary: "First run complete",
      },
    });
    // Effort "max" clamped to "xhigh" for gpt-5.6-sol!
    expect(delegateCalls[0]?.target).toMatchObject({
      providerInstanceId: "codex",
      model: "gpt-5.6-sol",
      options: { reasoningEffort: "xhigh" },
    });

    const followUp = await manager.runMcpTool({
      pluginId: "a4-orchestration",
      name: "agent_run",
      input: { id: "sol-1", task: "Check next 60 lines" },
      deadlineMs: 30_000,
      allowedOperations: [
        "orchestration.capabilities",
        "orchestration.delegate",
        "orchestration.resolve",
        "orchestration.send",
      ],
      onOperation: mockOnOperation,
    });
    expect(followUp).toEqual({
      ok: true,
      data: {
        id: "sol-1",
        status: "completed",
        reused: true,
        model: "gpt-5.6-sol",
        summary: "Follow-up reused context",
      },
    });
    expect(sendCalls).toHaveLength(1);

    const cancelled = await manager.runMcpTool({
      pluginId: "a4-orchestration",
      name: "agent_cancel",
      input: { id: "sol-1", reason: "No longer needed" },
      deadlineMs: 15_000,
      allowedOperations: ["orchestration.resolve", "orchestration.cancel"],
      onOperation: mockOnOperation,
    });
    expect(cancelled).toEqual({
      ok: true,
      data: { id: "sol-1", taskId: "node:task-1", status: "cancelled", cancelled: true },
    });
    expect(cancelCalls).toHaveLength(1);

    const loadedSkill = await manager.runMcpTool({
      pluginId: "a4-orchestration",
      name: "skill_load",
      input: { name: "lark-doc" },
      deadlineMs: 15_000,
      allowedOperations: ["skills.list", "skills.read"],
      onOperation: mockOnOperation,
    });
    expect(loadedSkill).toEqual({
      ok: true,
      data: {
        matched: [{ name: "lark-doc", description: "飞书云文档内容读写" }],
        loaded: { name: "lark-doc", content: "# Lark Doc Guide" },
      },
    });
  });

  it.effect("runs a4-token-diet alone and composes orthogonally with a4-orchestration", () =>
    Effect.gen(function* () {
      const dietOnly = yield* Effect.promise(() =>
        setupPluginDir([["a4-token-diet", TOKEN_DIET_SRC]]),
      );
      setA4McpPluginManagerOverride(dietOnly);
      setA4BaseMcpToolsProvider(() => BASE_UPSTREAM_TOOLS);

      const dietCatalog = compileA4CatalogForSession({
        baseTools: BASE_UPSTREAM_TOOLS,
        context: {
          role: "main",
          driver: "codex",
          discovery: "full",
          platform: "darwin",
          hasMcp: true,
          hasBrowserTools: true,
          hasDeviceTools: true,
        },
      });
      expect(dietCatalog).toBeDefined();
      // Diet alone never registers agent_run or hides delegate_task!
      expect(dietCatalog!.pluginToolsByName.size).toBe(0);
      expect(dietCatalog!.explain("delegate_task").visibility).toBe("default");
      expect(dietCatalog!.toolsByName.get("html_render")?.description).toContain(
        "Display an inline HTML visual/chart",
      );
      expect(dietCatalog!.toolsByName.get("html_render")?.guidances.length).toBeGreaterThan(0);

      const exposure = makeToolExposure(
        () => BASE_UPSTREAM_TOOLS,
        () => Effect.void,
      );
      const options = { mode: "deferred-proxy", catalog: dietCatalog } as const;
      const select = "select:html_render";
      const plain = yield* exposure.search("diet", select, options);
      const guided = yield* exposure.searchWithGuidance("diet", select, options);
      expect(guided.tools).toEqual(plain.tools);
      expect(guided.guidance).toBeTruthy();
      expect(Buffer.byteLength(JSON.stringify(guided))).toBeLessThanOrEqual(8000);
      expect(yield* exposure.searchWithGuidance("diet", select, options)).toEqual(plain);
      expect(exposure.isListed("diet", "t3_submit_output", "deferred-proxy", options)).toBe(true);

      // transformModelText compacts null fields & htmlRender heights on text blocks only.
      const tx = dietCatalog!.textTransformsByTool.get("html_render")?.[0];
      expect(tx).toBeDefined();
      const transformed = yield* Effect.promise(() =>
        dietOnly.runTransformModelText({
          pluginId: tx!.pluginId,
          handlerId: tx!.handlerId,
          view: {
            name: "html_render",
            blocks: [
              {
                id: "0",
                text: JSON.stringify({
                  rendered: true,
                  error: null,
                  heights: { desktop: 420, mobile: 580 },
                  nested: { ok: true, empty: null },
                }),
              },
            ],
          },
        }),
      );
      expect(JSON.parse(transformed[0]!.text)).toEqual({
        rendered: true,
        nested: { ok: true },
      });

      // Now test BOTH plugins loaded together!
      const both = yield* Effect.promise(() =>
        setupPluginDir([
          ["a4-orchestration", ORCHESTRATION_SRC],
          ["a4-token-diet", TOKEN_DIET_SRC],
        ]),
      );
      setA4McpPluginManagerOverride(both);

      const combined = compileA4HarnessInstructions({
        context: {
          role: "main",
          driver: "antigravity",
          discovery: "deferred-proxy",
          platform: "darwin",
          hasMcp: true,
          hasBrowserTools: true,
          hasDeviceTools: true,
        },
        baseSections: [
          { id: "browser", content: "Long vanilla browser text" },
          { id: "devices", content: "Long vanilla device text" },
          { id: "orchestration", content: "Long vanilla orchestration text" },
          { id: "deferred_proxy", content: "Vanilla deferred proxy text" },
          { id: "acp_fallback", content: "Vanilla POSIX + Windows fallback text" },
        ],
        slots: {
          catalog:
            "<t3_deferred_tool_catalog>\nvisuals (2): html_preview, html_render\n</t3_deferred_tool_catalog>",
        },
      });
      expect(combined).toBeDefined();
      const byId = new Map(combined!.sections.map((s) => [s.id, s.content]));
      expect(byId.get("orchestration")).toContain("agent_run");
      expect(byId.get("browser")).toContain('tool_search("preview")');
      expect(byId.get("devices")).toContain('tool_search("device")');
      expect(byId.get("deferred_proxy")).toContain("agent_run");
      expect(byId.get("deferred_proxy")).toContain("<t3_deferred_tool_catalog>");
      expect(byId.get("acp_fallback")).not.toContain("PowerShell");
    }),
  );
});
