import { definePlugin } from "@a4/sdk";

const DEFAULT_CONFIG = Object.freeze({
  dedupeAcrossRestarts: true,
  stripIrrelevantOsFallback: true,
  compactDeviceAndBrowserManuals: true,
  injectCompactToolCatalog: true,
});

const COMPACT_BROWSER_SECTION = `## T3 Code browser

For asked browser work, load \`preview_*\` via \`tool_search("preview")\` (never use \`preview_*\` unasked; use web fetch/search for public pages unless browser work was asked).`;

const COMPACT_DEVICES_SECTION = `## T3 Code devices

For iOS Simulator / Android Emulator UI (local or SSH host), load \`device_*\` via \`tool_search("device")\`; never drive UI via \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or wrappers (fine for builds, installs, sync, Metro, port forwards, logs, test runners, \`simctl addmedia\`/keychain).`;

const COMPACT_ORCHESTRATION_SECTION = `## T3 Code orchestration

Ordinary coding tasks need no T3 tools.
- Subagents: use your native tool for same-provider/model foreground work with no extra settings; use \`delegate_task\` (call \`orchestrator_capabilities\` once first; settings in \`target.options\`) for another provider/model, user-asked settings, \`isolation:"worktree"\`, or background work. Follow a running delegate's \`next\` without polling; stop unneeded delegates with \`task_cancel\`.
- Deferred tools (\`tool_search\` returns detailed usage guidance on first match):
  - Charts, trends, or asked inline visuals: \`tool_search("visuals")\` (\`html_preview\` -> \`html_render\`; \`.png\` path for images to post elsewhere).
  - Top-level threads (only when explicitly asked): \`tool_search("thread")\` (\`t3_thread_launch\` / \`create_threads\`); read any given thread id with \`t3_thread_read\` first and cite its \`link\` verbatim.
  - Secrets, sudo passwords, other machines, MCP config: \`tool_search("auth_env")\` (\`request_secret\`, \`t3_environment_links\`/\`t3_environment_link\`, \`t3_mcp_server_update\`; never ask secrets/pairing codes in chat or edit \`settings.json\`).
  - Recurring or timed schedules: \`tool_search("automation")\` (\`schedule_task\`).`;

const COMPACT_DEFERRED_PROXY_SECTION =
  'Deferred T3 tools: core orchestration tools, `tool_search`, and `tool_call` are declared directly. Fetch schemas and domain guidance via `tool_search("select:tool_a,tool_b")` or keyword search, then invoke via `tool_call({ name, arguments })`.';

const COMPACT_POSIX_ACP_FALLBACK =
  'ACP fallback (only if MCP tools are absent and `T3_ACP_MCP_NODE` is set): `ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" ${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call <tool> \'<json>\'`.';

const COMPACT_WIN32_ACP_FALLBACK =
  "ACP fallback (only if MCP tools are absent and `T3_ACP_MCP_CALL` is set): pipe JSON to stdin in PowerShell (`'{}' | & $env:T3_ACP_MCP_CALL <tool> -`, escaping non-ASCII as `\\uXXXX`).";

function renderCompactDeferredCatalog(hasDeviceTools) {
  // Strictly follows the All-or-Count Group Invariant: every family lists either ALL its tools or a count header.
  const lines = [
    'thread: 15 tools - tool_search("thread")',
    "worktree (3): t3_worktree_handoff, t3_worktree_list, t3_worktree_status",
    "project (6): t3_project_clone, t3_project_create, t3_project_delete, t3_project_list, t3_project_read, t3_project_update",
    'pull_requests: 18 tools - tool_search("pull_request")',
    "issues (8): comment_on_issue, create_issue, link_issue, list_issues, list_thread_issues, read_issue, set_issue_state, unlink_issue",
    'preview: 14 tools - tool_search("preview")',
    ...(hasDeviceTools
      ? ["device (4): device_close, device_list, device_open, device_screenshot"]
      : []),
    "visuals (2): html_preview, html_render",
    "automation (4): delete_scheduled_task, list_scheduled_tasks, run_scheduled_task_now, schedule_task",
    "auth_env (8): request_secret, t3_environment_link, t3_environment_links, t3_environment_preferences_update, t3_environment_read, t3_environment_unlink, t3_mcp_server_update, t3_mcp_servers_read",
  ];
  return `<t3_deferred_tool_catalog>\n${lines.join("\n")}\n</t3_deferred_tool_catalog>`;
}

/** Deterministic dual-32-bit FNV-1a hash (16 lowercase hex chars, zero Node builtins). */
export function fnv1a64Hex(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    h1 ^= code & 0xff;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (code >>> 8) ^ (code & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function resolveTokenDietConfig(rawConfig) {
  const cfg = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
  return {
    dedupeAcrossRestarts:
      typeof cfg.dedupeAcrossRestarts === "boolean"
        ? cfg.dedupeAcrossRestarts
        : DEFAULT_CONFIG.dedupeAcrossRestarts,
    stripIrrelevantOsFallback:
      typeof cfg.stripIrrelevantOsFallback === "boolean"
        ? cfg.stripIrrelevantOsFallback
        : DEFAULT_CONFIG.stripIrrelevantOsFallback,
    compactDeviceAndBrowserManuals:
      typeof cfg.compactDeviceAndBrowserManuals === "boolean"
        ? cfg.compactDeviceAndBrowserManuals
        : DEFAULT_CONFIG.compactDeviceAndBrowserManuals,
    injectCompactToolCatalog:
      typeof cfg.injectCompactToolCatalog === "boolean"
        ? cfg.injectCompactToolCatalog
        : DEFAULT_CONFIG.injectCompactToolCatalog,
  };
}

function stripWindowsFallbackParagraph(content) {
  return content.replace(/\s*On Windows, run `T3_ACP_MCP_CALL`[\s\S]*$/u, "").trim();
}

export function applyTokenDietToSections(input, config) {
  const isSubagent = input.subagent === true || input.sections.some((sec) => sec.id === "subagent");
  const hasDeferredProxy = input.sections.some((sec) => sec.id === "deferred_proxy");
  const nextSections = [];

  for (const section of input.sections) {
    if (isSubagent) {
      if (section.id === "interaction_mode" || section.id === "subagent") {
        nextSections.push(section);
      }
      continue;
    }
    if (section.id === "browser" && config.compactDeviceAndBrowserManuals) {
      nextSections.push({ id: section.id, content: COMPACT_BROWSER_SECTION });
      continue;
    }
    if (section.id === "devices" && config.compactDeviceAndBrowserManuals) {
      nextSections.push({ id: section.id, content: COMPACT_DEVICES_SECTION });
      continue;
    }
    if (
      section.id === "orchestration" &&
      config.compactDeviceAndBrowserManuals &&
      config.injectCompactToolCatalog
    ) {
      nextSections.push({ id: section.id, content: COMPACT_ORCHESTRATION_SECTION });
      continue;
    }
    if (section.id === "deferred_proxy" && config.injectCompactToolCatalog) {
      nextSections.push({ id: section.id, content: COMPACT_DEFERRED_PROXY_SECTION });
      continue;
    }
    if (section.id === "acp_fallback" && config.stripIrrelevantOsFallback) {
      if (input.platform === "win32") {
        nextSections.push({
          id: section.id,
          content: input.hasT3Mcp ? COMPACT_WIN32_ACP_FALLBACK : section.content,
        });
      } else {
        nextSections.push({
          id: section.id,
          content: input.hasT3Mcp
            ? COMPACT_POSIX_ACP_FALLBACK
            : stripWindowsFallbackParagraph(section.content),
        });
      }
      continue;
    }
    nextSections.push(section);
  }

  if (
    !isSubagent &&
    config.injectCompactToolCatalog &&
    input.hasT3Mcp &&
    !nextSections.some((sec) => sec.id === "deferred_tool_catalog") &&
    (hasDeferredProxy || input.sections.some((sec) => sec.id === "orchestration"))
  ) {
    nextSections.push({
      id: "deferred_tool_catalog",
      content: renderCompactDeferredCatalog(input.hasDeviceTools),
    });
  }

  return nextSections;
}

export function computeInstructionSignatures(input, config) {
  const isSubagent = input.subagent === true || input.sections.some((sec) => sec.id === "subagent");
  const hasDeferredProxy = input.sections.some((sec) => sec.id === "deferred_proxy");
  const basePayload = JSON.stringify({
    v: 2,
    driver: input.driver ?? "antigravity",
    hasT3Mcp: Boolean(input.hasT3Mcp),
    hasDeviceTools: Boolean(input.hasDeviceTools),
    subagent: isSubagent,
    hasDeferredProxy,
    platform: input.platform ?? "darwin",
    config,
  });
  const baseSignature = fnv1a64Hex(basePayload);
  const fullSignature = fnv1a64Hex(`${baseSignature}|mode:${input.interactionMode ?? "default"}`);
  return { baseSignature, fullSignature };
}

export default definePlugin({
  setup(ctx) {
    ctx.harness.transformAcpInstructions(async (input) => {
      const config = resolveTokenDietConfig(await ctx.getConfig());
      const sessionId =
        typeof input.sessionId === "string" && input.sessionId.trim().length > 0
          ? input.sessionId.trim()
          : typeof input.invocation?.threadId === "string" &&
              input.invocation.threadId.trim().length > 0
            ? input.invocation.threadId.trim()
            : "";
      const isAfterCompaction = input.invocation?.operationId === "compacted";
      const storageKey = sessionId.length > 0 ? `delivered:${sessionId}` : "";
      const inheritedFromId =
        typeof input.inheritedFromSessionId === "string" &&
        input.inheritedFromSessionId.trim().length > 0 &&
        input.inheritedFromSessionId.trim() !== sessionId
          ? input.inheritedFromSessionId.trim()
          : "";
      const inheritedStorageKey = inheritedFromId.length > 0 ? `delivered:${inheritedFromId}` : "";

      const readDeliveredRecord = async () => {
        if (!config.dedupeAcrossRestarts || storageKey.length === 0 || isAfterCompaction) {
          return null;
        }
        const own = await ctx.storage.get(storageKey);
        if (own && typeof own === "object") {
          return own;
        }
        if (inheritedStorageKey.length > 0) {
          const inherited = await ctx.storage.get(inheritedStorageKey);
          if (inherited && typeof inherited === "object") {
            await ctx.storage.set(storageKey, inherited);
            return inherited;
          }
        }
        return null;
      };

      const runtimeInfoSection = input.sections.find((sec) => sec.id === "runtime_info");
      const instructionSections = input.sections.filter((sec) => sec.id !== "runtime_info");
      const runtimeInfoSignature =
        runtimeInfoSection && typeof runtimeInfoSection.content === "string"
          ? fnv1a64Hex(runtimeInfoSection.content)
          : null;

      // Runtime-info-only check (e.g. mid-session model switch while instruction state is cached in memory)
      if (instructionSections.length === 0) {
        if (!runtimeInfoSection) {
          return { sections: [] };
        }
        if (config.dedupeAcrossRestarts && storageKey.length > 0 && !isAfterCompaction) {
          const previous = await readDeliveredRecord();
          if (
            previous &&
            typeof previous === "object" &&
            previous.runtimeInfoSignature === runtimeInfoSignature
          ) {
            return { sections: [] };
          }
          await ctx.storage.set(storageKey, {
            ...(previous && typeof previous === "object" ? previous : {}),
            runtimeInfoSignature,
          });
        }
        return { sections: [runtimeInfoSection] };
      }

      const instructionInput = { ...input, sections: instructionSections };
      const { baseSignature, fullSignature } = computeInstructionSignatures(
        instructionInput,
        config,
      );
      const previous = await readDeliveredRecord();
      const hasPrevious = Boolean(previous && typeof previous === "object");
      const includeRuntimeInfo =
        runtimeInfoSection !== undefined &&
        (!hasPrevious || previous.runtimeInfoSignature !== runtimeInfoSignature);
      const nextRuntimeInfoSignature =
        runtimeInfoSignature ?? (hasPrevious ? previous.runtimeInfoSignature : undefined);

      if (hasPrevious) {
        if (previous.fullSignature === fullSignature) {
          if (includeRuntimeInfo) {
            await ctx.storage.set(storageKey, {
              ...previous,
              runtimeInfoSignature: nextRuntimeInfoSignature,
            });
            return { sections: [runtimeInfoSection] };
          }
          return { sections: [] };
        }
        if (
          previous.baseSignature === baseSignature &&
          previous.interactionMode !== input.interactionMode
        ) {
          const modeSections = instructionSections.filter((sec) => sec.id === "interaction_mode");
          if (modeSections.length > 0) {
            await ctx.storage.set(storageKey, {
              baseSignature,
              fullSignature,
              interactionMode: input.interactionMode,
              ...(nextRuntimeInfoSignature !== undefined
                ? { runtimeInfoSignature: nextRuntimeInfoSignature }
                : {}),
            });
            return {
              sections: includeRuntimeInfo ? [...modeSections, runtimeInfoSection] : modeSections,
            };
          }
        }
      }

      const transformed = applyTokenDietToSections(instructionInput, config);
      if (config.dedupeAcrossRestarts && storageKey.length > 0) {
        await ctx.storage.set(storageKey, {
          baseSignature,
          fullSignature,
          interactionMode: input.interactionMode,
          ...(nextRuntimeInfoSignature !== undefined
            ? { runtimeInfoSignature: nextRuntimeInfoSignature }
            : {}),
        });
      }
      return {
        sections: includeRuntimeInfo ? [...transformed, runtimeInfoSection] : transformed,
      };
    });
  },
});
