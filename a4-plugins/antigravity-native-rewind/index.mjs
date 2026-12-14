import { definePlugin } from "@a4/sdk";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const USER_INPUT_STEP_TYPE = 14;
const SAFE_SESSION_ID = /^[\w-]+$/;
const SQLITE_BUSY_TIMEOUT_MS = 2000;

// Protobuf field numbers observed in Antigravity conversation SQLite blobs.
const STEP_META_TIMESTAMP = 1;
const TIMESTAMP_SECONDS = 1;
const TIMESTAMP_NANOS = 2;
const STEP_META_EXECUTION_ID = 12;

const GEN_META_TRACE = 1;
const GEN_META_EXECUTION_ID = 4;
const TRACE_KV_ENTRY = 20;
const KV_KEY = 1;
const KV_VALUE = 2;

const EXEC_META_END_STEP_IDX = 3;
const EXEC_META_EXECUTION_ID = 9;

const utf8 = new TextDecoder("utf-8", { fatal: true });

function toBytes(value) {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return undefined;
}

async function openSqliteDb(sqlite, dbPath, options = {}) {
  const busyTimeoutMs = options.busyTimeoutMs ?? SQLITE_BUSY_TIMEOUT_MS;
  if (sqlite != null) {
    const db = sqlite.open(dbPath, {
      ...(options.readOnly !== undefined ? { readOnly: Boolean(options.readOnly) } : {}),
      busyTimeoutMs,
    });
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    return db;
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = options.readOnly
    ? new DatabaseSync(dbPath, { readOnly: true })
    : new DatabaseSync(dbPath);
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
  return db;
}

async function resolveAccessibleProfileDir(profileDirectory) {
  const conversationsDir = NodePath.join(profileDirectory, "antigravity-acp", "conversations");
  try {
    await NodeFSP.access(conversationsDir);
    return profileDirectory;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      error.code === "ERR_ACCESS_DENIED" &&
      (profileDirectory.startsWith("/var/") || profileDirectory.startsWith("/tmp/"))
    ) {
      const darwinCanonical = `/private${profileDirectory}`;
      try {
        await NodeFSP.access(NodePath.join(darwinCanonical, "antigravity-acp", "conversations"));
        return darwinCanonical;
      } catch {
        return darwinCanonical;
      }
    }
    if (
      error &&
      typeof error === "object" &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return profileDirectory;
    }
    throw error;
  }
}

function parseProtoEntries(rawBytes) {
  const bytes = toBytes(rawBytes);
  if (bytes === undefined || bytes.length === 0) return [];
  const entries = [];
  let offset = 0;

  const readVarint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 64n; shift += 7n) {
      if (offset >= bytes.length) throw new Error("Truncated varint");
      const byte = bytes[offset++];
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };

  while (offset < bytes.length) {
    const key = readVarint();
    const wire = Number(key & 7n);
    const field = Number(key >> 3n);
    if (wire === 0) {
      entries.push({ field, wire, value: readVarint() });
    } else if (wire === 1) {
      if (offset + 8 > bytes.length) throw new Error("Truncated 64-bit field");
      offset += 8;
      entries.push({ field, wire, value: undefined });
    } else if (wire === 5) {
      if (offset + 4 > bytes.length) throw new Error("Truncated 32-bit field");
      offset += 4;
      entries.push({ field, wire, value: undefined });
    } else if (wire === 2) {
      const length = Number(readVarint());
      if (length < 0 || offset + length > bytes.length) {
        throw new Error("Truncated length-delimited field");
      }
      const slice = bytes.subarray(offset, offset + length);
      offset += length;
      entries.push({ field, wire, value: slice });
    } else {
      throw new Error(`Unsupported wire type ${wire}`);
    }
  }
  return entries;
}

function safely(fn) {
  return (bytes) => {
    try {
      return fn(bytes);
    } catch {
      return undefined;
    }
  };
}

const decodeStepMetadata = safely((bytes) => {
  const entries = parseProtoEntries(bytes);
  let timestampMs;
  let executionId;

  for (const entry of entries) {
    if (entry.field === STEP_META_TIMESTAMP && entry.wire === 2 && timestampMs === undefined) {
      let seconds;
      let nanos = 0;
      for (const tsEntry of parseProtoEntries(entry.value)) {
        if (tsEntry.field === TIMESTAMP_SECONDS && tsEntry.wire === 0) {
          seconds = Number(tsEntry.value);
        } else if (tsEntry.field === TIMESTAMP_NANOS && tsEntry.wire === 0) {
          nanos = Number(tsEntry.value);
        }
      }
      if (seconds !== undefined && Number.isFinite(seconds) && Number.isFinite(nanos)) {
        timestampMs = seconds * 1000 + Math.floor(nanos / 1_000_000);
      }
    } else if (
      entry.field === STEP_META_EXECUTION_ID &&
      entry.wire === 2 &&
      executionId === undefined
    ) {
      const decoded = utf8.decode(entry.value).trim();
      if (decoded.length > 0) executionId = decoded;
    }
  }

  return { timestampMs, executionId };
});

const decodeGenMetadata = safely((bytes) => {
  const entries = parseProtoEntries(bytes);
  let executionId;
  let lastStepIndex;

  for (const entry of entries) {
    if (entry.field === GEN_META_EXECUTION_ID && entry.wire === 2 && executionId === undefined) {
      const decoded = utf8.decode(entry.value).trim();
      if (decoded.length > 0) executionId = decoded;
    } else if (entry.field === GEN_META_TRACE && entry.wire === 2) {
      for (const traceEntry of parseProtoEntries(entry.value)) {
        if (traceEntry.field !== TRACE_KV_ENTRY || traceEntry.wire !== 2) continue;
        let key;
        let val;
        for (const kv of parseProtoEntries(traceEntry.value)) {
          if (kv.field === KV_KEY && kv.wire === 2) key = utf8.decode(kv.value);
          else if (kv.field === KV_VALUE && kv.wire === 2) val = utf8.decode(kv.value);
        }
        if (key === "last_step_index" && val !== undefined) {
          const parsed = Number.parseInt(val, 10);
          if (Number.isFinite(parsed)) lastStepIndex = parsed;
        }
      }
    }
  }

  return { executionId, lastStepIndex };
});

const decodeExecutorMetadata = safely((bytes) => {
  const entries = parseProtoEntries(bytes);
  let endStepIdx;
  let executionId;

  for (const entry of entries) {
    if (entry.field === EXEC_META_END_STEP_IDX && entry.wire === 0 && endStepIdx === undefined) {
      endStepIdx = Number(entry.value);
    } else if (
      entry.field === EXEC_META_EXECUTION_ID &&
      entry.wire === 2 &&
      executionId === undefined
    ) {
      const decoded = utf8.decode(entry.value).trim();
      if (decoded.length > 0) executionId = decoded;
    }
  }

  return { endStepIdx, executionId };
});

const TRANSCRIPT_CHUNK_BYTES = 100 * 1024;

async function truncateTranscriptLog(logsDir, name, cutoffStepIdx) {
  const filePath = NodePath.join(logsDir, `${name}.jsonl`);
  let raw;
  try {
    raw = await NodeFSP.readFile(filePath, "utf8");
  } catch {
    return;
  }

  const lines = raw.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const keptLines = lines.slice(0, cutoffStepIdx);
  const nextContent = keptLines.length > 0 ? `${keptLines.join("\n")}\n` : "";
  await NodeFSP.writeFile(filePath, nextContent, "utf8").catch(() => {});

  const chunksDir = NodePath.join(logsDir, "chunks", name);
  let existingChunks;
  try {
    existingChunks = await NodeFSP.readdir(chunksDir);
  } catch {
    return;
  }

  const bytes = Buffer.from(nextContent, "utf8");
  const expectedChunks = new Set();
  for (let offset = 0, idx = 0; offset < bytes.length; offset += TRANSCRIPT_CHUNK_BYTES, idx += 1) {
    const filename = `${String(idx).padStart(8, "0")}.jsonl`;
    expectedChunks.add(filename);
    const slice = bytes.subarray(offset, offset + TRANSCRIPT_CHUNK_BYTES);
    await NodeFSP.writeFile(NodePath.join(chunksDir, filename), slice).catch(() => {});
  }

  await Promise.all(
    existingChunks
      .filter((filename) => /^\d+\.jsonl$/.test(filename) && !expectedChunks.has(filename))
      .map((filename) =>
        NodeFSP.rm(NodePath.join(chunksDir, filename), { force: true }).catch(() => {}),
      ),
  );
}

async function cleanBrainArtifacts(profileDirectory, sessionId, cutoffStepIdx) {
  const brainDir = NodePath.join(profileDirectory, "antigravity-acp", "brain", sessionId);

  const stepsDir = NodePath.join(brainDir, ".system_generated", "steps");
  try {
    const entries = await NodeFSP.readdir(stepsDir, { withFileTypes: true });
    await Promise.all(
      entries
        .filter((entry) => /^\d+$/.test(entry.name) && Number(entry.name) >= cutoffStepIdx)
        .map((entry) =>
          NodeFSP.rm(NodePath.join(stepsDir, entry.name), { recursive: true, force: true }).catch(
            () => {},
          ),
        ),
    );
  } catch {
    // Best-effort cleanup when directory is absent.
  }

  const tasksDir = NodePath.join(brainDir, ".system_generated", "tasks");
  try {
    const entries = await NodeFSP.readdir(tasksDir, { withFileTypes: true });
    await Promise.all(
      entries
        .filter((entry) => {
          const match = /^task-(\d+)\.log$/.exec(entry.name);
          return match !== null && Number(match[1]) >= cutoffStepIdx;
        })
        .map((entry) =>
          NodeFSP.rm(NodePath.join(tasksDir, entry.name), { force: true }).catch(() => {}),
        ),
    );
  } catch {
    // Best-effort cleanup when directory is absent.
  }

  const logsDir = NodePath.join(brainDir, ".system_generated", "logs");
  const mediaDir = NodePath.join(logsDir, "media");
  try {
    const entries = await NodeFSP.readdir(mediaDir, { withFileTypes: true });
    await Promise.all(
      entries
        .filter((entry) => {
          const match = /^step_(\d+)_/.exec(entry.name);
          return match !== null && Number(match[1]) >= cutoffStepIdx;
        })
        .map((entry) =>
          NodeFSP.rm(NodePath.join(mediaDir, entry.name), { force: true }).catch(() => {}),
        ),
    );
  } catch {
    // Best-effort cleanup when directory is absent.
  }

  await Promise.all([
    truncateTranscriptLog(logsDir, "transcript", cutoffStepIdx),
    truncateTranscriptLog(logsDir, "transcript_full", cutoffStepIdx),
  ]);
}

export async function rewindAntigravityConversation(input) {
  if (!input || (input.driver !== undefined && input.driver !== "antigravity")) {
    return { rewound: false, status: "declined" };
  }

  const { sessionId, profileDirectory, beforeMs } = input;
  if (
    typeof sessionId !== "string" ||
    !SAFE_SESSION_ID.test(sessionId) ||
    typeof profileDirectory !== "string" ||
    profileDirectory.trim().length === 0 ||
    typeof beforeMs !== "number" ||
    !Number.isFinite(beforeMs)
  ) {
    return { rewound: false, status: "declined" };
  }

  const resolvedProfileDir = await resolveAccessibleProfileDir(profileDirectory);
  const dbPath = NodePath.join(
    resolvedProfileDir,
    "antigravity-acp",
    "conversations",
    `${sessionId}.db`,
  );

  try {
    await NodeFSP.access(dbPath);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return { rewound: false, status: "declined" };
    }
    throw error;
  }

  let cutoffStepIdx;
  const db = await openSqliteDb(input.sqlite, dbPath, { busyTimeoutMs: SQLITE_BUSY_TIMEOUT_MS });
  try {
    const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    const tables = new Set(tableRows.map((row) => row.name));
    if (!tables.has("steps")) {
      return { rewound: false, status: "declined" };
    }

    const stepRows = db
      .prepare("SELECT idx, step_type, metadata FROM steps ORDER BY idx ASC")
      .all();
    if (stepRows.length === 0) {
      return { rewound: false, status: "declined" };
    }

    const decodedSteps = stepRows.map((row) => {
      const meta = decodeStepMetadata(row.metadata);
      return {
        idx: Number(row.idx),
        stepType: Number(row.step_type),
        timestampMs: meta?.timestampMs,
        executionId: meta?.executionId,
      };
    });

    const cutoffStep =
      decodedSteps.find(
        (step) =>
          step.stepType === USER_INPUT_STEP_TYPE &&
          step.timestampMs !== undefined &&
          step.timestampMs >= beforeMs,
      ) ??
      decodedSteps.find((step) => step.timestampMs !== undefined && step.timestampMs >= beforeMs);

    if (cutoffStep === undefined) {
      return { rewound: false, status: "declined" };
    }

    cutoffStepIdx = cutoffStep.idx;
    const hasKeptSteps = cutoffStepIdx > 0 && decodedSteps.some((step) => step.idx < cutoffStepIdx);
    if (!hasKeptSteps) {
      // Refuse when truncation would delete every step in the conversation.
      return { rewound: false, status: "declined" };
    }

    const keptExecIds = new Set();
    const deletedExecIds = new Set();
    for (const step of decodedSteps) {
      if (step.executionId === undefined) continue;
      if (step.idx < cutoffStepIdx) keptExecIds.add(step.executionId);
      else deletedExecIds.add(step.executionId);
    }
    const deletedOnlyExecIds = new Set([...deletedExecIds].filter((id) => !keptExecIds.has(id)));

    db.exec("BEGIN IMMEDIATE;");
    try {
      db.prepare("DELETE FROM steps WHERE idx >= ?").run(cutoffStepIdx);

      if (tables.has("gen_metadata")) {
        const genRows = db.prepare("SELECT idx, data FROM gen_metadata").all();
        const deleteGen = db.prepare("DELETE FROM gen_metadata WHERE idx = ?");
        for (const row of genRows) {
          const decoded = decodeGenMetadata(row.data);
          if (
            (decoded?.executionId !== undefined && deletedOnlyExecIds.has(decoded.executionId)) ||
            (decoded?.lastStepIndex !== undefined && decoded.lastStepIndex >= cutoffStepIdx)
          ) {
            deleteGen.run(row.idx);
          }
        }
      }

      if (tables.has("executor_metadata")) {
        const execRows = db.prepare("SELECT idx, data FROM executor_metadata").all();
        const deleteExec = db.prepare("DELETE FROM executor_metadata WHERE idx = ?");
        for (const row of execRows) {
          const decoded = decodeExecutorMetadata(row.data);
          if (
            (decoded?.executionId !== undefined && deletedOnlyExecIds.has(decoded.executionId)) ||
            (decoded?.endStepIdx !== undefined && decoded.endStepIdx >= cutoffStepIdx)
          ) {
            deleteExec.run(row.idx);
          }
        }
      }

      if (tables.has("battle_mode_infos")) {
        db.prepare("DELETE FROM battle_mode_infos WHERE idx >= ?").run(cutoffStepIdx);
      }

      if (tables.has("parent_references")) {
        db.prepare("DELETE FROM parent_references WHERE idx >= ?").run(cutoffStepIdx);
      }

      if (tables.has("trajectory_meta")) {
        db.prepare("UPDATE trajectory_meta SET trajectory_id = ?").run(NodeCrypto.randomUUID());
      }

      input.tx?.markCommitEntering?.();
      db.exec("COMMIT;");
      input.tx?.markCommitted?.();
    } catch (error) {
      try {
        db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure after primary transaction error.
      }
      throw error;
    }
  } finally {
    db.close();
  }

  try {
    await cleanBrainArtifacts(resolvedProfileDir, sessionId, cutoffStepIdx);
  } catch (error) {
    input.logger?.warn?.("Failed best-effort brain artifact cleanup after rewind commit", error);
  }

  return {
    rewound: true,
    status: "committed",
    ...(input.tx?.operationId !== undefined ? { operationId: input.tx.operationId } : {}),
  };
}

export default definePlugin({
  setup(ctx) {
    if (typeof ctx.provider.onRewindByTimestamp === "function") {
      ctx.provider.onRewindByTimestamp("antigravity", async (input, tx) => {
        if (!input || (input.driver !== undefined && input.driver !== "antigravity")) {
          return { status: "declined" };
        }
        const operationId = tx?.operationId ?? input.invocation?.operationId ?? "unknown";
        let commitEntering = false;
        let committed = false;
        const trackedTx = {
          operationId,
          markCommitEntering: () => {
            commitEntering = true;
            tx?.markCommitEntering?.();
          },
          markCommitted: () => {
            committed = true;
            tx?.markCommitted?.();
          },
        };
        try {
          const result = await rewindAntigravityConversation({
            ...input,
            sqlite: ctx.sqlite,
            logger: ctx.logger,
            tx: trackedTx,
          });
          if (!result.rewound) {
            return { status: "declined" };
          }
          return { status: "committed", operationId };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (commitEntering && !committed) {
            return {
              status: "recovery_required",
              operationId,
              detail: message,
            };
          }
          return { status: "failed_before_commit", reason: message };
        }
      });
      return;
    }

    ctx.provider.onRollback("antigravity", async (input) => {
      if (!input || input.driver !== "antigravity") {
        return { handled: false };
      }
      const result = await rewindAntigravityConversation({
        ...input,
        sqlite: ctx.sqlite,
        logger: ctx.logger,
      });
      return { handled: true, rewound: result.rewound };
    });
  },
});
