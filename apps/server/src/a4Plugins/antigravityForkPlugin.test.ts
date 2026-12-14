// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { createA4PluginRuntime } from "./PluginLoader.ts";

const REPO_PLUGINS_DIR = NodePath.resolve(import.meta.dirname, "../../../../a4-plugins");

async function loadAntigravityForkRuntime() {
  const runtime = createA4PluginRuntime();
  const loaded = await runtime.loadFromDirectory(REPO_PLUGINS_DIR);
  const plugin = loaded.find((entry) => entry.manifest.id === "antigravity-native-fork");
  if (plugin === undefined || !runtime.hasProviderForkHandler("antigravity")) {
    throw new Error("antigravity-native-fork plugin failed to load");
  }
  return runtime;
}

const tempDirs: Array<string> = [];

async function makeTempDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "a4-agy-fork-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => NodeFSP.rm(dir, { recursive: true, force: true })),
  );
});

function encodeVarint(value: number | bigint): Uint8Array {
  let v = BigInt(value);
  const bytes: Array<number> = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return new Uint8Array(bytes);
}

function protoBytes(field: number, payload: Uint8Array): Uint8Array {
  const tag = encodeVarint((field << 3) | 2);
  const len = encodeVarint(payload.length);
  const out = new Uint8Array(tag.length + len.length + payload.length);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(payload, tag.length + len.length);
  return out;
}

function protoVarint(field: number, value: number | bigint): Uint8Array {
  const tag = encodeVarint((field << 3) | 0);
  const val = encodeVarint(value);
  const out = new Uint8Array(tag.length + val.length);
  out.set(tag, 0);
  out.set(val, tag.length);
  return out;
}

function protoString(field: number, value: string): Uint8Array {
  return protoBytes(field, new TextEncoder().encode(value));
}

function concatBytes(...chunks: ReadonlyArray<Uint8Array>): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function decodeProtoFields(bytes: Uint8Array): Map<number, Array<Uint8Array | bigint>> {
  const fields = new Map<number, Array<Uint8Array | bigint>>();
  let offset = 0;
  const readVarint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 64n; shift += 7n) {
      const byte = bytes[offset++]!;
      value |= BigInt(byte & 0x7f) << shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Overlong varint");
  };
  while (offset < bytes.length) {
    const key = readVarint();
    const wire = Number(key & 7n);
    const field = Number(key >> 3n);
    let val: Uint8Array | bigint;
    if (wire === 0) {
      val = readVarint();
    } else if (wire === 2) {
      const length = Number(readVarint());
      val = bytes.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error(`Unexpected wire ${wire}`);
    }
    const existing = fields.get(field) ?? [];
    existing.push(val);
    fields.set(field, existing);
  }
  return fields;
}

describe("antigravity-native-fork plugin", () => {
  it("snapshots WAL DB with VACUUM INTO, updates meta & field 6 while preserving workspace URIs, copies brain dir, and leaves source unmodified", async () => {
    const profileDirectory = await makeTempDir();
    const sourceSessionId = "11111111-2222-4333-8444-555555555555";
    const targetSessionId = "99999999-8888-4777-8666-555555555555";
    const initialTrajectoryId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

    const conversationsDir = NodePath.join(profileDirectory, "antigravity-acp", "conversations");
    await NodeFSP.mkdir(conversationsDir, { recursive: true });
    const sourceDbPath = NodePath.join(conversationsDir, `${sourceSessionId}.db`);
    const targetDbPath = NodePath.join(conversationsDir, `${targetSessionId}.db`);

    const workspaceMeta = protoString(1, "file:///Users/iris/Developer/t3code");
    const metadataBlob = concatBytes(
      protoBytes(1, workspaceMeta),
      protoVarint(4, 17),
      protoString(6, sourceSessionId),
      protoString(9, "extra-metadata-preserved"),
    );

    const liveSourceDb = new NodeSqlite.DatabaseSync(sourceDbPath);
    try {
      liveSourceDb.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE trajectory_meta (
          trajectory_id text,
          cascade_id text,
          trajectory_type integer,
          source integer,
          PRIMARY KEY (trajectory_id)
        );
        CREATE TABLE trajectory_metadata_blob (
          id text DEFAULT "main",
          data blob,
          PRIMARY KEY (id)
        );
        CREATE TABLE steps (
          idx integer,
          step_type integer NOT NULL DEFAULT 0,
          step_payload blob,
          PRIMARY KEY (idx)
        );
      `);
      liveSourceDb
        .prepare(
          "INSERT INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?, ?, 4, 17)",
        )
        .run(initialTrajectoryId, sourceSessionId);
      liveSourceDb
        .prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)")
        .run(metadataBlob);
      liveSourceDb
        .prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)")
        .run(0, 14, new Uint8Array([1, 2, 3]));
      liveSourceDb
        .prepare("INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)")
        .run(1, 15, new Uint8Array([4, 5, 6]));

      const sourceBrainLogs = NodePath.join(
        profileDirectory,
        "antigravity-acp",
        "brain",
        sourceSessionId,
        ".system_generated",
        "logs",
      );
      await NodeFSP.mkdir(sourceBrainLogs, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(sourceBrainLogs, "transcript.jsonl"), '{"idx":0}\n');

      const runtime = await loadAntigravityForkRuntime();
      const result = await runtime.runProviderFork({
        driver: "antigravity",
        sourceSessionId,
        targetSessionId,
        profileDirectory,
      });
      expect(result).toEqual({ handled: true, forked: true });
    } finally {
      liveSourceDb.close();
    }

    // Verify source DB is completely unmodified.
    const verifySource = new NodeSqlite.DatabaseSync(sourceDbPath, { readOnly: true });
    try {
      const sourceMeta = verifySource
        .prepare("SELECT trajectory_id, cascade_id FROM trajectory_meta")
        .get() as { trajectory_id: string; cascade_id: string };
      expect(sourceMeta).toEqual({
        trajectory_id: initialTrajectoryId,
        cascade_id: sourceSessionId,
      });
      const sourceBlobRow = verifySource
        .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
        .get() as { data: Uint8Array };
      expect(Buffer.from(sourceBlobRow.data)).toEqual(Buffer.from(metadataBlob));
    } finally {
      verifySource.close();
    }

    // Verify target DB has rotated trajectory_id, updated cascade_id, rewritten field 6, and preserved all other fields & steps.
    const verifyTarget = new NodeSqlite.DatabaseSync(targetDbPath, { readOnly: true });
    try {
      const targetMeta = verifyTarget
        .prepare("SELECT trajectory_id, cascade_id FROM trajectory_meta")
        .get() as { trajectory_id: string; cascade_id: string };
      expect(targetMeta.cascade_id).toBe(targetSessionId);
      expect(targetMeta.trajectory_id).not.toBe(initialTrajectoryId);
      expect(targetMeta.trajectory_id).toMatch(/^[0-9a-f-]{36}$/);

      const targetSteps = verifyTarget
        .prepare("SELECT idx, step_type FROM steps ORDER BY idx")
        .all() as Array<{ idx: number; step_type: number }>;
      expect(targetSteps).toEqual([
        { idx: 0, step_type: 14 },
        { idx: 1, step_type: 15 },
      ]);

      const targetBlobRow = verifyTarget
        .prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'")
        .get() as { data: Uint8Array };
      const fields = decodeProtoFields(targetBlobRow.data);
      expect(Buffer.from(fields.get(1)![0] as Uint8Array)).toEqual(Buffer.from(workspaceMeta));
      expect(fields.get(4)![0]).toBe(17n);
      expect(new TextDecoder().decode(fields.get(6)![0] as Uint8Array)).toBe(targetSessionId);
      expect(new TextDecoder().decode(fields.get(9)![0] as Uint8Array)).toBe(
        "extra-metadata-preserved",
      );
    } finally {
      verifyTarget.close();
    }

    // Verify brain directory was copied recursively.
    const targetTranscript = NodePath.join(
      profileDirectory,
      "antigravity-acp",
      "brain",
      targetSessionId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    expect(await NodeFSP.readFile(targetTranscript, "utf8")).toBe('{"idx":0}\n');
  });

  it("returns handled=true forked=false when source DB is missing and handled=false for other drivers", async () => {
    const profileDirectory = await makeTempDir();
    const runtime = await loadAntigravityForkRuntime();

    expect(
      await runtime.runProviderFork({
        driver: "antigravity",
        sourceSessionId: "missing-session",
        targetSessionId: "target-session",
        profileDirectory,
      }),
    ).toEqual({ handled: true, forked: false });

    expect(
      await runtime.runProviderFork({
        driver: "codex",
        sourceSessionId: "source-session",
        targetSessionId: "target-session",
        profileDirectory,
      }),
    ).toEqual({ handled: false });
  });
});
