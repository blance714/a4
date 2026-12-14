import { definePlugin } from "@a4/sdk";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

const SAFE_SESSION_ID = /^[\w-]+$/;
const TRAJECTORY_SESSION_ID_FIELD = 6;
const SQLITE_BUSY_TIMEOUT_MS = 2000;
const utf8Encoder = new TextEncoder();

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
  const readOnly = Boolean(options.readOnly);
  if (sqlite != null) {
    const db = sqlite.open(dbPath, {
      readOnly,
      busyTimeoutMs,
    });
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    return db;
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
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

async function cleanupPartialTargetDb(targetDbPath) {
  await Promise.all([
    NodeFSP.rm(targetDbPath, { force: true }).catch(() => {}),
    NodeFSP.rm(`${targetDbPath}-wal`, { force: true }).catch(() => {}),
    NodeFSP.rm(`${targetDbPath}-shm`, { force: true }).catch(() => {}),
  ]);
}

function encodeVarint(value) {
  let v = BigInt(value);
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return new Uint8Array(bytes);
}

function concatBytes(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function rewriteTrajectorySessionId(rawBytes, targetSessionId, logger) {
  const bytes = toBytes(rawBytes);
  if (bytes === undefined || bytes.length === 0) return rawBytes;
  try {
    const chunks = [];
    let offset = 0;
    let replaced = false;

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
      const entryStart = offset;
      const key = readVarint();
      const wire = Number(key & 7n);
      const field = Number(key >> 3n);
      if (wire === 0) {
        readVarint();
        chunks.push(bytes.subarray(entryStart, offset));
      } else if (wire === 1) {
        if (offset + 8 > bytes.length) throw new Error("Truncated 64-bit field");
        offset += 8;
        chunks.push(bytes.subarray(entryStart, offset));
      } else if (wire === 5) {
        if (offset + 4 > bytes.length) throw new Error("Truncated 32-bit field");
        offset += 4;
        chunks.push(bytes.subarray(entryStart, offset));
      } else if (wire === 2) {
        const length = Number(readVarint());
        if (length < 0 || offset + length > bytes.length) {
          throw new Error("Truncated length-delimited field");
        }
        offset += length;
        if (field === TRAJECTORY_SESSION_ID_FIELD) {
          const payload = utf8Encoder.encode(targetSessionId);
          const tag = encodeVarint((TRAJECTORY_SESSION_ID_FIELD << 3) | 2);
          const len = encodeVarint(payload.length);
          chunks.push(tag, len, payload);
          replaced = true;
        } else {
          chunks.push(bytes.subarray(entryStart, offset));
        }
      } else {
        throw new Error(`Unsupported wire type ${wire}`);
      }
    }

    return replaced ? concatBytes(chunks) : bytes;
  } catch (error) {
    logger?.warn?.("Failed to parse trajectory_metadata_blob; leaving blob unmodified", error);
    return bytes;
  }
}

async function copyBrainDirectory(profileDirectory, sourceSessionId, targetSessionId) {
  const brainRoot = NodePath.join(profileDirectory, "antigravity-acp", "brain");
  const sourceBrainDir = NodePath.join(brainRoot, sourceSessionId);
  const targetBrainDir = NodePath.join(brainRoot, targetSessionId);

  let stat;
  try {
    stat = await NodeFSP.stat(sourceBrainDir);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;

  await NodeFSP.cp(sourceBrainDir, targetBrainDir, { recursive: true });
}

export async function forkAntigravityConversation(input) {
  if (!input || (input.driver !== undefined && input.driver !== "antigravity")) {
    return { forked: false, status: "declined" };
  }

  const { sourceSessionId, targetSessionId, profileDirectory } = input;
  if (
    typeof sourceSessionId !== "string" ||
    !SAFE_SESSION_ID.test(sourceSessionId) ||
    typeof targetSessionId !== "string" ||
    !SAFE_SESSION_ID.test(targetSessionId) ||
    sourceSessionId === targetSessionId ||
    typeof profileDirectory !== "string" ||
    profileDirectory.trim().length === 0
  ) {
    return { forked: false, status: "declined" };
  }

  const resolvedProfileDir = await resolveAccessibleProfileDir(profileDirectory);
  const conversationsDir = NodePath.join(resolvedProfileDir, "antigravity-acp", "conversations");
  const sourceDbPath = NodePath.join(conversationsDir, `${sourceSessionId}.db`);
  const targetDbPath = NodePath.join(conversationsDir, `${targetSessionId}.db`);

  try {
    await NodeFSP.access(sourceDbPath);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      (error.code === "ENOENT" || error.code === "ENOTDIR")
    ) {
      return { forked: false, status: "declined" };
    }
    throw error;
  }

  let commitEntering = false;
  try {
    // Snapshot safely via read-only VACUUM INTO so WAL writes from a live agy process stay intact.
    const sourceDb = await openSqliteDb(input.sqlite, sourceDbPath, {
      readOnly: true,
      busyTimeoutMs: SQLITE_BUSY_TIMEOUT_MS,
    });
    try {
      sourceDb.prepare("VACUUM INTO ?").run(targetDbPath);
    } finally {
      sourceDb.close();
    }

    const targetDb = await openSqliteDb(input.sqlite, targetDbPath, {
      readOnly: false,
      busyTimeoutMs: SQLITE_BUSY_TIMEOUT_MS,
    });
    let targetDbClosed = false;
    try {
      const tableRows = targetDb
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all();
      const tables = new Set(tableRows.map((row) => row.name));

      targetDb.exec("BEGIN IMMEDIATE;");
      try {
        if (tables.has("trajectory_meta")) {
          targetDb
            .prepare("UPDATE trajectory_meta SET cascade_id = ?, trajectory_id = ?")
            .run(targetSessionId, NodeCrypto.randomUUID());
        }

        if (tables.has("trajectory_metadata_blob")) {
          const rows = targetDb.prepare("SELECT id, data FROM trajectory_metadata_blob").all();
          const updateBlob = targetDb.prepare(
            "UPDATE trajectory_metadata_blob SET data = ? WHERE id = ?",
          );
          for (const row of rows) {
            const blobBytes = toBytes(row.data);
            if (blobBytes !== undefined && blobBytes.length > 0) {
              const rewritten = rewriteTrajectorySessionId(
                blobBytes,
                targetSessionId,
                input.logger,
              );
              if (rewritten !== blobBytes) {
                updateBlob.run(rewritten, row.id);
              }
            }
          }
        }

        commitEntering = true;
        input.tx?.markCommitEntering?.();
        targetDb.exec("COMMIT;");
      } catch (error) {
        try {
          targetDb.exec("ROLLBACK;");
        } catch {
          // Ignore rollback failure after primary transaction error.
        }
        throw error;
      }

      targetDb.close();
      targetDbClosed = true;
      input.tx?.markCommitted?.();
    } finally {
      if (!targetDbClosed) {
        try {
          targetDb.close();
        } catch {
          // Ignore close failure during error unwind.
        }
      }
    }
  } catch (error) {
    if (!commitEntering) {
      await cleanupPartialTargetDb(targetDbPath);
    }
    throw error;
  }

  try {
    await copyBrainDirectory(resolvedProfileDir, sourceSessionId, targetSessionId);
  } catch (error) {
    input.logger?.warn?.("Failed best-effort brain directory copy after fork commit", error);
  }

  return {
    forked: true,
    status: "committed",
    ...(input.tx?.operationId !== undefined ? { operationId: input.tx.operationId } : {}),
  };
}

export default definePlugin({
  setup(ctx) {
    if (typeof ctx.provider.onForkHead === "function") {
      ctx.provider.onForkHead("antigravity", async (input, tx) => {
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
          const result = await forkAntigravityConversation({
            ...input,
            sqlite: ctx.sqlite,
            logger: ctx.logger,
            tx: trackedTx,
          });
          if (!result.forked) {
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

    ctx.provider.onFork("antigravity", async (input) => {
      if (!input || input.driver !== "antigravity") {
        return { handled: false };
      }
      const result = await forkAntigravityConversation({
        ...input,
        sqlite: ctx.sqlite,
        logger: ctx.logger,
      });
      return { handled: true, forked: result.forked };
    });
  },
});
