import { definePlugin } from "@a4/sdk";

const DEFAULT_WAIT_MS = 120_000;
const MAX_WAIT_MS = 300_000;
const ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;
const LATIN_RE = /[A-Za-z0-9]+/gu;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

const EFFORT_LADDER = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_RANK = new Map(EFFORT_LADDER.map((level, idx) => [level, idx]));

let keyCounter = 0;
function nextKey(prefix) {
  keyCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${keyCounter.toString(36)}`;
}

function resolveConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const waitMs =
    typeof cfg.defaultWaitMs === "number" && Number.isFinite(cfg.defaultWaitMs)
      ? Math.max(0, Math.min(MAX_WAIT_MS, Math.trunc(cfg.defaultWaitMs)))
      : DEFAULT_WAIT_MS;
  return {
    defaultWaitMs: waitMs,
    deferSubagentSkills:
      typeof cfg.deferSubagentSkills === "boolean" ? cfg.deferSubagentSkills : true,
    hideLegacyOrchestrationTools:
      typeof cfg.hideLegacyOrchestrationTools === "boolean"
        ? cfg.hideLegacyOrchestrationTools
        : true,
  };
}

function deriveAliasPrefix(modelSpec, fallbackDriver) {
  const raw = (modelSpec || fallbackDriver || "agent").trim();
  const slashIdx = raw.lastIndexOf("/");
  const slug = slashIdx >= 0 ? raw.slice(slashIdx + 1) : raw;
  const tokens = slug
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((tok) => tok.length > 0 && !/^\d+$/u.test(tok) && !/^v?\d/u.test(tok));
  const preferred =
    tokens.length > 0
      ? tokens[tokens.length - 1]
      : (fallbackDriver || "agent").toLowerCase().replace(/[^a-z0-9]/gu, "");
  const cleaned = (preferred || "agent").slice(0, 16);
  return /^[a-z0-9]/u.test(cleaned) ? cleaned : "agent";
}

function normalizeModelSpec(modelInput) {
  if (typeof modelInput !== "string") return { providerHint: undefined, modelHint: undefined };
  const trimmed = modelInput.trim();
  if (trimmed.length === 0) return { providerHint: undefined, modelHint: undefined };
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
    return {
      providerHint: trimmed.slice(0, slashIdx).trim(),
      modelHint: trimmed.slice(slashIdx + 1).trim(),
    };
  }
  return { providerHint: undefined, modelHint: trimmed };
}

function clampEffortValue(requested, allowedValues) {
  const strValues = allowedValues.filter((v) => typeof v === "string");
  if (strValues.length === 0) return undefined;
  const reqLower = requested.toLowerCase();
  const exact = strValues.find((v) => v.toLowerCase() === reqLower);
  if (exact !== undefined) return exact;

  const targetRank = EFFORT_RANK.get(reqLower);
  if (targetRank === undefined) return strValues[0];
  let best = strValues[0];
  let bestDist = Number.POSITIVE_INFINITY;
  for (const val of strValues) {
    const rank = EFFORT_RANK.get(val.toLowerCase());
    if (rank === undefined) continue;
    const dist = Math.abs(rank - targetRank);
    if (dist < bestDist) {
      bestDist = dist;
      best = val;
    }
  }
  return best;
}

function buildModelOptions(matchedCapability, effort, explicitOptions) {
  const merged = {};
  if (typeof effort === "string" && effort.trim().length > 0 && matchedCapability) {
    const optDef = (matchedCapability.options || []).find(
      (opt) =>
        opt.id === "reasoningEffort" ||
        opt.id === "thought_level" ||
        opt.id === "effort" ||
        opt.id === "thinkingEffort",
    );
    if (optDef && Array.isArray(optDef.values)) {
      const clamped = clampEffortValue(effort.trim(), optDef.values);
      if (clamped !== undefined) {
        merged[optDef.id] = clamped;
      }
    }
  }
  if (explicitOptions && typeof explicitOptions === "object" && !Array.isArray(explicitOptions)) {
    for (const [k, v] of Object.entries(explicitOptions)) {
      if (typeof v === "string" || typeof v === "boolean" || typeof v === "number") {
        merged[k] = v;
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function selectCapabilityMatch(items, providerHint, modelHint) {
  const runnable = items.filter((item) => item.canRunChildTask !== false);
  const pool = runnable.length > 0 ? runnable : items;
  const pLower = providerHint?.toLowerCase();
  const mLower = modelHint?.toLowerCase();

  const matchesProvider = (item) =>
    !pLower ||
    item.driver.toLowerCase() === pLower ||
    item.providerInstanceId.toLowerCase() === pLower ||
    item.providerInstanceId.toLowerCase().startsWith(`${pLower}:`);

  const providerFiltered = pool.filter(matchesProvider);
  const candidates = providerFiltered.length > 0 ? providerFiltered : pool;
  if (!mLower) return candidates[0];

  const exactModel = candidates.find((item) => item.model.toLowerCase() === mLower);
  if (exactModel) return exactModel;

  const exactLabel = candidates.find((item) => item.label.toLowerCase() === mLower);
  if (exactLabel) return exactLabel;

  const suffixOrContains = candidates.find(
    (item) =>
      item.model.toLowerCase().includes(mLower) || item.label.toLowerCase().includes(mLower),
  );
  return suffixOrContains ?? candidates[0];
}

function resolveWaitMs(rawWait, defaultWaitMs, remainingMs) {
  let desired;
  if (rawWait === undefined || rawWait === "auto") {
    desired = defaultWaitMs;
  } else if (rawWait === false) {
    desired = 0;
  } else if (rawWait === true) {
    desired = defaultWaitMs;
  } else if (typeof rawWait === "number" && Number.isFinite(rawWait)) {
    desired = Math.max(0, Math.min(MAX_WAIT_MS, Math.trunc(rawWait)));
  } else {
    desired = defaultWaitMs;
  }
  if (desired === 0) return 0;
  const safeRemaining = Math.max(0, remainingMs - 1500);
  return Math.min(desired, safeRemaining);
}

function formatAgentRunOutput(alias, observation, reused) {
  const snap = observation.task;
  const out = {
    id: alias ?? snap.alias ?? snap.taskId,
    status: snap.status,
    ...(reused ? { reused: true } : {}),
    ...(snap.model ? { model: snap.model } : {}),
    ...(snap.executedModel ? { executedModel: snap.executedModel } : {}),
    ...(snap.summary ? { summary: snap.summary } : {}),
    ...(snap.link ? { link: snap.link } : {}),
    ...(snap.hasPendingQuestion ? { hasPendingQuestion: true } : {}),
    ...(snap.pendingApproval ? { pendingApproval: snap.pendingApproval } : {}),
  };
  return out;
}

function tokenizeSkillQuery(text) {
  const tokens = [];
  for (const m of text.matchAll(LATIN_RE)) {
    const lower = m[0].toLowerCase();
    tokens.push(lower);
  }
  for (const m of text.matchAll(CJK_RE)) {
    const chars = Array.from(m[0]);
    for (let i = 0; i < chars.length; i += 1) {
      tokens.push(chars[i]);
      if (i + 1 < chars.length) {
        tokens.push(`${chars[i]}${chars[i + 1]}`);
      }
    }
  }
  return Array.from(new Set(tokens));
}

function scoreSkillItem(skill, queryTokens, rawLower) {
  const nameLower = skill.name.toLowerCase();
  const descLower = (skill.description || "").toLowerCase();
  let score = 0;
  if (nameLower === rawLower) score += 200;
  else if (nameLower.startsWith(rawLower)) score += 80;
  else if (nameLower.includes(rawLower)) score += 45;

  for (const tok of queryTokens) {
    if (nameLower.includes(tok)) score += 12;
    if (descLower.includes(tok)) score += 4;
  }
  return score;
}

const ORCHESTRATION_INSTRUCTIONS = `## T3 Code orchestration

Ordinary coding tasks need no T3 tools.
- Subagents: use your native tool for same-provider/model foreground work with no extra settings; use \`agent_run\` for another provider/model (\`model:"provider/model"\` + \`effort\`; no capabilities pre-call needed), \`isolation:"worktree"\`, or background work (\`wait:false\`; default \`wait:"auto"\` waits up to 120s). Reuse a returned short \`id\` (e.g. \`"sol-1"\`) in \`agent_run\` to send follow-ups and preserve context/KV cache; stop unneeded runs with \`agent_cancel\` and never poll running background agents.
- Skills & deferred tools:
  - On-demand skills: call \`skill_load\` with \`name\` or \`query\` to load \`SKILL.md\` instructions.
  - Charts, trends, or asked inline visuals: \`tool_search("visuals")\` (\`html_preview\` -> \`html_render\`; \`.png\` path for images to post elsewhere).
  - Top-level threads (only when explicitly asked): \`tool_search("thread")\` (\`t3_thread_launch\` / \`create_threads\`); read any given thread id with \`t3_thread_read\` first and cite its \`link\` verbatim.
  - Secrets, sudo passwords, other machines, MCP config: \`tool_search("auth_env")\` (\`request_secret\`, \`t3_environment_links\`/\`t3_environment_link\`, \`t3_mcp_server_update\`; never ask secrets/pairing codes in chat or edit \`settings.json\`).
  - Recurring or timed schedules: \`tool_search("automation")\` (\`schedule_task\`).`;

export default definePlugin({
  contribute(ctx) {
    const config = resolveConfig(ctx.config);

    ctx.mcp.registerTool({
      name: "agent_run",
      description:
        'Start a new subagent or continue an existing one by short id (e.g. "sol-1"). Resolves model/effort directly and waits up to 120s by default (set wait:false for immediate background launch).',
      inputSchema: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description:
              'Short handle of an existing subagent to continue (e.g. "sol-1"), or a desired short handle for a new one.',
          },
          task: {
            type: "string",
            description: "Task prompt for a new subagent, or follow-up message for an existing id.",
          },
          model: {
            type: "string",
            description:
              'Target model as "provider/model" or slug (e.g. "codex/gpt-5.4", "antigravity/gemini-4-neon").',
          },
          effort: {
            type: "string",
            enum: ["low", "medium", "high", "xhigh", "max"],
            description: "Unified reasoning/thinking effort level.",
          },
          title: { type: "string", description: "Short human-readable task title." },
          role: {
            type: "string",
            enum: ["implementation", "research", "review", "design", "test", "general"],
          },
          isolation: { type: "string", enum: ["shared", "worktree"] },
          runtimeMode: {
            type: "string",
            enum: ["inherit", "approval-required", "auto-accept-edits", "auto", "full-access"],
          },
          interactionMode: { type: "string", enum: ["inherit", "default", "plan"] },
          mode: {
            type: "string",
            enum: ["auto", "steer", "queue"],
            description: "Follow-up delivery mode when continuing an existing subagent.",
          },
          freshContext: {
            type: "boolean",
            description: "Start a fresh context window when continuing an existing subagent.",
          },
          wait: {
            anyOf: [{ type: "boolean" }, { type: "number" }, { type: "string", enum: ["auto"] }],
            description:
              '"auto" (default, waits up to 120s), false (background immediately), or wait milliseconds.',
          },
          options: {
            type: "object",
            description: "Explicit provider-specific model options overriding effort.",
          },
          clientRequestId: { type: "string" },
        },
        required: ["task"],
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          status: { type: "string" },
          reused: { type: "boolean" },
          model: { type: "string" },
          executedModel: { type: "string" },
          summary: { type: "string" },
          link: { type: "string" },
          hasPendingQuestion: { type: "boolean" },
          pendingApproval: { type: "string" },
        },
        required: ["id", "status"],
        additionalProperties: false,
      },
      operations: [
        "orchestration.capabilities",
        "orchestration.delegate",
        "orchestration.resolve",
        "orchestration.send",
        "orchestration.taskStatus",
      ],
      deadlineMs: 300_000,
      requestIdParameter: "clientRequestId",
      async execute(input, call) {
        const taskText = typeof input.task === "string" ? input.task.trim() : "";
        if (taskText.length === 0) {
          return { ok: false, code: "invalid_request", message: "task must be a non-empty string" };
        }
        const rawId = typeof input.id === "string" ? input.id.trim() : "";
        if (rawId.length > 0 && !ALIAS_RE.test(rawId)) {
          return {
            ok: false,
            code: "invalid_request",
            message: `Invalid short handle "${rawId}". Use alphanumeric/dash/underscore (max 32 chars).`,
          };
        }

        const reqKey =
          typeof input.clientRequestId === "string" && input.clientRequestId.trim().length > 0
            ? input.clientRequestId.trim()
            : nextKey("agent-run");

        const waitMs = resolveWaitMs(input.wait, config.defaultWaitMs, call.remainingMs());

        // 1. If id was provided, check whether it resolves to an existing subagent first.
        if (rawId.length > 0) {
          let existingRef;
          try {
            existingRef = await call.operations.orchestration.resolve({ alias: rawId });
          } catch (err) {
            if (err?.code !== "task_not_found") {
              return {
                ok: false,
                code: err?.code || "resolve_failed",
                message: err instanceof Error ? err.message : String(err),
              };
            }
          }
          if (existingRef) {
            try {
              const obs = await call.operations.orchestration.send({
                key: reqKey,
                ref: existingRef,
                message: taskText,
                ...(typeof input.mode === "string" ? { mode: input.mode } : {}),
                ...(input.freshContext === true ? { freshContext: true } : {}),
                waitMs,
              });
              return { ok: true, data: formatAgentRunOutput(rawId, obs, true) };
            } catch (err) {
              return {
                ok: false,
                code: err?.code || "send_failed",
                message: err instanceof Error ? err.message : String(err),
              };
            }
          }
        }

        // 2. New subagent delegation: resolve target model & unified effort without a prior turn.
        const { providerHint, modelHint } = normalizeModelSpec(input.model);
        let matchedCap;
        if (providerHint || modelHint || input.effort) {
          try {
            const page = await call.operations.orchestration.capabilities(
              modelHint ? { search: modelHint } : {},
            );
            matchedCap = selectCapabilityMatch(page.items || [], providerHint, modelHint);
            if (!matchedCap && modelHint) {
              const fullPage = await call.operations.orchestration.capabilities({});
              matchedCap = selectCapabilityMatch(fullPage.items || [], providerHint, modelHint);
            }
          } catch {
            // Fall through and let host validate explicit model string if capabilities lookup failed.
          }
        }

        const resolvedOptions = buildModelOptions(matchedCap, input.effort, input.options);
        const target =
          matchedCap || modelHint || resolvedOptions
            ? {
                ...(matchedCap ? { providerInstanceId: matchedCap.providerInstanceId } : {}),
                ...(matchedCap
                  ? { model: matchedCap.model }
                  : modelHint
                    ? { model: modelHint }
                    : {}),
                ...(resolvedOptions ? { options: resolvedOptions } : {}),
              }
            : undefined;

        const prefix = deriveAliasPrefix(
          matchedCap?.model ?? modelHint,
          matchedCap?.driver ?? providerHint,
        );

        // Propose short alias (custom id if provided, else prefix-1..prefix-99 avoiding collisions).
        const maxAttempts = rawId.length > 0 ? 1 : 32;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const proposedAlias = rawId.length > 0 ? rawId : `${prefix}-${attempt}`;
          if (rawId.length === 0) {
            try {
              await call.operations.orchestration.resolve({ alias: proposedAlias });
              continue;
            } catch {
              // Unused alias candidate.
            }
          }
          try {
            const obs = await call.operations.orchestration.delegate({
              key: reqKey,
              task: taskText,
              alias: proposedAlias,
              ...(target ? { target } : {}),
              ...(typeof input.title === "string" && input.title.trim().length > 0
                ? { title: input.title.trim() }
                : {}),
              ...(typeof input.role === "string" ? { role: input.role } : {}),
              ...(typeof input.isolation === "string" ? { isolation: input.isolation } : {}),
              ...(typeof input.runtimeMode === "string" ? { runtimeMode: input.runtimeMode } : {}),
              ...(typeof input.interactionMode === "string"
                ? { interactionMode: input.interactionMode }
                : {}),
              waitMs,
            });
            return { ok: true, data: formatAgentRunOutput(proposedAlias, obs, false) };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (rawId.length === 0 && msg.includes("already assigned") && attempt < maxAttempts) {
              continue;
            }
            return {
              ok: false,
              code: err?.code || "delegate_failed",
              message: msg,
            };
          }
        }

        return {
          ok: false,
          code: "alias_exhausted",
          message: `Could not allocate a unique short alias with prefix "${prefix}"`,
        };
      },
    });

    ctx.mcp.registerTool({
      name: "agent_cancel",
      description: 'Cancel a running subagent by its short handle (e.g. "sol-1") or task id.',
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Subagent short handle or task id." },
          reason: { type: "string" },
          clientRequestId: { type: "string" },
        },
        required: ["id"],
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          taskId: { type: "string" },
          status: { type: "string" },
          cancelled: { type: "boolean" },
        },
        required: ["id", "taskId", "status", "cancelled"],
        additionalProperties: false,
      },
      operations: ["orchestration.resolve", "orchestration.cancel"],
      deadlineMs: 15_000,
      requestIdParameter: "clientRequestId",
      async execute(input, call) {
        const rawId = typeof input.id === "string" ? input.id.trim() : "";
        if (rawId.length === 0) {
          return { ok: false, code: "invalid_request", message: "id is required" };
        }
        let ref;
        if (rawId.startsWith("node:")) {
          ref = { taskId: rawId, revision: "" };
        } else {
          try {
            ref = await call.operations.orchestration.resolve({ alias: rawId });
          } catch (err) {
            return {
              ok: false,
              code: err?.code || "task_not_found",
              message: err instanceof Error ? err.message : String(err),
            };
          }
        }
        const key =
          typeof input.clientRequestId === "string" && input.clientRequestId.trim().length > 0
            ? input.clientRequestId.trim()
            : nextKey("agent-cancel");
        try {
          const res = await call.operations.orchestration.cancel({
            key,
            ref,
            ...(typeof input.reason === "string" && input.reason.trim().length > 0
              ? { reason: input.reason.trim() }
              : {}),
          });
          return {
            ok: true,
            data: {
              id: rawId,
              taskId: res.taskId,
              status: res.status,
              cancelled: res.cancelled,
            },
          };
        } catch (err) {
          return {
            ok: false,
            code: err?.code || "cancel_failed",
            message: err instanceof Error ? err.message : String(err),
          };
        }
      },
    });

    ctx.mcp.registerTool({
      name: "skill_load",
      description:
        "Search or load authorized SKILL.md instructions on demand. Pass name to load a skill's full content, query to search, or omit both to list available skills.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Exact or partial skill name to load." },
          query: {
            type: "string",
            description: "Keywords to search across skill names and descriptions.",
          },
        },
        additionalProperties: false,
      },
      outputSchema: {
        type: "object",
        properties: {
          matched: {
            type: "array",
            items: {
              type: "object",
              properties: {
                name: { type: "string" },
                description: { type: "string" },
              },
              required: ["name", "description"],
            },
          },
          loaded: {
            type: "object",
            properties: {
              name: { type: "string" },
              content: { type: "string" },
              truncated: { type: "boolean" },
            },
            required: ["name", "content"],
          },
        },
        required: ["matched"],
        additionalProperties: false,
      },
      operations: ["skills.list", "skills.read"],
      deadlineMs: 15_000,
      async execute(input, call) {
        const page = await call.operations.skills.list({});
        const items = Array.isArray(page?.items) ? page.items : [];
        const nameArg = typeof input.name === "string" ? input.name.trim() : "";
        const queryArg = typeof input.query === "string" ? input.query.trim() : "";

        if (nameArg.length === 0 && queryArg.length === 0) {
          return {
            ok: true,
            data: {
              matched: items.slice(0, 30).map((item) => ({
                name: item.name,
                description: item.description,
              })),
            },
          };
        }

        const searchStr = nameArg.length > 0 ? nameArg : queryArg;
        const lower = searchStr.toLowerCase();
        const tokens = tokenizeSkillQuery(searchStr);
        const ranked = items
          .map((item) => ({ item, score: scoreSkillItem(item, tokens, lower) }))
          .filter((entry) => entry.score > 0)
          .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
          .slice(0, nameArg.length > 0 ? 8 : 12);

        const matched = ranked.map(({ item }) => ({
          name: item.name,
          description: item.description,
        }));

        if (nameArg.length > 0 && ranked.length > 0) {
          const exact = ranked.find(({ item }) => item.name.toLowerCase() === lower);
          const toLoad = exact?.item ?? (ranked.length === 1 ? ranked[0].item : undefined);
          if (toLoad && toLoad.hasFile) {
            try {
              const read = await call.operations.skills.read({
                skillId: toLoad.skillId,
                maxBytes: 48_000,
              });
              return {
                ok: true,
                data: {
                  matched,
                  loaded: {
                    name: read.name,
                    content: read.content,
                    ...(read.truncated ? { truncated: true } : {}),
                  },
                },
              };
            } catch (err) {
              return {
                ok: false,
                code: err?.code || "skill_read_failed",
                message: err instanceof Error ? err.message : String(err),
              };
            }
          }
        }

        return { ok: true, data: { matched } };
      },
    });

    // Catalog visibility rules: expose plugin tools eagerly and hide legacy orchestration tools only while replacements exist.
    const rules = [
      {
        id: "eager-main-tools",
        when: { role: "main" },
        match: ["agent_run", "agent_cancel", "skill_load"],
        visibility: "eager",
      },
      {
        id: "eager-subagent-skills",
        when: { role: "subagent" },
        match: ["skill_load"],
        visibility: "eager",
      },
    ];
    if (config.hideLegacyOrchestrationTools) {
      rules.push({
        id: "hide-legacy-orchestration",
        when: { role: "main" },
        requiresTools: ["agent_run", "agent_cancel"],
        match: ["delegate_task", "orchestrator_capabilities", "task_status", "task_cancel"],
        visibility: "hidden",
      });
      rules.push({
        id: "hide-legacy-orchestration-subagent",
        when: { role: "subagent" },
        match: ["delegate_task", "orchestrator_capabilities", "task_status", "task_cancel"],
        visibility: "hidden",
      });
    }
    ctx.mcp.configureCatalog({ rules });

    if (config.deferSubagentSkills) {
      ctx.harness.configureSessionDefaults([
        {
          id: "subagent-skills-on-demand",
          when: { role: "subagent", hasMcp: true },
          requiresTools: ["skill_load"],
          skills: { delivery: "on-demand", via: "skill_load" },
        },
      ]);
    }

    ctx.harness.configureInstructions([
      {
        id: "orchestration-agent-run",
        section: "orchestration",
        when: { role: "main", hasMcp: true },
        requiresTools: ["agent_run", "agent_cancel"],
        action: "replace",
        content: [ORCHESTRATION_INSTRUCTIONS],
      },
      {
        id: "subagent-skill-load-hint",
        section: "subagent",
        when: { role: "subagent", hasMcp: true },
        requiresTools: ["skill_load"],
        action: "append",
        content: [
          "- On-demand skills: call `skill_load` with `name` or `query` when a specialized skill applies.",
        ],
      },
      {
        id: "deferred-proxy-direct-note",
        section: "deferred_proxy",
        when: { role: "main", discovery: "deferred-proxy", hasMcp: true },
        requiresTools: ["agent_run", "agent_cancel", "skill_load"],
        action: "replace",
        content: [
          'Deferred T3 tools: `agent_run`, `agent_cancel`, `skill_load`, `tool_search`, and `tool_call` are declared directly. Fetch other T3 schemas via `tool_search("select:tool_a,tool_b")` or keyword search, then invoke via `tool_call({ name, arguments })`.',
        ],
      },
    ]);
  },
});
