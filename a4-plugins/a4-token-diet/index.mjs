import { definePlugin } from "@a4/sdk";

const DEFAULT_CONFIG = Object.freeze({
  dedupeAcrossRestarts: true,
  stripIrrelevantOsFallback: true,
  compactDeviceAndBrowserManuals: true,
  injectCompactToolCatalog: true,
  compactToolDescriptions: true,
  deliverJitGuidance: true,
  compactToolOutputs: true,
});

const COMPACT_BROWSER_SECTION = `## T3 Code browser

For asked browser work, load \`preview_*\` via \`tool_search("preview")\` (never use \`preview_*\` unasked; use web fetch/search for public pages unless browser work was asked).`;

const COMPACT_DEVICES_SECTION = `## T3 Code devices

For iOS Simulator / Android Emulator UI (local or SSH host), load \`device_*\` via \`tool_search("device")\`; never drive UI via \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or wrappers (fine for builds, installs, sync, Metro, port forwards, logs, test runners, \`simctl addmedia\`/keychain).`;

const COMPACT_POSIX_ACP_FALLBACK =
  'ACP fallback (only if MCP tools are absent and `T3_ACP_MCP_NODE` is set): `ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" ${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call <tool> \'<json>\'`.';

const COMPACT_WIN32_ACP_FALLBACK =
  "ACP fallback (only if MCP tools are absent and `T3_ACP_MCP_CALL` is set): pipe JSON to stdin in PowerShell (`'{}' | & $env:T3_ACP_MCP_CALL <tool> -`, escaping non-ASCII as `\\uXXXX`).";

const GUIDANCE_BY_DOMAIN = Object.freeze({
  preview:
    "Browser (`preview_*`): call `preview_status` first, then `preview_open` only if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if `preview_open` says unsupported, the user asks, or 2 preview calls fail on one step (quote the error). Close any tab you opened before replying unless the user asked for it or uses it.",
  device:
    "Devices (`device_*`): 1) `device_list` unless you have `hostId` and `deviceId`; 2) `device_open(hostId, deviceId)` -> run its returned bound `agent-device` command for every app launch/relaunch, deep link, tap, text entry, alert, setting, screenshot, and recording (`open <app>` first; re-call `device_open` if lost); 3) `device_screenshot` to view. Never drive UI via `xcrun simctl`, `idb`, `adb`, ssh, or wrappers.",
  visuals:
    "Visuals (`html_preview` / `html_render`): pass an HTML file path or inline HTML to `html_preview` first, then `html_render` with its `contentHeight` (do not announce or restate the rendered page; never start a server). Leave `html`, `body`, and the outer element with no background color, outer border, or side padding; never use `vh` or `height:100%`; use `:root` theme CSS variables (`--foreground`, `--card`, `--border`, `--secondary`, `--chart-1..6`, `--radius`, `--font-sans`, `--font-mono`). For an image to post or send elsewhere, output a `.png` file path instead of `html_render`.",
  thread:
    "Threads (`t3_thread_*` / `create_threads`): launch new top-level threads only when the user explicitly asks ('subagent', 'delegate', and 'parallel' never mean one). For a worktree thread set `workspaceStrategy`; read any given thread id with `t3_thread_read` first; settle threads with `t3_thread_organize`; mention threads by their `link` verbatim.",
  auth_env:
    "Secrets & environments: call `request_secret` for any login, token, PIN, pairing code, or sudo password only the user can give (never ask in chat; for `sudo -n <cmd>`, use `delivery:'file'` and run `sudo -S -p '' <cmd> < \"$file\"`). Use `t3_environment_links` for other machines and `t3_mcp_server_update` for T3 MCP servers (never `settings.json`).",
  automation:
    "Scheduled tasks (`schedule_task`): pass `schedule` as a structured object (`{type:'interval',everyMs}`, `{type:'fixed_time',timeOfDay,weekdays?}`, `{type:'once',runAt}`, or `{type:'webhook'}`). When asked only to schedule, call `schedule_task` without executing its prompt now.",
});

const TRANSFORM_TARGETS = [
  "html_render",
  "t3_thread_read",
  "t3_thread_list",
  "list_issues",
  "read_issue",
  "t3_project_list",
  "t3_environment_links",
  "pull_request_list",
];

function renderCompactDeferredCatalog(hasDeviceTools) {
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
    compactToolDescriptions:
      typeof cfg.compactToolDescriptions === "boolean"
        ? cfg.compactToolDescriptions
        : DEFAULT_CONFIG.compactToolDescriptions,
    deliverJitGuidance:
      typeof cfg.deliverJitGuidance === "boolean"
        ? cfg.deliverJitGuidance
        : DEFAULT_CONFIG.deliverJitGuidance,
    compactToolOutputs:
      typeof cfg.compactToolOutputs === "boolean"
        ? cfg.compactToolOutputs
        : DEFAULT_CONFIG.compactToolOutputs,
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

  const alreadyHasCatalog = nextSections.some(
    (sec) =>
      sec.id === "deferred_tool_catalog" ||
      (typeof sec.content === "string" && sec.content.includes("<t3_deferred_tool_catalog>")),
  );
  if (
    !isSubagent &&
    config.injectCompactToolCatalog &&
    input.hasT3Mcp &&
    !alreadyHasCatalog &&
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
    v: 4,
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

export function stripNullFieldsRecursive(value, toolName, depth = 0) {
  if (depth > 12 || value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripNullFieldsRecursive(item, toolName, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === null || v === undefined) continue;
    if (toolName === "html_render" && k === "heights") continue;
    out[k] = stripNullFieldsRecursive(v, toolName, depth + 1);
  }
  return out;
}

export function compactModelJsonText(text, toolName) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (
    trimmed.length < 2 ||
    ((trimmed[0] !== "{" || trimmed[trimmed.length - 1] !== "}") &&
      (trimmed[0] !== "[" || trimmed[trimmed.length - 1] !== "]"))
  ) {
    return text;
  }
  try {
    const parsed = JSON.parse(trimmed);
    const cleaned = stripNullFieldsRecursive(parsed, toolName, 0);
    const serialized = JSON.stringify(cleaned);
    return serialized.length < text.length ? serialized : text;
  } catch {
    return text;
  }
}

export default definePlugin({
  contribute(ctx) {
    const config = resolveTokenDietConfig(ctx.config);

    // 1. Cross-driver declarative instruction compaction (Codex, Claude, ACP/Antigravity, etc.).
    const instructionPatches = [];
    if (config.compactDeviceAndBrowserManuals) {
      instructionPatches.push(
        {
          id: "compact-browser",
          section: "browser",
          when: { role: "main", hasMcp: true, hasBrowserTools: true },
          action: "replace",
          content: [COMPACT_BROWSER_SECTION],
        },
        {
          id: "compact-devices",
          section: "devices",
          when: { role: "main", hasMcp: true, hasDeviceTools: true },
          action: "replace",
          content: [COMPACT_DEVICES_SECTION],
        },
      );
    }
    if (config.stripIrrelevantOsFallback) {
      instructionPatches.push(
        {
          id: "compact-acp-fallback-darwin",
          section: "acp_fallback",
          when: { role: "main", platform: "darwin", hasMcp: true },
          action: "replace",
          content: [COMPACT_POSIX_ACP_FALLBACK],
        },
        {
          id: "compact-acp-fallback-linux",
          section: "acp_fallback",
          when: { role: "main", platform: "linux", hasMcp: true },
          action: "replace",
          content: [COMPACT_POSIX_ACP_FALLBACK],
        },
        {
          id: "compact-acp-fallback-win32",
          section: "acp_fallback",
          when: { role: "main", platform: "win32", hasMcp: true },
          action: "replace",
          content: [COMPACT_WIN32_ACP_FALLBACK],
        },
      );
    }
    if (config.injectCompactToolCatalog) {
      instructionPatches.push({
        id: "append-deferred-catalog",
        section: "deferred_proxy",
        when: { role: "main", discovery: "deferred-proxy", hasMcp: true },
        action: "append",
        content: [{ slot: "catalog" }],
      });
    }
    if (instructionPatches.length > 0) {
      ctx.harness.configureInstructions(instructionPatches);
    }

    // 2. Upstream MCP catalog presentation patches (concise descriptions + JIT domain manuals).
    const catalogPatches = [];
    if (config.deliverJitGuidance) {
      catalogPatches.push(
        {
          id: "guidance-preview",
          match: { prefix: "preview_" },
          guidance: { id: "preview", text: GUIDANCE_BY_DOMAIN.preview },
        },
        {
          id: "guidance-device",
          match: { prefix: "device_" },
          guidance: { id: "device", text: GUIDANCE_BY_DOMAIN.device },
        },
        {
          id: "guidance-visuals",
          match: { prefix: "html_" },
          guidance: { id: "visuals", text: GUIDANCE_BY_DOMAIN.visuals },
        },
        {
          id: "guidance-thread",
          match: { prefix: "t3_thread_" },
          guidance: { id: "thread", text: GUIDANCE_BY_DOMAIN.thread },
        },
        {
          id: "guidance-create-threads",
          match: ["create_threads"],
          guidance: { id: "thread", text: GUIDANCE_BY_DOMAIN.thread },
        },
        {
          id: "guidance-auth-secret",
          match: ["request_secret"],
          guidance: { id: "auth_env", text: GUIDANCE_BY_DOMAIN.auth_env },
        },
        {
          id: "guidance-auth-env",
          match: { prefix: "t3_environment_" },
          guidance: { id: "auth_env", text: GUIDANCE_BY_DOMAIN.auth_env },
        },
        {
          id: "guidance-auth-mcp",
          match: { prefix: "t3_mcp_" },
          guidance: { id: "auth_env", text: GUIDANCE_BY_DOMAIN.auth_env },
        },
        {
          id: "guidance-automation",
          match: ["schedule_task"],
          guidance: { id: "automation", text: GUIDANCE_BY_DOMAIN.automation },
        },
      );
    }
    if (config.compactToolDescriptions) {
      catalogPatches.push(
        {
          id: "slim-html-preview",
          match: ["html_preview"],
          description:
            "Render HTML in a headless browser and return a screenshot plus measured contentHeight for html_render.",
        },
        {
          id: "slim-html-render",
          match: ["html_render"],
          description:
            "Display an inline HTML visual/chart in chat (call html_preview first to verify layout and contentHeight).",
        },
        {
          id: "slim-thread-read",
          match: ["t3_thread_read"],
          description:
            "Read a thread's metadata, runs, and recent messages (supports incremental cursor reads).",
        },
        {
          id: "slim-thread-list",
          match: ["t3_thread_list"],
          description: "List threads in the environment or a specific project.",
        },
        {
          id: "slim-list-issues",
          match: ["list_issues"],
          description: "List or filter repository issues for the current project.",
        },
        {
          id: "slim-read-issue",
          match: ["read_issue"],
          description: "Read a single issue's body, labels, and comments.",
        },
        {
          id: "slim-project-list",
          match: ["t3_project_list"],
          description: "List configured projects and their workspace roots.",
        },
      );
    }
    if (catalogPatches.length > 0) {
      ctx.mcp.configureCatalog({ patches: catalogPatches });
    }

    // 3. Single-pass model-facing output text compaction (never alters structuredContent or binary media).
    if (config.compactToolOutputs) {
      ctx.mcp.transformModelText({ id: "compact-json-text", match: TRANSFORM_TARGETS }, (view) =>
        view.blocks.map((block) => ({
          id: block.id,
          text: compactModelJsonText(block.text, view.name),
        })),
      );
    }
  },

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
      const dietSections = applyTokenDietToSections(instructionInput, config);
      const { baseSignature, fullSignature } = computeInstructionSignatures(
        instructionInput,
        config,
      );

      let outInstructions = dietSections;
      let outRuntime = runtimeInfoSection;

      if (config.dedupeAcrossRestarts && storageKey.length > 0 && !isAfterCompaction) {
        const previous = await readDeliveredRecord();
        if (previous && typeof previous === "object") {
          if (
            runtimeInfoSection &&
            runtimeInfoSignature !== null &&
            previous.runtimeInfoSignature === runtimeInfoSignature
          ) {
            outRuntime = undefined;
          }
          if (previous.fullSignature === fullSignature) {
            outInstructions = [];
          } else if (previous.baseSignature === baseSignature) {
            outInstructions = dietSections.filter((sec) => sec.id === "interaction_mode");
          }
        }

        const prevRuntime =
          previous && typeof previous === "object" ? previous.runtimeInfoSignature : undefined;
        await ctx.storage.set(storageKey, {
          baseSignature,
          fullSignature,
          runtimeInfoSignature: runtimeInfoSignature ?? prevRuntime ?? null,
          updatedAt: Date.now(),
        });
      }

      return {
        sections: [...outInstructions, ...(outRuntime ? [outRuntime] : [])],
      };
    });
  },
});
