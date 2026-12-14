// oxlint-disable effecttsgo/node-builtin-import -- A4 plugin host and CLI scripts manage Node worker_threads, filesystem sandboxes, and stdio directly.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { createA4PluginRuntime } from "./PluginLoader.ts";

const REPO_PLUGINS_DIR = NodePath.resolve(import.meta.dirname, "../../../../a4-plugins");

async function loadAntigravityRewindRuntime() {
  const runtime = createA4PluginRuntime();
  const loaded = await runtime.loadFromDirectory(REPO_PLUGINS_DIR);
  const plugin = loaded.find((entry) => entry.manifest.id === "antigravity-native-rewind");
  if (plugin === undefined || !runtime.hasProviderRollbackHandler("antigravity")) {
    throw new Error("antigravity-native-rewind plugin failed to load");
  }
  return runtime;
}

const tempDirs: Array<string> = [];

async function makeTempDir(): Promise<string> {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "a4-agy-rewind-"));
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

function encodeStepMetadata(timestampMs: number, executionId: string): Uint8Array {
  const seconds = Math.floor(timestampMs / 1000);
  const nanos = (timestampMs % 1000) * 1_000_000;
  const tsBlob = concatBytes(protoVarint(1, seconds), protoVarint(2, nanos));
  return concatBytes(protoBytes(1, tsBlob), protoString(12, executionId));
}

function encodeGenMetadata(executionId: string, lastStepIndex: number): Uint8Array {
  const kvEntry = concatBytes(
    protoString(1, "last_step_index"),
    protoString(2, String(lastStepIndex)),
  );
  const trace = protoBytes(20, kvEntry);
  return concatBytes(protoBytes(1, trace), protoString(4, executionId));
}

function encodeExecutorMetadata(endStepIdx: number, executionId: string): Uint8Array {
  return concatBytes(
    protoVarint(1, 4),
    protoVarint(2, 1),
    protoVarint(3, endStepIdx),
    protoString(9, executionId),
  );
}

async function createFixtureConversation(input: {
  readonly profileDirectory: string;
  readonly sessionId: string;
  readonly initialTrajectoryId: string;
}): Promise<string> {
  const conversationsDir = NodePath.join(
    input.profileDirectory,
    "antigravity-acp",
    "conversations",
  );
  await NodeFSP.mkdir(conversationsDir, { recursive: true });
  const dbPath = NodePath.join(conversationsDir, `${input.sessionId}.db`);

  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec(`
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
        status integer NOT NULL DEFAULT 0,
        has_subtrajectory numeric NOT NULL DEFAULT false,
        metadata blob,
        error_details blob,
        permissions blob,
        task_details blob,
        render_info blob,
        step_payload blob,
        step_format integer NOT NULL DEFAULT 0,
        PRIMARY KEY (idx)
      );
      CREATE TABLE gen_metadata (
        idx integer,
        data blob,
        size integer NOT NULL DEFAULT 0,
        PRIMARY KEY (idx)
      );
      CREATE TABLE executor_metadata (
        idx integer,
        data blob,
        PRIMARY KEY (idx)
      );
      CREATE TABLE battle_mode_infos (
        idx integer,
        data blob,
        PRIMARY KEY (idx)
      );
      CREATE TABLE parent_references (
        idx integer,
        data blob,
        PRIMARY KEY (idx)
      );
    `);

    db.prepare(
      "INSERT INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?, ?, 4, 17)",
    ).run(input.initialTrajectoryId, input.sessionId);
    db.prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?)").run(
      new Uint8Array([1, 2, 3]),
    );

    // Turn 1: steps 0..2, exec-1
    const insertStep = db.prepare(
      "INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, 3, ?, ?)",
    );
    insertStep.run(0, 14, encodeStepMetadata(1_700_000_001_000, "exec-1"), new Uint8Array([10]));
    insertStep.run(1, 15, encodeStepMetadata(1_700_000_002_000, "exec-1"), new Uint8Array([11]));
    insertStep.run(2, 132, encodeStepMetadata(1_700_000_003_000, "exec-1"), new Uint8Array([12]));

    // Turn 2: steps 3..5, exec-2
    insertStep.run(3, 14, encodeStepMetadata(1_700_000_010_000, "exec-2"), new Uint8Array([20]));
    insertStep.run(4, 15, encodeStepMetadata(1_700_000_011_000, "exec-2"), new Uint8Array([21]));
    insertStep.run(5, 132, encodeStepMetadata(1_700_000_012_000, "exec-2"), new Uint8Array([22]));

    // Turn 3: steps 6..7, exec-3
    insertStep.run(6, 14, encodeStepMetadata(1_700_000_020_000, "exec-3"), new Uint8Array([30]));
    insertStep.run(7, 15, encodeStepMetadata(1_700_000_021_000, "exec-3"), new Uint8Array([31]));

    const insertGen = db.prepare("INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)");
    insertGen.run(0, encodeGenMetadata("exec-1", 1));
    insertGen.run(1, encodeGenMetadata("exec-2", 4));
    insertGen.run(2, encodeGenMetadata("exec-3", 6));

    const insertExec = db.prepare("INSERT INTO executor_metadata (idx, data) VALUES (?, ?)");
    insertExec.run(0, encodeExecutorMetadata(2, "exec-1"));
    insertExec.run(1, encodeExecutorMetadata(5, "exec-2"));
    insertExec.run(2, encodeExecutorMetadata(7, "exec-3"));

    db.prepare("INSERT INTO battle_mode_infos (idx, data) VALUES (?, ?)").run(
      1,
      new Uint8Array([1]),
    );
    db.prepare("INSERT INTO battle_mode_infos (idx, data) VALUES (?, ?)").run(
      4,
      new Uint8Array([2]),
    );
    db.prepare("INSERT INTO parent_references (idx, data) VALUES (?, ?)").run(
      0,
      new Uint8Array([3]),
    );
    db.prepare("INSERT INTO parent_references (idx, data) VALUES (?, ?)").run(
      6,
      new Uint8Array([4]),
    );
  } finally {
    db.close();
  }

  return dbPath;
}

describe("antigravity-native-rewind plugin", () => {
  it("truncates tail steps, deletes matching metadata, rotates trajectory_id, and cleans brain artifacts", async () => {
    const profileDirectory = await makeTempDir();
    const sessionId = "11111111-2222-4333-8444-555555555555";
    const initialTrajectoryId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const dbPath = await createFixtureConversation({
      profileDirectory,
      sessionId,
      initialTrajectoryId,
    });

    const brainBase = NodePath.join(
      profileDirectory,
      "antigravity-acp",
      "brain",
      sessionId,
      ".system_generated",
    );
    await NodeFSP.mkdir(NodePath.join(brainBase, "steps", "2"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(brainBase, "steps", "5"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(brainBase, "steps", "7"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(brainBase, "steps", "2", "output.txt"), "kept");
    await NodeFSP.writeFile(NodePath.join(brainBase, "steps", "5", "output.txt"), "removed");
    await NodeFSP.mkdir(NodePath.join(brainBase, "tasks"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(brainBase, "tasks", "task-2.log"), "kept");
    await NodeFSP.writeFile(NodePath.join(brainBase, "tasks", "task-6.log"), "removed");
    await NodeFSP.mkdir(NodePath.join(brainBase, "logs", "media"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(brainBase, "logs", "media", "step_1_media_0.png"), "k");
    await NodeFSP.writeFile(NodePath.join(brainBase, "logs", "media", "step_4_media_0.png"), "r");

    const transcriptLines = Array.from({ length: 8 }, (_, idx) => JSON.stringify({ idx }));
    const transcriptBody = `${transcriptLines.join("\n")}\n`;
    await NodeFSP.writeFile(NodePath.join(brainBase, "logs", "transcript.jsonl"), transcriptBody);
    await NodeFSP.writeFile(
      NodePath.join(brainBase, "logs", "transcript_full.jsonl"),
      transcriptBody,
    );
    const transcriptChunksDir = NodePath.join(brainBase, "logs", "chunks", "transcript");
    const transcriptFullChunksDir = NodePath.join(brainBase, "logs", "chunks", "transcript_full");
    await NodeFSP.mkdir(transcriptChunksDir, { recursive: true });
    await NodeFSP.mkdir(transcriptFullChunksDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(transcriptChunksDir, "00000000.jsonl"), transcriptBody);
    await NodeFSP.writeFile(NodePath.join(transcriptChunksDir, "00000001.jsonl"), "stale-chunk\n");
    await NodeFSP.writeFile(
      NodePath.join(transcriptFullChunksDir, "00000000.jsonl"),
      transcriptBody,
    );
    await NodeFSP.writeFile(
      NodePath.join(transcriptFullChunksDir, "00000001.jsonl"),
      "stale-chunk\n",
    );

    // Rewind before Turn 2 (step 3 at 1_700_000_010_000).
    const runtime = await loadAntigravityRewindRuntime();
    const result = await runtime.runProviderRollback({
      driver: "antigravity",
      sessionId,
      profileDirectory,
      beforeMs: 1_700_000_009_500,
    });
    expect(result).toEqual({ handled: true, rewound: true });

    const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const stepIndices = db
        .prepare("SELECT idx FROM steps ORDER BY idx")
        .all()
        .map((r) => r.idx);
      expect(stepIndices).toEqual([0, 1, 2]);

      const genIndices = db
        .prepare("SELECT idx FROM gen_metadata ORDER BY idx")
        .all()
        .map((r) => r.idx);
      expect(genIndices).toEqual([0]);

      const execIndices = db
        .prepare("SELECT idx FROM executor_metadata ORDER BY idx")
        .all()
        .map((r) => r.idx);
      expect(execIndices).toEqual([0]);

      const battleIndices = db
        .prepare("SELECT idx FROM battle_mode_infos ORDER BY idx")
        .all()
        .map((r) => r.idx);
      expect(battleIndices).toEqual([1]);

      const parentIndices = db
        .prepare("SELECT idx FROM parent_references ORDER BY idx")
        .all()
        .map((r) => r.idx);
      expect(parentIndices).toEqual([0]);

      const meta = db.prepare("SELECT trajectory_id, cascade_id FROM trajectory_meta").get() as {
        trajectory_id: string;
        cascade_id: string;
      };
      expect(meta.cascade_id).toBe(sessionId);
      expect(meta.trajectory_id).not.toBe(initialTrajectoryId);
      expect(meta.trajectory_id).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      db.close();
    }

    await expect(
      NodeFSP.access(NodePath.join(brainBase, "steps", "2", "output.txt")),
    ).resolves.toBeUndefined();
    await expect(NodeFSP.access(NodePath.join(brainBase, "steps", "5"))).rejects.toThrow();
    await expect(NodeFSP.access(NodePath.join(brainBase, "steps", "7"))).rejects.toThrow();
    await expect(
      NodeFSP.access(NodePath.join(brainBase, "tasks", "task-2.log")),
    ).resolves.toBeUndefined();
    await expect(NodeFSP.access(NodePath.join(brainBase, "tasks", "task-6.log"))).rejects.toThrow();
    await expect(
      NodeFSP.access(NodePath.join(brainBase, "logs", "media", "step_1_media_0.png")),
    ).resolves.toBeUndefined();
    await expect(
      NodeFSP.access(NodePath.join(brainBase, "logs", "media", "step_4_media_0.png")),
    ).rejects.toThrow();

    const expectedTranscript = `${transcriptLines.slice(0, 3).join("\n")}\n`;
    expect(
      await NodeFSP.readFile(NodePath.join(brainBase, "logs", "transcript.jsonl"), "utf8"),
    ).toBe(expectedTranscript);
    expect(
      await NodeFSP.readFile(NodePath.join(brainBase, "logs", "transcript_full.jsonl"), "utf8"),
    ).toBe(expectedTranscript);
    expect(await NodeFSP.readdir(transcriptChunksDir)).toEqual(["00000000.jsonl"]);
    expect(
      await NodeFSP.readFile(NodePath.join(transcriptChunksDir, "00000000.jsonl"), "utf8"),
    ).toBe(expectedTranscript);
    expect(await NodeFSP.readdir(transcriptFullChunksDir)).toEqual(["00000000.jsonl"]);
    expect(
      await NodeFSP.readFile(NodePath.join(transcriptFullChunksDir, "00000000.jsonl"), "utf8"),
    ).toBe(expectedTranscript);
  });

  it("refuses to rewind when truncation would remove all steps", async () => {
    const profileDirectory = await makeTempDir();
    const sessionId = "22222222-3333-4444-8555-666666666666";
    const initialTrajectoryId = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const dbPath = await createFixtureConversation({
      profileDirectory,
      sessionId,
      initialTrajectoryId,
    });

    const runtime = await loadAntigravityRewindRuntime();
    const result = await runtime.runProviderRollback({
      driver: "antigravity",
      sessionId,
      profileDirectory,
      beforeMs: 1_700_000_000_000,
    });
    expect(result).toEqual({ handled: true, rewound: false });

    const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const count = db.prepare("SELECT count(*) AS c FROM steps").get() as { c: number };
      expect(count.c).toBe(8);
      const meta = db.prepare("SELECT trajectory_id FROM trajectory_meta").get() as {
        trajectory_id: string;
      };
      expect(meta.trajectory_id).toBe(initialTrajectoryId);
    } finally {
      db.close();
    }
  });

  it("returns handled=true rewound=false when nothing is at or after beforeMs or DB is missing", async () => {
    const profileDirectory = await makeTempDir();
    const sessionId = "33333333-4444-4555-8666-777777777777";
    await createFixtureConversation({
      profileDirectory,
      sessionId,
      initialTrajectoryId: "cccccccc-dddd-4eee-8fff-000000000000",
    });

    const runtime = await loadAntigravityRewindRuntime();
    expect(
      await runtime.runProviderRollback({
        driver: "antigravity",
        sessionId,
        profileDirectory,
        beforeMs: 1_800_000_000_000,
      }),
    ).toEqual({ handled: true, rewound: false });

    expect(
      await runtime.runProviderRollback({
        driver: "antigravity",
        sessionId: "44444444-5555-4666-8777-888888888888",
        profileDirectory,
        beforeMs: 1_700_000_005_000,
      }),
    ).toEqual({ handled: true, rewound: false });

    expect(
      await runtime.runProviderRollback({
        driver: "codex",
        sessionId,
        profileDirectory,
        beforeMs: 1_700_000_005_000,
      }),
    ).toEqual({ handled: false });
  });
});
