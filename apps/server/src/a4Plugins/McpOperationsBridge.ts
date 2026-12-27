import { NodeId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2DelegationAlias } from "@t3tools/contracts/orchestrationV2";
import {
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpDelegateTaskResult,
  type OrchestratorMcpTargetOptions,
} from "@t3tools/contracts/orchestratorMcp";
import { type ServerProvider, type ServerProviderSkill } from "@t3tools/contracts/server";
import { type ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import { applyThreadToolOverrides, isSkillDisabled } from "@t3tools/shared/agentTools";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import type * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as ProjectService from "../project/ProjectService.ts";
import type * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type * as ServerSettings from "../serverSettings.ts";
import type {
  A4JsonObject,
  A4McpModelCapability,
  A4McpOperationName,
  A4McpPage,
  A4McpSkillItem,
  A4McpTaskObservation,
  A4McpTaskRef,
  A4McpTaskSnapshot,
  A4McpTaskStatus,
  A4McpToolResult,
} from "./PluginTypes.ts";
import type { A4McpOperationExecutor } from "./WorkerHost.ts";

const ALIAS_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;
const FRONTMATTER_HEAD_MAX_BYTES = 4_096;
const DEFAULT_SKILL_MAX_BYTES = 48_000;
const HARD_SKILL_MAX_BYTES = 64_000;
const MAX_WAIT_MS = 300_000;
const TASK_WAKE_EVENTS = new Set([
  "subagent.updated",
  "runtime-request.updated",
  "run.updated",
  "thread.updated",
]);

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

export class A4McpOperationError extends Schema.TaggedError<A4McpOperationError>()(
  "A4McpOperationError",
  {
    code: Schema.String,
    message: Schema.String,
  },
) {}

export interface A4McpOperationsHostDeps {
  readonly orchestratorMcp: OrchestratorMcpService.OrchestratorMcpServiceShape;
  readonly threadManagement: ThreadManagementService.ThreadManagementServiceShape;
  readonly providerRegistry: Context.Service.Shape<typeof ProviderRegistry.ProviderRegistry>;
  readonly projectService: Context.Service.Shape<typeof ProjectService.ProjectService>;
  readonly serverSettings: Context.Service.Shape<typeof ServerSettings.ServerSettingsService>;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
}

export interface A4McpInvocationBridge {
  readonly onOperation: A4McpOperationExecutor;
  readonly settleAfterToolResult: (result: A4McpToolResult) => Effect.Effect<void>;
  readonly cleanupOnFailure: () => Effect.Effect<void>;
}

interface DiscoveredAuthorizedSkill {
  readonly skillId: string;
  readonly name: string;
  readonly description: string;
  readonly filePath: string | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function opError(code: string, message: string): A4McpOperationError {
  return new A4McpOperationError({ code, message });
}

const isA4McpOperationError = Schema.is(A4McpOperationError);

function mapToOpError(error: unknown, fallbackCode = "operation_failed"): A4McpOperationError {
  if (isA4McpOperationError(error)) return error;
  if (isPlainRecord(error)) {
    const code = typeof error.code === "string" ? error.code : fallbackCode;
    const message = typeof error.message === "string" ? error.message : String(error);
    return new A4McpOperationError({ code, message });
  }
  return new A4McpOperationError({
    code: fallbackCode,
    message: error instanceof Error ? error.message : String(error),
  });
}

function isTerminalStatus(status: string): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

function toTaskStatus(raw: string): A4McpTaskStatus {
  switch (raw) {
    case "queued":
    case "starting":
    case "running":
    case "waiting":
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return raw;
    case "pending":
      return "queued";
    default:
      return "running";
  }
}

function toTaskSnapshot(
  raw: OrchestratorMcpDelegateTaskResult,
  alias?: string,
  revision?: string,
): A4McpTaskSnapshot {
  const status = toTaskStatus(raw.status);
  return {
    taskId: raw.taskId,
    revision: revision ?? raw.childRunId ?? raw.taskId,
    ...(alias === undefined ? {} : { alias }),
    status,
    canFollowUp: raw.childThreadId !== null,
    ...(raw.model === null ? {} : { model: raw.model }),
    ...(raw.executedModel === null || raw.executedModel === undefined
      ? {}
      : { executedModel: raw.executedModel }),
    providerInstanceId: raw.providerInstanceId,
    ...(raw.link == null ? {} : { link: raw.link }),
    ...(raw.summary == null ? {} : { summary: raw.summary }),
    ...(raw.hasPendingQuestion ? { hasPendingQuestion: true } : {}),
    ...(raw.pendingApproval !== null && raw.pendingApproval !== undefined
      ? { pendingApproval: raw.pendingApproval.kind }
      : {}),
  };
}

function utf8LeadByteLength(byte: number): number {
  if (byte < 0x80) return 1;
  if ((byte & 0xe0) === 0xc0) return 2;
  if ((byte & 0xf0) === 0xe0) return 3;
  if ((byte & 0xf8) === 0xf0) return 4;
  return 1;
}

function decodeUtf8Capped(
  bytes: Uint8Array,
  maxBytes: number,
): { readonly content: string; readonly truncated: boolean } {
  if (bytes.byteLength <= maxBytes) {
    return { content: utf8Decoder.decode(bytes), truncated: false };
  }
  let end = maxBytes;
  let lead = end - 1;
  while (lead > 0 && end - lead <= 3 && (bytes[lead]! & 0xc0) === 0x80) {
    lead -= 1;
  }
  if (lead >= 0 && (bytes[lead]! & 0xc0) !== 0x80) {
    const charLen = utf8LeadByteLength(bytes[lead]!);
    if (lead + charLen > end) {
      end = lead;
    }
  }
  return {
    content: utf8Decoder.decode(bytes.subarray(0, end)),
    truncated: true,
  };
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === '"' && last === '"') {
      return trimmed
        .slice(1, -1)
        .replace(/\\(["\\])/gu, "$1")
        .trim();
    }
    if (first === "'" && last === "'") {
      return trimmed.slice(1, -1).replace(/''/gu, "'").trim();
    }
  }
  return trimmed;
}

function parseSkillFrontmatter(text: string): {
  readonly name?: string;
  readonly description?: string;
} {
  const normalized = text.replace(/\r\n?/gu, "\n");
  if (!normalized.startsWith("---\n")) {
    return {};
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx < 0) return {};
  const block = normalized.slice(4, endIdx);
  let name: string | undefined;
  let description: string | undefined;
  for (const line of block.split("\n")) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/u.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const val = unquoteYamlScalar(match[2]!);
    if (key === "name" && val.length > 0) name = val;
    if (key === "description" && val.length > 0) description = val;
  }
  return {
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
  };
}

function buildTargetOptions(
  raw: Record<string, unknown> | undefined,
): OrchestratorMcpTargetOptions | undefined {
  if (!raw) return undefined;
  const entries: Array<{ readonly id: string; readonly value: string | boolean }> = [];
  for (const [id, value] of Object.entries(raw)) {
    if (typeof value === "string" || typeof value === "boolean") {
      entries.push({ id, value });
    }
  }
  return entries.length > 0 ? entries : undefined;
}

function collectProviderSkills(
  provider: ServerProvider,
  workspaceRoots: ReadonlyArray<string>,
): ReadonlyArray<ServerProviderSkill> {
  const collected: Array<ServerProviderSkill> = [];
  if (provider.workspaceSnapshots !== undefined && workspaceRoots.length > 0) {
    for (const root of workspaceRoots) {
      const snapshot = provider.workspaceSnapshots.find((entry) => entry.cwd === root);
      if (snapshot !== undefined) {
        collected.push(...snapshot.skills);
      }
    }
  }
  collected.push(...provider.skills);
  return collected;
}

export function createA4McpInvocationBridge(input: {
  readonly deps: A4McpOperationsHostDeps;
  readonly scope: McpInvocationContext.McpInvocationScope;
  readonly pluginId: string;
  readonly allowRemoteDelegation: boolean;
  readonly deadlineMs: number;
  readonly runEffect: <A>(effect: Effect.Effect<A, A4McpOperationError>) => Promise<A>;
}): A4McpInvocationBridge {
  const { deps, scope, pluginId, allowRemoteDelegation, runEffect } = input;
  const deadlineAtMs = performance.now() + Math.max(1_000, Math.min(MAX_WAIT_MS, input.deadlineMs));

  const pendingWakeUpgrades = new Map<NodeId, string>();
  const pendingTerminalAcks = new Set<NodeId>();
  let cachedAuthorizedSkills: ReadonlyArray<DiscoveredAuthorizedSkill> | undefined;
  let skillsById: Map<string, DiscoveredAuthorizedSkill> | undefined;

  const requireThreadScope = (): Effect.Effect<
    McpInvocationContext.McpThreadInvocationScope,
    A4McpOperationError
  > =>
    scope.thread === undefined
      ? Effect.fail(opError("capability_denied", "Operation requires a thread-scoped session"))
      : Effect.succeed(scope as McpInvocationContext.McpThreadInvocationScope);

  const remainingBudgetMs = (): number => Math.max(0, Math.floor(deadlineAtMs - performance.now()));

  const readNonAckTask = (taskId: NodeId) =>
    (deps.orchestratorMcp.readTaskStatus !== undefined
      ? deps.orchestratorMcp.readTaskStatus(scope, taskId, { acknowledgeTerminal: false })
      : deps.orchestratorMcp.taskStatus(scope, taskId)
    ).pipe(Effect.mapError((err) => mapToOpError(err, "task_status_failed")));

  const loadParentSubagents = (parentThreadId: ThreadId) =>
    deps.threadManagement.getThreadRecords(parentThreadId, ["subagents"]).pipe(
      Effect.map((records) => records.subagents),
      Effect.mapError((err) => mapToOpError(err, "projection_failed")),
    );

  const waitForTaskBounded = Effect.fn("A4McpOperationsBridge.waitForTaskBounded")(function* (
    parentThreadId: ThreadId,
    taskId: NodeId,
    waitMs: number,
    alias?: string,
  ): Effect.fn.Return<A4McpTaskObservation, A4McpOperationError> {
    const clampedWait = Math.max(0, Math.min(waitMs, remainingBudgetMs()));
    const initial = yield* readNonAckTask(taskId);
    if (isTerminalStatus(initial.status)) {
      pendingTerminalAcks.add(taskId);
      return {
        task: toTaskSnapshot(initial, alias),
        reason: "terminal" as const,
      };
    }
    if (initial.hasPendingQuestion || initial.pendingApproval !== null) {
      return {
        task: toTaskSnapshot(initial, alias),
        reason: "paused" as const,
      };
    }
    if (clampedWait <= 0) {
      return {
        task: toTaskSnapshot(initial, alias),
        reason: "accepted" as const,
      };
    }

    const startSeq = yield* deps.threadManagement
      .getThreadEventSequence(parentThreadId)
      .pipe(Effect.mapError((err) => mapToOpError(err, "stream_failed")));

    const wakeStream = deps.threadManagement
      .streamStoredEventsFrom({ threadId: parentThreadId, afterSequence: startSeq })
      .pipe(
        Stream.mapError((err) => mapToOpError(err, "stream_failed")),
        Stream.filter(
          (stored) =>
            stored.event.threadId === parentThreadId && TASK_WAKE_EVENTS.has(stored.event.type),
        ),
        Stream.mapEffect(() => readNonAckTask(taskId)),
        Stream.filter(
          (snap) =>
            isTerminalStatus(snap.status) ||
            snap.hasPendingQuestion ||
            snap.pendingApproval !== null,
        ),
        Stream.take(1),
        Stream.runHead,
      );

    const maybeSettled = yield* wakeStream.pipe(Effect.timeoutOption(Duration.millis(clampedWait)));
    if (Option.isSome(maybeSettled) && Option.isSome(maybeSettled.value)) {
      const snap = maybeSettled.value.value;
      if (isTerminalStatus(snap.status)) {
        pendingTerminalAcks.add(taskId);
        return {
          task: toTaskSnapshot(snap, alias),
          reason: "terminal" as const,
        };
      }
      return {
        task: toTaskSnapshot(snap, alias),
        reason: "paused" as const,
      };
    }

    const latest = yield* readNonAckTask(taskId);
    if (isTerminalStatus(latest.status)) {
      pendingTerminalAcks.add(taskId);
      return {
        task: toTaskSnapshot(latest, alias),
        reason: "terminal" as const,
      };
    }
    if (latest.hasPendingQuestion || latest.pendingApproval !== null) {
      return {
        task: toTaskSnapshot(latest, alias),
        reason: "paused" as const,
      };
    }
    return {
      task: toTaskSnapshot(latest, alias),
      reason: "timeout" as const,
    };
  });

  const upgradeWakeForTask = (taskId: NodeId, key: string): Effect.Effect<void> =>
    deps.orchestratorMcp.upgradeTaskWakePolicy !== undefined
      ? deps.orchestratorMcp.upgradeTaskWakePolicy(scope, taskId, key).pipe(Effect.ignore)
      : Effect.void;

  const discoverAuthorizedSkills = Effect.fn("A4McpOperationsBridge.discoverAuthorizedSkills")(
    function* (): Effect.fn.Return<ReadonlyArray<DiscoveredAuthorizedSkill>> {
      if (cachedAuthorizedSkills !== undefined) {
        return cachedAuthorizedSkills;
      }
      const threadScope = scope.thread;
      let projectId: ProjectId | null = null;
      let threadToolOverrides: ThreadToolOverrides | undefined;
      const workspaceRoots: Array<string> = [];

      if (threadScope !== undefined) {
        const shell = yield* deps.threadManagement
          .getThreadShell(threadScope.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (shell !== null) {
          projectId = shell.projectId;
          threadToolOverrides = shell.toolOverrides;
          if (shell.worktreePath !== null && shell.worktreePath.trim().length > 0) {
            workspaceRoots.push(shell.worktreePath);
          }
        }
      }
      if (projectId !== null) {
        const projectOpt = yield* deps.projectService
          .getById(projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isSome(projectOpt) && !workspaceRoots.includes(projectOpt.value.workspaceRoot)) {
          workspaceRoots.push(projectOpt.value.workspaceRoot);
        }
      }

      const settingsOpt = yield* deps.serverSettings.getSettings.pipe(Effect.option);
      const disabledSkills: ReadonlyArray<string> = Option.isSome(settingsOpt)
        ? applyThreadToolOverrides(
            resolveProjectSettings(settingsOpt.value, projectId).settings,
            threadToolOverrides,
          ).disabledSkills
        : [];
      const enabledByThreadOverride = new Set(
        Object.entries(threadToolOverrides?.skills ?? {}).flatMap(([name, on]) =>
          on ? [name.trim().toLowerCase()] : [],
        ),
      );

      const providers = yield* deps.providerRegistry.getProviders.pipe(
        Effect.orElseSucceed((): ReadonlyArray<ServerProvider> => []),
      );

      const byLower = new Map<
        string,
        {
          readonly name: string;
          readonly description: string;
          readonly filePath: string | undefined;
          readonly priority: number;
        }
      >();

      const callerProviderId = threadScope?.providerInstanceId;
      for (const provider of providers) {
        const isCaller = callerProviderId !== undefined && provider.instanceId === callerProviderId;
        const priority = isCaller ? 2 : 1;
        for (const skill of collectProviderSkills(provider, workspaceRoots)) {
          const name = skill.name.trim();
          if (name.length === 0) continue;
          const lower = name.toLowerCase();
          if (skill.enabled === false && !enabledByThreadOverride.has(lower)) continue;
          if (isSkillDisabled(disabledSkills, name)) continue;
          const existing = byLower.get(lower);
          const desc = (skill.shortDescription ?? skill.description ?? "").trim();
          const skillPath = skill.path.trim().length > 0 ? skill.path.trim() : undefined;
          if (
            existing === undefined ||
            priority > existing.priority ||
            (existing.filePath === undefined && skillPath !== undefined)
          ) {
            byLower.set(lower, {
              name,
              description: desc || existing?.description || "",
              filePath: skillPath ?? existing?.filePath,
              priority: Math.max(priority, existing?.priority ?? 0),
            });
          }
        }
      }

      for (const root of workspaceRoots) {
        for (const rel of [
          deps.path.join(root, ".agents", "skills"),
          deps.path.join(root, ".claude", "skills"),
        ]) {
          const entries = yield* deps.fs
            .readDirectory(rel)
            .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
          for (const entry of entries) {
            if (entry.includes("/") || entry.includes("\\") || entry === "." || entry === "..") {
              continue;
            }
            const skillMd = deps.path.join(rel, entry, "SKILL.md");
            const bytesOpt = yield* deps.fs.readFile(skillMd).pipe(Effect.option);
            if (Option.isNone(bytesOpt)) continue;
            const head = decodeUtf8Capped(bytesOpt.value, FRONTMATTER_HEAD_MAX_BYTES).content;
            const parsed = parseSkillFrontmatter(head);
            const name = (parsed.name ?? entry).trim();
            if (name.length === 0 || isSkillDisabled(disabledSkills, name)) continue;
            const lower = name.toLowerCase();
            const existing = byLower.get(lower);
            if (existing === undefined || existing.filePath === undefined) {
              byLower.set(lower, {
                name,
                description: parsed.description ?? existing?.description ?? "",
                filePath: skillMd,
                priority: Math.max(3, existing?.priority ?? 0),
              });
            }
          }
        }
      }

      const sorted = [...byLower.values()].toSorted((a, b) => a.name.localeCompare(b.name));
      const discovered: Array<DiscoveredAuthorizedSkill> = sorted.map((item, idx) => ({
        skillId: `sk_${idx + 1}`,
        name: item.name,
        description: item.description,
        filePath: item.filePath,
      }));
      cachedAuthorizedSkills = discovered;
      skillsById = new Map(discovered.map((item) => [item.skillId, item]));
      return discovered;
    },
  );

  const executeOperation = (
    operation: A4McpOperationName,
    payload: A4JsonObject,
  ): Effect.Effect<unknown, A4McpOperationError> => {
    switch (operation) {
      case "orchestration.capabilities":
        return Effect.gen(function* () {
          const search =
            typeof payload.search === "string" && payload.search.trim().length > 0
              ? payload.search.trim()
              : undefined;
          const caps = yield* deps.orchestratorMcp
            .capabilities(scope, search === undefined ? undefined : { search })
            .pipe(Effect.mapError((err) => mapToOpError(err, "capabilities_failed")));
          const items: Array<A4McpModelCapability> = [];
          for (const provider of caps.providers) {
            for (const model of provider.models) {
              items.push({
                providerInstanceId: provider.providerInstanceId,
                driver: provider.driverKind,
                model: model.id,
                label: model.label ?? model.id,
                canRunChildTask: provider.canRunChildTask,
                options: (model.options ?? []).map((opt) => ({
                  id: opt.id,
                  values: opt.values,
                })),
              });
            }
          }
          const page: A4McpPage<A4McpModelCapability> = { items };
          return page;
        });

      case "orchestration.delegate":
        return Effect.gen(function* () {
          const threadScope = yield* requireThreadScope();
          const key = typeof payload.key === "string" ? payload.key.trim() : "";
          const task = typeof payload.task === "string" ? payload.task.trim() : "";
          if (key.length === 0 || task.length === 0) {
            return yield* opError("invalid_request", "delegate requires non-empty key and task");
          }

          let delegationAlias: OrchestrationV2DelegationAlias | undefined;
          if (typeof payload.alias === "string" && payload.alias.trim().length > 0) {
            const val = payload.alias.trim();
            if (!ALIAS_PATTERN.test(val)) {
              return yield* opError("invalid_alias", `Invalid delegation alias "${val}"`);
            }
            delegationAlias = { owner: pluginId, value: val };
          }

          const rawTarget = isPlainRecord(payload.target) ? payload.target : undefined;
          if (
            rawTarget?.environmentId !== undefined &&
            typeof rawTarget.environmentId === "string" &&
            rawTarget.environmentId !== scope.environmentId &&
            !allowRemoteDelegation
          ) {
            return yield* opError(
              "capability_denied",
              `Plugin "${pluginId}" is not authorized for remoteDelegation`,
            );
          }

          const targetOptions = buildTargetOptions(
            isPlainRecord(rawTarget?.options) ? rawTarget.options : undefined,
          );
          const requestedWaitMs =
            typeof payload.waitMs === "number" && Number.isFinite(payload.waitMs)
              ? Math.max(0, Math.trunc(payload.waitMs))
              : 0;
          const boundedWaitMs = Math.min(requestedWaitMs, remainingBudgetMs());

          const delegateInput: OrchestratorMcpDelegateTaskInput = {
            task,
            mode: "async",
            clientRequestId: key,
            ...(typeof payload.title === "string" && payload.title.trim().length > 0
              ? { title: payload.title.trim() }
              : {}),
            ...(typeof payload.role === "string"
              ? { role: payload.role as OrchestratorMcpDelegateTaskInput["role"] }
              : {}),
            ...(typeof payload.isolation === "string"
              ? { isolation: payload.isolation as OrchestratorMcpDelegateTaskInput["isolation"] }
              : {}),
            ...(typeof payload.runtimeMode === "string"
              ? {
                  runtimeMode:
                    payload.runtimeMode as OrchestratorMcpDelegateTaskInput["runtimeMode"],
                }
              : {}),
            ...(typeof payload.interactionMode === "string"
              ? {
                  interactionMode:
                    payload.interactionMode as OrchestratorMcpDelegateTaskInput["interactionMode"],
                }
              : {}),
            ...(rawTarget === undefined
              ? {}
              : {
                  target: {
                    ...(typeof rawTarget.providerInstanceId === "string"
                      ? { providerInstanceId: rawTarget.providerInstanceId as never }
                      : {}),
                    ...(typeof rawTarget.model === "string" ? { model: rawTarget.model } : {}),
                    ...(typeof rawTarget.environmentId === "string"
                      ? { environmentId: rawTarget.environmentId as never }
                      : {}),
                    ...(typeof rawTarget.projectId === "string"
                      ? { projectId: rawTarget.projectId as never }
                      : {}),
                    ...(targetOptions === undefined ? {} : { options: targetOptions }),
                  },
                }),
          };

          const created = yield* (
            deps.orchestratorMcp.delegateTaskWithOptions !== undefined
              ? deps.orchestratorMcp.delegateTaskWithOptions(scope, delegateInput, {
                  ...(delegationAlias === undefined ? {} : { delegationAlias }),
                  initialCompletionWake: boundedWaitMs > 0 ? "settled_only" : "always",
                  acknowledgeTerminal: false,
                })
              : deps.orchestratorMcp.delegateTask(scope, delegateInput)
          ).pipe(Effect.mapError((err) => mapToOpError(err, "delegate_failed")));

          if (boundedWaitMs > 0) {
            pendingWakeUpgrades.set(created.taskId, `${key}:wake`);
          }

          if (boundedWaitMs === 0) {
            return {
              task: toTaskSnapshot(created, delegationAlias?.value),
              reason: isTerminalStatus(created.status) ? "terminal" : "accepted",
            } satisfies A4McpTaskObservation;
          }

          const observation = yield* waitForTaskBounded(
            threadScope.thread.threadId,
            created.taskId,
            boundedWaitMs,
            delegationAlias?.value,
          );
          if (observation.reason !== "terminal") {
            yield* upgradeWakeForTask(created.taskId, `${key}:wake`);
            pendingWakeUpgrades.delete(created.taskId);
          }
          return observation;
        });

      case "orchestration.resolve":
        return Effect.gen(function* () {
          const threadScope = yield* requireThreadScope();
          const alias = typeof payload.alias === "string" ? payload.alias.trim() : "";
          if (alias.length === 0) {
            return yield* opError("invalid_request", "resolve requires a non-empty alias");
          }
          const subagents = yield* loadParentSubagents(threadScope.thread.threadId);
          const matching = subagents.filter(
            (sub) =>
              sub.origin === "app_owned" &&
              sub.delegationAlias?.owner === pluginId &&
              sub.delegationAlias?.value === alias,
          );
          if (matching.length === 0) {
            return yield* opError("task_not_found", `Unknown subagent alias "${alias}"`);
          }
          const latest = matching.reduce((acc, candidate) =>
            candidate.updatedAt.epochMilliseconds >= acc.updatedAt.epochMilliseconds
              ? candidate
              : acc,
          );
          const ref: A4McpTaskRef = {
            taskId: latest.id,
            revision: String(latest.updatedAt.epochMilliseconds),
            alias,
          };
          return ref;
        });

      case "orchestration.send":
        return Effect.gen(function* () {
          const threadScope = yield* requireThreadScope();
          const key = typeof payload.key === "string" ? payload.key.trim() : "";
          const message = typeof payload.message === "string" ? payload.message.trim() : "";
          const rawRef = isPlainRecord(payload.ref) ? payload.ref : undefined;
          const refTaskId =
            typeof rawRef?.taskId === "string" ? (rawRef.taskId as NodeId) : undefined;
          if (key.length === 0 || message.length === 0 || refTaskId === undefined) {
            return yield* opError("invalid_request", "send requires key, ref.taskId, and message");
          }

          const beforeSubagents = yield* loadParentSubagents(threadScope.thread.threadId);
          const existing = beforeSubagents.find(
            (sub) => sub.id === refTaskId && sub.origin === "app_owned",
          );
          if (existing === undefined || existing.childThreadId === null) {
            return yield* opError("task_not_found", `Task "${refTaskId}" cannot accept follow-ups`);
          }
          if (
            typeof rawRef?.revision === "string" &&
            rawRef.revision.length > 0 &&
            String(existing.updatedAt.epochMilliseconds) !== rawRef.revision
          ) {
            const latestForChild = beforeSubagents
              .filter(
                (sub) => sub.origin === "app_owned" && sub.childThreadId === existing.childThreadId,
              )
              .reduce((acc, candidate) =>
                candidate.updatedAt.epochMilliseconds >= acc.updatedAt.epochMilliseconds
                  ? candidate
                  : acc,
              );
            if (latestForChild.id !== existing.id) {
              return yield* opError(
                "revision_conflict",
                `Task "${refTaskId}" was superseded by "${latestForChild.id}"; re-resolve before sending`,
              );
            }
          }

          const beforeIds = new Set(beforeSubagents.map((sub) => sub.id));
          yield* deps.orchestratorMcp
            .sendToThread(scope, {
              threadId: existing.childThreadId,
              message,
              mode:
                payload.mode === "steer" || payload.mode === "queue" || payload.mode === "auto"
                  ? payload.mode
                  : "auto",
              ...(payload.freshContext === true ? { freshContext: true } : {}),
              clientRequestId: key,
            })
            .pipe(Effect.mapError((err) => mapToOpError(err, "send_failed")));

          const afterSubagents = yield* loadParentSubagents(threadScope.thread.threadId);
          const followup =
            afterSubagents.find(
              (sub) =>
                sub.origin === "app_owned" &&
                sub.childThreadId === existing.childThreadId &&
                !beforeIds.has(sub.id),
            ) ?? existing;

          const alias =
            typeof rawRef?.alias === "string"
              ? rawRef.alias
              : (followup.delegationAlias?.value ?? existing.delegationAlias?.value);
          const requestedWaitMs =
            typeof payload.waitMs === "number" && Number.isFinite(payload.waitMs)
              ? Math.max(0, Math.trunc(payload.waitMs))
              : 0;
          const boundedWaitMs = Math.min(requestedWaitMs, remainingBudgetMs());

          if (boundedWaitMs === 0) {
            const snap = yield* readNonAckTask(followup.id);
            return {
              task: toTaskSnapshot(snap, alias, String(followup.updatedAt.epochMilliseconds)),
              reason: isTerminalStatus(snap.status) ? "terminal" : "accepted",
            } satisfies A4McpTaskObservation;
          }

          return yield* waitForTaskBounded(
            threadScope.thread.threadId,
            followup.id,
            boundedWaitMs,
            alias,
          );
        });

      case "orchestration.awaitTask":
        return Effect.gen(function* () {
          const threadScope = yield* requireThreadScope();
          const rawRef = isPlainRecord(payload.ref) ? payload.ref : undefined;
          const refTaskId =
            typeof rawRef?.taskId === "string" ? (rawRef.taskId as NodeId) : undefined;
          if (refTaskId === undefined) {
            return yield* opError("invalid_request", "awaitTask requires ref.taskId");
          }
          const timeoutMs =
            typeof payload.timeoutMs === "number" && Number.isFinite(payload.timeoutMs)
              ? Math.max(0, Math.trunc(payload.timeoutMs))
              : 0;
          return yield* waitForTaskBounded(
            threadScope.thread.threadId,
            refTaskId,
            timeoutMs,
            typeof rawRef?.alias === "string" ? rawRef.alias : undefined,
          );
        });

      case "orchestration.taskStatus":
        return Effect.gen(function* () {
          const rawRef = isPlainRecord(payload.ref) ? payload.ref : undefined;
          const refTaskId =
            typeof rawRef?.taskId === "string" ? (rawRef.taskId as NodeId) : undefined;
          if (refTaskId === undefined) {
            return yield* opError("invalid_request", "taskStatus requires ref.taskId");
          }
          const snap = yield* readNonAckTask(refTaskId);
          return toTaskSnapshot(snap, typeof rawRef?.alias === "string" ? rawRef.alias : undefined);
        });

      case "orchestration.cancel":
        return Effect.gen(function* () {
          const key = typeof payload.key === "string" ? payload.key.trim() : "";
          const rawRef = isPlainRecord(payload.ref) ? payload.ref : undefined;
          const refTaskId =
            typeof rawRef?.taskId === "string" ? (rawRef.taskId as NodeId) : undefined;
          if (key.length === 0 || refTaskId === undefined) {
            return yield* opError("invalid_request", "cancel requires key and ref.taskId");
          }
          const res = yield* deps.orchestratorMcp
            .cancelTask(scope, {
              taskId: refTaskId,
              clientRequestId: key,
              ...(typeof payload.reason === "string" && payload.reason.trim().length > 0
                ? { reason: payload.reason.trim() }
                : {}),
            })
            .pipe(Effect.mapError((err) => mapToOpError(err, "cancel_failed")));
          return {
            taskId: res.taskId,
            status: res.status,
            cancelled: res.status === "cancelled" || res.status === "cancel_requested",
          };
        });

      case "skills.list":
        return Effect.gen(function* () {
          const skills = yield* discoverAuthorizedSkills();
          const items: Array<A4McpSkillItem> = skills.map((skill) => ({
            skillId: skill.skillId,
            name: skill.name,
            description: skill.description,
            hasFile: skill.filePath !== undefined,
          }));
          const page: A4McpPage<A4McpSkillItem> = { items };
          return page;
        });

      case "skills.read":
        return Effect.gen(function* () {
          const skillId = typeof payload.skillId === "string" ? payload.skillId.trim() : "";
          if (skillId.length === 0) {
            return yield* opError("invalid_request", "skills.read requires skillId");
          }
          if (skillsById === undefined) {
            yield* discoverAuthorizedSkills();
          }
          const found = skillsById?.get(skillId);
          if (found === undefined || found.filePath === undefined) {
            return yield* opError("skill_not_found", `Unknown or unreadable skill "${skillId}"`);
          }
          const maxBytes =
            typeof payload.maxBytes === "number" && Number.isFinite(payload.maxBytes)
              ? Math.max(256, Math.min(HARD_SKILL_MAX_BYTES, Math.trunc(payload.maxBytes)))
              : DEFAULT_SKILL_MAX_BYTES;
          const bytes = yield* deps.fs
            .readFile(found.filePath)
            .pipe(
              Effect.mapError(() =>
                opError("skill_read_failed", `Unable to read skill "${found.name}"`),
              ),
            );
          const decoded = decodeUtf8Capped(bytes, maxBytes);
          return {
            name: found.name,
            content: decoded.content,
            truncated: decoded.truncated,
          };
        });
    }
  };

  const settleAfterToolResult = Effect.fn("A4McpOperationsBridge.settleAfterToolResult")(function* (
    result: A4McpToolResult,
  ) {
    if (result.ok) {
      for (const taskId of pendingTerminalAcks) {
        if (deps.orchestratorMcp.acknowledgeTaskDelivery !== undefined) {
          yield* deps.orchestratorMcp.acknowledgeTaskDelivery(scope, taskId).pipe(Effect.ignore);
        }
        pendingWakeUpgrades.delete(taskId);
      }
      pendingTerminalAcks.clear();
      // Any remaining settled_only tasks that did not reach terminal must wake the parent later.
      for (const [taskId, wakeKey] of pendingWakeUpgrades) {
        yield* upgradeWakeForTask(taskId, wakeKey);
      }
      pendingWakeUpgrades.clear();
    } else {
      for (const [taskId, wakeKey] of pendingWakeUpgrades) {
        yield* upgradeWakeForTask(taskId, wakeKey);
      }
      pendingWakeUpgrades.clear();
      pendingTerminalAcks.clear();
    }
  });

  const cleanupOnFailure = Effect.fn("A4McpOperationsBridge.cleanupOnFailure")(function* () {
    for (const [taskId, wakeKey] of pendingWakeUpgrades) {
      yield* upgradeWakeForTask(taskId, wakeKey);
    }
    pendingWakeUpgrades.clear();
    pendingTerminalAcks.clear();
  });

  return {
    onOperation: (operation, payload) => runEffect(executeOperation(operation, payload)),
    settleAfterToolResult,
    cleanupOnFailure,
  };
}
